import { setTimeout as sleep } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent, type Models } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { errorMessage } from "@kintsugi/shared";
import { withStreamSimple } from "./durable-models.ts";

const minute = 60_000;
const maxTimerMs = 2 ** 31 - 1;
const diagnosticText = Type.String();
const rateLimit = /\b429\b|\brate[\s_-]*limit(?:ed|ing)?(?=$|[\W_])|\btoo many requests\b|^throttling error:/i;
const resetHeader = /^(?:(?:x-)?rate-?limit|anthropic-ratelimit)-(?:(?:requests|tokens|input-tokens|output-tokens)-)?reset(?:-(?:requests|tokens|input-tokens|output-tokens))?$/;

function number(value?: string): number | undefined {
  if (!value || !/^\d+(?:\.\d+)?$/.test(value)) return;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const units = new Map([["ms", 1], ["s", 1000], ["m", minute], ["h", 60 * minute], ["d", 24 * 60 * minute]]);
const durationPattern = "(?:\\d+(?:\\.\\d+)?(?:ms|s|m|h|d))+";
const durationValue = new RegExp(`^${durationPattern}$`, "i");
const retryHint = new RegExp(`\\b(?:retry after|(?:retry|try again) in)\\s+(${durationPattern})(?![a-z0-9])`, "i");
function durationMs(value: string): number | undefined {
  if (!durationValue.test(value)) return;
  return [...value.toLowerCase().matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)]
    .reduce((ms, [, amount, unit]) => ms + Number(amount) * units.get(unit!)!, 0);
}

function dateDelay(value: string, now: number): number {
  // Recognise HTTP dates and timezone-qualified ISO timestamps, not ambiguous numbers/dates.
  return /(?:GMT|Z|[+-]\d\d:\d\d)$/i.test(value) ? Date.parse(value) - now : NaN;
}

function resetDelay(value: string, now: number, header: string): number | undefined {
  const numeric = number(value);
  if (numeric === undefined) return durationMs(value) ?? dateDelay(value, now);
  if (header !== "ratelimit-reset" && numeric >= 1e9) return (numeric >= 1e12 ? numeric : numeric * 1000) - now;
  return numeric * 1000;
}

/** An explicit retry instruction wins over the individual request/token window hints. */
export function providerRetryDelay(headers: Record<string, string>, now: number): number | undefined {
  const values = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value.trim()]));
  const valid = (value: number | undefined): value is number => value !== undefined && value >= 0 && value <= Number.MAX_SAFE_INTEGER - now;
  const after = values.get("retry-after");
  const seconds = number(after);
  const explicit = [number(values.get("retry-after-ms")), seconds !== undefined ? seconds * 1000 : after ? dateDelay(after, now) : undefined].filter(valid);
  if (explicit.length) return Math.max(...explicit);

  const resets: number[] = [], exhausted: number[] = [];
  for (const [header, value] of values) {
    if (!resetHeader.test(header)) continue;
    const delay = resetDelay(value, now, header);
    if (!valid(delay) || delay === 0) continue;
    resets.push(delay);
    if (number(values.get(header.replace("reset", "remaining"))) === 0) exhausted.push(delay);
  }
  const candidates = exhausted.length ? exhausted : resets;
  return candidates.length ? Math.max(...candidates) : undefined;
}

interface Cooldown { until: number; consecutive: number }
const throttledModels = new WeakMap<Models, Models>();

type Wait = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Share rate-limit state across Builtin Agents using the same model runtime and provider ID. */
export function throttleProviderModels(models: Models, now = Date.now, wait: Wait = (ms, signal) => sleep(ms, undefined, { signal })): Models {
  const existing = throttledModels.get(models);
  if (existing) return existing;
  const cooldowns = new Map<string, Cooldown>();

  const streamSimple: Models["streamSimple"] = (model, request, options) => {
    const out = createAssistantMessageEventStream();
    const { provider } = model, signal = options?.signal;
    let next: Cooldown | undefined;
    let hasTiming = false;
    function throttle(delay?: number) {
      const at = now();
      const previous = cooldowns.get(provider);
      // 5s, 15s and 45s span a one-minute quota window over Durable's usual three retries.
      const consecutive = previous && previous.until + minute > at ? Math.min(4, previous.consecutive + 1) : 1;
      next = { until: Math.max(previous?.until ?? 0, at + (delay ?? Math.min(minute, 5000 * 3 ** (consecutive - 1)))), consecutive };
      cooldowns.set(provider, next);
    }
    function observeError(message: AssistantMessage) {
      if (message.stopReason !== "error") return;
      // Some transports only retain the provider's error in Pi's retry classifier input.
      const detail = message.diagnostics?.map(entry => entry.details?.classifierInput)
        .findLast(value => Value.Check(diagnosticText, value)) ?? message.errorMessage ?? "";
      if (!next && !rateLimit.test(detail)) return;
      const match = retryHint.exec(detail);
      const hinted = match && durationMs(match[1]!);
      if (!next) throttle(hinted && Number.isSafeInteger(hinted) ? hinted : undefined);
      else if (!hasTiming && hinted && Number.isSafeInteger(hinted)) {
        // The header hook may have installed a fallback while the error body was still unread.
        const current = cooldowns.get(provider);
        if (current === next) next.until = Math.max(next.until, now() + hinted);
      }
    }
    async function run() {
      signal?.throwIfAborted();
      let previous = cooldowns.get(provider);
      for (let delay = (previous?.until ?? 0) - now(); delay > 0; delay = (previous?.until ?? 0) - now()) {
        await wait(Math.min(delay, maxTimerMs), signal);
        signal?.throwIfAborted();
        previous = cooldowns.get(provider);
      }
      const source = models.streamSimple(model, request, {
        ...options,
        // Durable already owns the retry budget. Do not retry under the shared cooldown gate.
        maxRetries: 0,
        async onResponse(response, responseModel) {
          if (response.status === 429) {
            const delay = providerRetryDelay(response.headers, now());
            hasTiming = delay !== undefined;
            throttle(delay);
          }
          await options?.onResponse?.(response, responseModel);
        },
      });
      let terminal: Extract<AssistantMessageEvent, { type: "done" | "error" }> | undefined;
      for await (const event of source) {
        if (event.type === "done" || event.type === "error") terminal = event;
        else out.push(event);
      }
      const result = await source.result();
      observeError(result);
      if (previous && !next && result.stopReason !== "error" && result.stopReason !== "aborted" && cooldowns.get(provider) === previous) cooldowns.delete(provider);
      if (terminal) out.push(terminal);
      else out.end(result);
    }
    void run().catch(error => {
      const aborted = signal?.aborted || (error instanceof Error && error.name === "AbortError");
      const stopReason = aborted ? "aborted" : "error";
      const message: AssistantMessage = {
        role: "assistant", provider, api: model.api, model: model.id, content: [], timestamp: now(), stopReason,
        errorMessage: aborted ? "Request aborted" : errorMessage(error),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      observeError(message);
      out.push({ type: "error", reason: stopReason, error: message });
    });
    return out;
  };
  const wrapped = withStreamSimple(models, streamSimple);
  throttledModels.set(models, wrapped);
  return wrapped;
}
