import { isJsonObject, type JsonObject, type JsonValue } from "@kintsugi/core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  acpInitializeResultSchema,
  acpPermissionRequestSchema,
  acpProtocolVersion,
  acpSessionUpdateParamsSchema,
  type AcpNotification,
  type AcpPermissionRequest,
} from "./protocol.ts";

export class AcpRpcError extends Error {
  constructor(message: string, readonly code: number, readonly data?: JsonValue) { super(message); }
}

/** An approval owner must scope the request to its active session. Never infer approval from the options. */
export type AcpPermissionHandler = (request: AcpPermissionRequest, signal: AbortSignal) => Promise<string | undefined>;

export interface AcpRpcOptions {
  requestPermission?: AcpPermissionHandler;
  clientRequests?: ReadonlyMap<string, (params: JsonValue | undefined, signal: AbortSignal) => Promise<JsonValue>>;
  onFailed?(error: Error): void;
}

type RequestId = number | string;
const numericId = Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER });
const requestId = Type.Union([Type.String(), numericId]);
const methodName = Type.String();
const rpcError = Type.Object({ code: Type.Integer(), message: Type.String() });
const cancelledPermission = { outcome: { outcome: "cancelled" } } satisfies JsonObject;

/** One ACP JSON-RPC connection. Both peers may send requests at the same time. */
export class AcpRpc {
  private nextId = 0;
  private readonly pending = new Map<number, { resolve(value: JsonValue): void; reject(error: Error): void }>();
  private readonly permissions = new Map<RequestId, { sessionId: string; abort: AbortController }>();
  private readonly clientCalls = new Map<RequestId, AbortController>();
  private readonly unsupported = new Set<string>();
  private failure?: Error;

  constructor(
    private readonly write: (line: string) => void,
    private readonly onNotification: (notification: AcpNotification) => void,
    private readonly options: AcpRpcOptions = {},
  ) {}

  request(method: string, params: JsonObject): Promise<JsonValue> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    const result = new Promise<JsonValue>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.send({ id, method, params });
    return result;
  }

  notify(method: string, params: JsonObject): void {
    if (this.failure) return;
    this.send({ method, params });
    if (method === "session/cancel") {
      for (const call of this.clientCalls.values()) call.abort();
      for (const [id, permission] of this.permissions) {
        if (permission.sessionId !== params.sessionId) continue;
        this.permissions.delete(id);
        permission.abort.abort();
        this.send({ id, result: cancelledPermission });
      }
    }
  }

  private send(message: JsonObject): void {
    if (this.failure) return;
    try {
      this.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  receive(line: string): void {
    if (this.failure) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // Do not echo malformed stdout, which can contain process data.
      throw new Error("Invalid JSON in ACP message");
    }
    if (!isJsonObject(message) || message.jsonrpc !== "2.0") throw new Error("Invalid ACP message");
    if ("method" in message) {
      if (!Value.Check(methodName, message.method)) throw new Error("Invalid ACP method");
      if (message.id !== undefined) {
        const id = message.id;
        if (!Value.Check(requestId, id)) throw new Error("Invalid ACP request ID");
        if (this.permissions.has(id) || this.clientCalls.has(id)) throw new Error("Duplicate pending ACP request ID");
        this.receiveRequest(id, message.method, message.params);
      } else if (message.method === "session/update" && Value.Check(acpSessionUpdateParamsSchema, message.params)) {
        this.onNotification({ method: "session/update", sessionId: message.params.sessionId, update: message.params.update });
      }
      return;
    }
    if (!Value.Check(numericId, message.id)) throw new Error("Invalid ACP response ID");
    const pending = this.pending.get(message.id);
    if (!pending) throw new Error(`Unknown ACP response: ${message.id}`);
    // Validate before deleting the pending entry so transport failure can still reject it.
    if (message.error !== undefined) {
      const error = message.error;
      if ("result" in message || !Value.Check(rpcError, error)) {
        throw new Error("Invalid ACP error response");
      }
      this.pending.delete(message.id);
      pending.reject(new AcpRpcError(error.message, error.code, isJsonObject(message.error) ? message.error.data : undefined));
    } else {
      if (message.result === undefined) throw new Error("Missing ACP result");
      this.pending.delete(message.id);
      pending.resolve(message.result);
    }
  }

  private receiveRequest(id: RequestId, method: string, params: JsonValue | undefined): void {
    const clientRequest = this.options.clientRequests?.get(method);
    if (clientRequest) {
      if (this.clientCalls.size >= 16) { this.send({ id, error: { code: -32001, message: "Too many ACP client requests" } }); return; }
      const abort = new AbortController();
      this.clientCalls.set(id, abort);
      void Promise.resolve().then(() => clientRequest(params, abort.signal)).then(result => {
        if (abort.signal.aborted) this.send({ id, error: { code: -32000, message: "ACP client operation cancelled" } });
        else this.send({ id, result });
      }, error => this.send({ id, error: { code: -32602, message: error instanceof Error ? error.message : "ACP client operation refused" } }))
        .finally(() => this.clientCalls.delete(id));
      return;
    }
    const handler = this.options.requestPermission;
    if (method !== "session/request_permission" || !handler) {
      this.send({ id, error: { code: -32601, message: `Kintsugi does not support ${method} yet` } });
      if (this.unsupported.size < 64 && !this.unsupported.has(method)) {
        this.unsupported.add(method);
        this.onNotification({ method: "client/unsupportedRequest", requestMethod: method });
      }
      return;
    }
    if (!Value.Check(acpPermissionRequestSchema, params)) {
      this.send({ id, error: { code: -32602, message: "Invalid ACP permission request" } });
      return;
    }
    const offered = new Set(params.options.map(option => option.optionId));
    if (offered.size !== params.options.length) {
      this.send({ id, error: { code: -32602, message: "Duplicate ACP permission option" } });
      return;
    }
    const abort = new AbortController();
    const permission = { sessionId: params.sessionId, abort };
    this.permissions.set(id, permission);
    const finish = (optionId?: string) => {
      // A cancellation or disconnect may have settled this request or let the peer reuse its ID.
      if (this.permissions.get(id) !== permission) return;
      this.permissions.delete(id);
      const result = optionId !== undefined && offered.has(optionId)
        ? { outcome: { outcome: "selected", optionId } }
        : cancelledPermission;
      this.send({ id, result });
    };
    // Never block the read loop on user input. A failed approval handler cannot grant access.
    void Promise.resolve().then(() => abort.signal.aborted ? undefined : handler(params, abort.signal))
      .then(finish, () => finish());
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const permission of this.permissions.values()) permission.abort.abort();
    this.permissions.clear();
    for (const call of this.clientCalls.values()) call.abort();
    this.clientCalls.clear();
    this.options.onFailed?.(error);
  }
}

export async function initializeAcp(rpc: Pick<AcpRpc, "request">, clientCapabilities: JsonObject = {}) {
  const result = Value.Parse(acpInitializeResultSchema, await rpc.request("initialize", {
    protocolVersion: acpProtocolVersion,
    // Do not advertise file or terminal access until handlers are wired up and confined.
    clientCapabilities,
    clientInfo: { name: "kintsugi", version: "1.0.0" },
  }));
  if (result.protocolVersion !== acpProtocolVersion) throw new Error(`Unsupported ACP protocol version: ${result.protocolVersion}`);
  return result;
}
