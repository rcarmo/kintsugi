import { createWorkViewPresenter, registerWorkspaceAgentTool, registerWorkspacePresenter } from "@kintsugi/agent/server/tools";
import { createCodeReviewTool } from "./review-tool.ts";
import { createWorkspaceMetadataState } from "@kintsugi/workspace";
import { reviewDeliveries } from "./review-delivery.ts";
import { handleReviewDelivery, reviewDeliveryOpenApiPaths } from "./review-web.ts";
import { maxChangesTextBytes, maxChangesTextLines } from "../editing.ts";
import { changesEdits, EditError } from "./editing.ts";
import { CommentConflict, InvalidComment, placeReviewComments, reviewComments } from "./comments.ts";
import { deletionCommentsId, renderDeletionComments, commentsActionsId, commentsModelId, orphanCommentsId, renderCommentActions, renderCommentsModel, renderOrphanComments } from "./comment-render.ts";
import { domId, type LiveRegion } from "@kintsugi/shared";
import { changesDeletionReview, deletionReviewCommitResponse, deletionReviewFileResponse, clearDeletionReview } from "./deletion.ts";
import { refreshChanges } from "./refresh.ts";
import { commitLinkLabel, openCommitLink } from "./commit-links.ts";
import { waitForCommand, withCommandSignal, type JsonValue } from "@kintsugi/core";
import { Icons } from "@kintsugi/design-system/icons";
import { escapeHtml, parseCommitLinkSpec, turboStreamResponse, type WorkspaceModule } from "@kintsugi/shared";
import { matchRoute, response, textResponse } from "@kintsugi/shared/http";
import { discoverWorkspaceRepositories, RepositoryBoundaryError, validateWorkspaceRepositoryPath, workspaceRepository } from "@kintsugi/workspace/git";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { collectUnchangedPaths, readUnchangedContents, readUnchangedFile, unchangedMediaType, type ChangesFile, type UnchangedFile } from "./diff.ts";
import { canEditFile } from "../editing.ts";
import { renderChangesOpening, renderEditModel, renderUnchangedFile, renderUnchangedPaths, changesBodyId, comparisonId, errorId, historyContentId, renderChanges, renderChangesTitle, renderChangesFile, renderComparison, renderError, renderHistory, renderDiff, noticeId, renderNotice, repositoryPickerErrorId } from "./render.ts";
import type { DiffEndpoints } from "../history.ts";
import { workspaceChangeBuckets, type ChangeBucket } from "./buckets.ts";
import { ChangesPublication } from "./publication.ts";
import { captureChanges, commitHistory, InvalidDiffEndpoints, workingTree, type ChangesSnapshot } from "./snapshot.ts";

const reference = { type: "changes" } as const;
const referenceSchema = Type.Object({ type: Type.Literal("changes") });
/** Buckets are re-read whenever the whole view or a new comparison renders, so saved settings show up on the next refresh. */
type ChangesState = ChangesPublication<ChangesSnapshot> & { repository: string; generation: string; repositories: readonly string[]; buckets: readonly ChangeBucket[]; clients: Map<string, number> };
let invalidateWorkspace: (workspaceId: string) => void;
type ChangesLoad = { result: Promise<ChangesState>; cancel: AbortController; state?: ChangesState; failed?: true };
const states = new Map<string, ChangesLoad>();
const selectedRepositories = createWorkspaceMetadataState("changes-repository.json", value => Value.Parse(Type.Object({ path: Type.String({ maxLength: 4096 }) }, { additionalProperties: false }), value), () => ({ path: "" }));

async function discoverSelectedRepositories(workspaceId: string): Promise<string[]> {
  try { return await discoverWorkspaceRepositories(workspaceId); }
  catch { /* Keep the existing /work view usable if optional discovery fails. */ return []; }
}
class InvalidRepository extends Error {}
function requestedRepositoryPath(input: string): string {
  const path = input === "/work" ? "" : input.startsWith("/work/") ? input.slice(6) : input;
  try { validateWorkspaceRepositoryPath(path); }
  catch { throw new InvalidRepository("Choose an exact repository path inside /work."); }
  return path;
}
function topLevelRepository(output: Buffer): string {
  const text = output.toString("utf8");
  if (!text.endsWith("\n") || text.slice(0, -1).includes("\n") || text.includes("\0")) throw new InvalidRepository("Git returned an invalid repository path.");
  const top = text.slice(0, -1);
  if (top === "/work") return "";
  if (!top.startsWith("/work/")) throw new InvalidRepository("Choose a repository inside /work.");
  const path = top.slice(6);
  try { validateWorkspaceRepositoryPath(path); }
  catch { throw new InvalidRepository("Choose a repository inside /work."); }
  return path;
}
async function inspectRepositoryPath(workspaceId: string, input: string): Promise<{ repository: string; root: ReturnType<typeof workspaceRepository> }> {
  const path = requestedRepositoryPath(input);
  const root = workspaceRepository(workspaceId, path);
  let result;
  try { result = await root.gitResult(["rev-parse", "--show-toplevel"]); }
  catch (error) {
    if (error instanceof RepositoryBoundaryError) throw new InvalidRepository("That repository changed or is no longer available. Choose an exact repository path inside /work.");
    throw error;
  }
  if (result.exitCode !== 0) {
    if (result.stderr.includes("not a git repository") || result.stderr.includes("No such file or directory")) throw new InvalidRepository(result.stderr.trim() || "That directory is not inside a Git repository.");
    throw new Error(result.stderr.trim() || "Could not inspect that repository.");
  }
  const repository = topLevelRepository(result.stdout);
  return { repository, root: repository === path ? root : workspaceRepository(workspaceId, repository) };
}
async function resolveRepositoryPath(workspaceId: string, input: string): Promise<string> {
  return (await inspectRepositoryPath(workspaceId, input)).repository;
}
function rootFor(workspaceId: string, repository: string) { return workspaceRepository(workspaceId, repository); }
function renderState(workspaceId: string, state: ChangesState, pickerOpen = false, snapshot = state.snapshot) {
  return renderChanges(workspaceId, snapshot, state.buckets, pickerOpen, state.repository, state.repositories, state.generation);
}

function loadChanges(workspaceId: string): ChangesLoad {
  const existing = states.get(workspaceId);
  if (existing) return existing;
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(60_000)]);
  // The live surface can confirm immediately; repository capture has its own deadline.
  const result = withCommandSignal(signal, async () => {
    const configured = selectedRepositories.read(workspaceId).path;
    const attempt = (async () => {
      try {
        const { repository, root } = await inspectRepositoryPath(workspaceId, configured ? configured : "/work");
        return { repository, root, snapshot: await captureChanges(root) };
      } catch (error) {
        if (error instanceof InvalidRepository) return undefined;
        throw error;
      }
    })();
    const [configuredResult, buckets, discovered] = await waitForCommand(Promise.all([attempt, workspaceChangeBuckets(workspaceId), discoverSelectedRepositories(workspaceId)]));
    // A valid persisted selection is authoritative even when bounded discovery omitted it.
    let selected = configuredResult;
    if (!selected) {
      for (const candidate of discovered) {
        try {
          const inspected = await inspectRepositoryPath(workspaceId, candidate || "/work");
          if (inspected.repository !== candidate) continue;
          selected = { ...inspected, snapshot: await captureChanges(inspected.root) };
          break;
        } catch (error) {
          if (!(error instanceof InvalidRepository)) throw error;
        }
      }
      if (!selected) throw new InvalidRepository("No readable Git repository was found. Choose an exact repository path inside /work.");
    }
    const { repository, root, snapshot } = selected;
    snapshot.repository = repository;
    if (repository !== configured) selectedRepositories.write(workspaceId, { path: repository });
    const repositories = [...discovered];
    if (repository && !repositories.includes(repository)) repositories.push(repository);
    if (repository === "" && !repositories.includes("")) repositories.unshift("");
    const clients = new Map<string, number>();
    const generation = crypto.randomUUID();
    return Object.assign(new ChangesPublication(snapshot, {
      capture: previous => states.get(workspaceId) === load ? refreshChanges(root, previous) : Promise.resolve(previous),
      published: () => { if (states.get(workspaceId) !== load) return; clients.clear(); invalidateWorkspace(workspaceId); },
    }), { repository, generation, repositories, buckets, clients });
  });
  const load: ChangesLoad = { result, cancel };
  states.set(workspaceId, load);
  void result.then(state => {
    if (states.get(workspaceId) !== load) return;
    load.state = state;
    invalidateWorkspace(workspaceId);
  }, error => {
    if (states.get(workspaceId) !== load) return;
    console.error(`Could not open Changes for workspace ${workspaceId}`, error);
    load.failed = true;
    invalidateWorkspace(workspaceId);
  });
  return load;
}

function current(workspaceId: string): Promise<ChangesState> {
  return loadChanges(workspaceId).result;
}
const unchangedPaths = new WeakMap<ChangesSnapshot, Promise<Set<string>>>();
function unchanged(workspaceId: string, snapshot: ChangesSnapshot): Promise<Set<string>> {
  let paths = unchangedPaths.get(snapshot);
  if (!paths) {
    paths = snapshot.index.phase === "ready" ? collectUnchangedPaths(workspaceRepository(workspaceId, snapshot.repository ?? ""), snapshot.target, new Set(snapshot.files.keys())).then(list => new Set(list)) : Promise.resolve(new Set());
    unchangedPaths.set(snapshot, paths);
    void paths.catch(() => { if (unchangedPaths.get(snapshot) === paths) unchangedPaths.delete(snapshot); });
  }
  return paths;
}
const isUnchanged = async (workspaceId: string, snapshot: ChangesSnapshot, path: string) => (await unchanged(workspaceId, snapshot)).has(path);
/** Unchanged working-tree text files can be edited like changed ones. */
function editableUnchangedFile(snapshot: ChangesSnapshot, path: string, file: UnchangedFile): ChangesFile | undefined {
  return snapshot.endpoints.target === workingTree && file.kind === "text" ? { path, change: "modified", kind: "text", newContents: file.text, newMode: file.mode } : undefined;
}
const replace = (target: string, html: string) => `<turbo-stream action="replace" target="${escapeHtml(target)}"><template>${html}</template></turbo-stream>`;
const diffEndpointsSchema = Type.Object({ target: Type.String(), base: Type.Optional(Type.Union([Type.String(), Type.Null()])) });
const requestSchema = Type.Object({ client: Type.String({ minLength: 1, maxLength: 64 }), sequence: Type.Integer({ minimum: 1 }), generation: Type.String({ minLength: 1, maxLength: 64 }), history: Type.String({ minLength: 1, maxLength: 64 }) });

const editedRangesSchema = Type.Array(Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }), revision: Type.Integer({ minimum: 1 }), start: Type.Integer({ minimum: 1, maximum: maxChangesTextLines + 1 }), end: Type.Integer({ minimum: 1, maximum: maxChangesTextLines + 1 }) }), { maxItems: 10000 });
const editSaveSchema = Type.Object({ token: Type.String({ minLength: 1, maxLength: 64 }), contents: Type.String({ maxLength: maxChangesTextBytes }), ranges: editedRangesSchema, history: Type.String({ minLength: 1, maxLength: 64 }) });
const commentSaveSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 64 }), revision: Type.Integer({ minimum: 0 }), body: Type.String({ maxLength: 10000 }),
  path: Type.Optional(Type.String({ minLength: 1 })), side: Type.Optional(Type.Union([Type.Literal("additions"), Type.Literal("deletions")])),
  start: Type.Optional(Type.Integer({ minimum: 1 })), end: Type.Optional(Type.Integer({ minimum: 1 })),
});
const commentVersionSchema = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }), revision: Type.Integer({ minimum: 1 }) });
const copiedSchema = Type.Array(commentVersionSchema);
function commentRegions(workspaceId: string, { snapshot, buckets }: ChangesState, key: string): LiveRegion[] {
  if (key !== snapshot.id) return [{ target: domId("changes", key, "diff"), html: renderDiff(workspaceId, snapshot, buckets, true), action: "replace", morph: false }];
  const comments = placeReviewComments(reviewComments.list(workspaceId, snapshot.repository ?? ""), snapshot);
  return [
    { target: commentsModelId(key), html: renderCommentsModel(key, comments), action: "replace", morph: false },
    { target: orphanCommentsId(key), html: renderOrphanComments(key, comments), action: "replace" },
    { target: commentsActionsId(key), html: renderCommentActions(workspaceId, key, comments, snapshot.repository ?? ""), action: "replace", morph: false },
  ];
}
function commentsResponse(workspaceId: string, state: ChangesState, key: string): Response {
  return turboStreamResponse(commentRegions(workspaceId, state, key).map(region => replace(region.target, region.html)).join(""));
}

export const kintsugiServerModule: WorkspaceModule = {
  id: "changes",
  deletionReview: changesDeletionReview,
  liveSurfaces: [{ name: "review-comments", async load({ workspaceId, key }) { return commentRegions(workspaceId, await current(workspaceId), key); } }],
  workViews: [{
    type: "changes",
    parseReference(value: JsonValue) {
      if (!Value.Check(referenceSchema, value)) throw new Error("Changes reference is invalid");
      return reference;
    },
    identity: () => "workspace",
    async render({ workspaceId }) {
      const { state, failed } = loadChanges(workspaceId);
      if (!state) return renderChangesOpening(workspaceId, failed === true, selectedRepositories.read(workspaceId).path);
      state.buckets = await workspaceChangeBuckets(workspaceId);
      return renderState(workspaceId, state);
    },
  }],
  commands: [{ id: "changes.open", execute: () => ({ createdWorkView: reference }) }, { id: "review.open", execute: () => ({ createdWorkView: reference }) }],
  openApiPaths: reviewDeliveryOpenApiPaths,
  staticFiles: { "/deletion.css": { url: new URL("../client/deletion.css", import.meta.url), contentType: "text/css; charset=utf-8" }, "/changes.css": { url: new URL("../client/style.css", import.meta.url), contentType: "text/css; charset=utf-8" } },
  routes: [{ async handle(request, url, context) {
    const repositoryRoute = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/repository$/);
    if (repositoryRoute) {
      if (request.method !== "POST") return textResponse("Method not allowed", { status: 405 });
      const workspaceId = repositoryRoute[0]!;
      const input = (await request.formData()).get("repository");
      if (input === null || input instanceof File || !Value.Check(Type.String({ minLength: 1, maxLength: 4096 }), input)) return textResponse("Choose a repository.", { status: 400 });
      let finishSwitch: (() => void) | undefined;
      try {
        finishSwitch = changesEdits.beginSwitch(workspaceId);
        const repository = await resolveRepositoryPath(workspaceId, input);
        const previous = states.get(workspaceId);
        states.delete(workspaceId);
        previous?.cancel.abort();
        selectedRepositories.write(workspaceId, { path: repository });
        invalidateWorkspace(workspaceId);
        return await context.openWorkView(workspaceId, reference);
      } catch (error) {
        return turboStreamResponse(replace(repositoryPickerErrorId(workspaceId), `<span id="${repositoryPickerErrorId(workspaceId)}" class="settings-error" role="alert">${escapeHtml(error instanceof Error ? error.message : String(error))}</span>`), { status: error instanceof EditError ? error.status : 422 });
      } finally { finishSwitch?.(); }
    }
    const retry = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/retry$/);
    if (retry) {
      if (request.method !== "POST") return textResponse("Method not allowed", { status: 405 });
      const workspaceId = retry[0]!;
      if (states.get(workspaceId)?.failed) {
        states.delete(workspaceId);
        invalidateWorkspace(workspaceId);
      }
      return turboStreamResponse("");
    }
    const review = await handleReviewDelivery(request, url, async workspaceId => (await current(workspaceId)).snapshot);
    if (review) return review;
    const linkRoute = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/(open|commit-label)$/);
    if (linkRoute) {
      if (request.method !== "GET") return textResponse("Method not allowed", { status: 405 });
      const workspaceId = linkRoute[0]!, link = parseCommitLinkSpec(url.searchParams.get("commit") ?? "");
      if (!link) return textResponse("Invalid commit link", { status: 400 });
      if (linkRoute[1] === "commit-label") {
        const opened = states.get(workspaceId)?.state;
        const root = opened ? rootFor(workspaceId, opened.repository) : (await inspectRepositoryPath(workspaceId, selectedRepositories.read(workspaceId).path || "/work").then(({ root }) => root));
        const label = await commitLinkLabel(root, link);
        return label === undefined ? response("Commit details unavailable in this workspace’s repository.", { status: 404, headers: { "Cache-Control": "no-store" } }) : response(label, { headers: { "Cache-Control": "private, max-age=31536000, immutable" } });
      }
      const state = await current(workspaceId), ticket = state.select(), previous = state.snapshot, root = rootFor(workspaceId, state.repository);
      // A later selection owns the comparison; still bring Changes forward.
      if (await state.publishSelection(ticket, () => openCommitLink(root, previous, link))) state.clients.clear();
      return await context.openWorkView(workspaceId, reference);
    }
    const noticeRoute = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/notice\/dismiss$/);
    if (noticeRoute) {
      if (request.method !== "POST") return textResponse("Method not allowed", { status: 405 });
      const workspaceId = noticeRoute[0]!, { snapshot } = await current(workspaceId), history = String((await request.formData()).get("history"));
      // A newer link may have set a new notice since this one was shown.
      if (history === snapshot.history.id) snapshot.notice = undefined;
      return turboStreamResponse(replace(noticeId(workspaceId, history), renderNotice(workspaceId, history)));
    }
    const editRoute = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/edit\/(begin|save|cancel|touch)$/);
    if (editRoute) {
      if (request.method !== "POST") return textResponse("Method not allowed", { status: 405 });
      const workspaceId = editRoute[0]!, operation = editRoute[1]!, data = await request.formData();
      try {
        if (operation === "begin") {
          const reservation = changesEdits.reserve(workspaceId);
          let acquired = false;
          try {
            const { snapshot } = await current(workspaceId);
            if (data.get("snapshot") !== snapshot.id) throw new EditError("This comparison changed. Refresh Changes before editing.", 409);
            const path = data.get("path");
            if (!Value.Check(Type.String({ minLength: 1, maxLength: 4096 }), path) || path.includes("\0")) throw new EditError("Choose a file to edit.", 400);
            const root = rootFor(workspaceId, snapshot.repository ?? "");
            const file = snapshot.files.get(path) ?? (await isUnchanged(workspaceId, snapshot, path) ? editableUnchangedFile(snapshot, path, await readUnchangedFile(root, undefined, path)) : undefined);
            const model = await changesEdits.begin(workspaceId, root, snapshot, path, file, reservation);
            acquired = true;
            return response(renderEditModel(model));
          } finally { if (!acquired) changesEdits.cancel(workspaceId, reservation); }
        }
        const token = data.get("token");
        if (!Value.Check(Type.String({ minLength: 1, maxLength: 64 }), token)) throw new EditError("Invalid edit session.", 400);
        if (operation === "cancel") { changesEdits.cancel(workspaceId, token); return new Response(null, { status: 204 }); }
        if (operation === "touch") { changesEdits.touch(workspaceId, token); return new Response(null, { status: 204 }); }
        let ranges: unknown;
        try { ranges = JSON.parse(String(data.get("ranges"))); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; throw new EditError("Invalid comment positions.", 400); }
        const input = { token, contents: data.get("contents"), ranges, history: data.get("history") };
        if (!Value.Check(editSaveSchema, input) || input.ranges.some(range => range.end < range.start)) throw new EditError("Invalid file edit.", 400);
        const lease = changesEdits.lease(workspaceId, input.token);
        const state = await current(workspaceId);
        if (state.repository !== lease.repository) throw new EditError("The repository changed. Copy your edits, then reopen the file in its repository.", 409);
        const root = lease.root, ticket = state.select();
        let saved: ChangesSnapshot | undefined;
        // The save owns this browser's comparison; a later selection (say, from another browser) still wins.
        let published: ChangesSnapshot | undefined;
        try {
          published = await state.publishSelection(ticket, async () => saved = saved
            ? await refreshChanges(root, saved)
            : await changesEdits.save(workspaceId, root, input.token, input.contents, input.ranges,
              (snapshot, path, contents, positions) => reviewComments.relocate(workspaceId, snapshot, path, contents, positions)));
        } catch (error) {
          // Only capturing again (after the workspace changed during the save) can fail once the file is written.
          if (!saved) throw error;
          console.error("Could not refresh Changes after a save", error);
        }
        if (published) state.clients.clear();
        // Saving moved comments, even when a later selection superseded the save.
        invalidateWorkspace(workspaceId);
        // Unpublished: a later selection may not show the saved file (it may have captured before the save, or fail),
        // or capturing failed; refresh for it. The file is written either way, so a failed refresh doesn't fail the save.
        if (!published) await state.changed().catch(error => console.error("Could not refresh Changes after a save", error));
        const next = published ?? await state.settled();
        // Saving captures a new history, with this edit's Working tree and whatever changed in the workspace meanwhile.
        return turboStreamResponse(replace(changesBodyId(workspaceId, input.history), renderState(workspaceId, state, false, next)));
      } catch (error) {
        if (!(error instanceof EditError)) throw error;
        return textResponse(error.message, { status: error.status });
      }
    }
    const commentRoute = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/comments\/(save|delete|delete-many|copied)$/);
    if (commentRoute) {
      if (request.method !== "POST") return textResponse("Method not allowed", { status: 405 });
      const workspaceId = commentRoute[0]!, operation = commentRoute[1]!;
      const data = await request.formData();
      const state = await current(workspaceId), { snapshot } = state;
      const key = String(data.get("snapshot") ?? snapshot.id), repository = snapshot.repository ?? "";
      try {
        if (operation === "copied" || operation === "delete-many") {
          let versions: unknown;
          try { versions = JSON.parse(String(data.get("versions"))); }
          catch (error) { if (!(error instanceof SyntaxError)) throw error; return textResponse("Invalid comment revisions", { status: 400 }); }
          if (!Value.Check(copiedSchema, versions)) return textResponse("Invalid comment revisions", { status: 400 });
          if (operation === "copied") {
            const scope = data.has("repository") ? String(data.get("repository")) : undefined;
            if (scope !== undefined && scope !== repository) return textResponse("This comparison changed. Refresh Changes before marking comments copied.", { status: 409 });
            reviewComments.markCopied(workspaceId, versions, scope);
          }
          else reviewComments.removeMany(workspaceId, versions, repository);
        } else if (operation === "delete") {
          const version = { id: data.get("id"), revision: Number(data.get("revision")) };
          if (!Value.Check(commentVersionSchema, version)) return textResponse("Invalid comment revision", { status: 400 });
          reviewComments.remove(workspaceId, version.id, version.revision, repository);
        } else {
          const input = {
            id: data.get("id"), revision: Number(data.get("revision")), body: data.get("body"),
            path: data.get("path") ?? undefined, side: data.get("side") ?? undefined,
            start: data.has("start") ? Number(data.get("start")) : undefined,
            end: data.has("end") ? Number(data.get("end")) : undefined,
          };
          if (!Value.Check(commentSaveSchema, input)) return textResponse("Invalid comment", { status: 400 });
          if (input.revision === 0 && key !== snapshot.id) return textResponse("This comparison changed. Your text is still here; refresh Changes before adding this comment.", { status: 409 });
          reviewComments.save(workspaceId, input, snapshot);
        }
      } catch (error) {
        if (!(error instanceof CommentConflict) && !(error instanceof InvalidComment)) throw error;
        return textResponse(error.message, { status: error instanceof CommentConflict ? 409 : 422 });
      }
      invalidateWorkspace(workspaceId);
      return operation === "copied" ? turboStreamResponse(replace(deletionCommentsId(workspaceId), renderDeletionComments(workspaceId, reviewComments.list(workspaceId)))) : commentsResponse(workspaceId, state, key);
    }
    let match = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/deletion\/file$/);
    if (match) return request.method === "GET" ? await deletionReviewFileResponse(match[0]!, url) : textResponse("Method not allowed", { status: 405 });
    match = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/deletion\/commit$/);
    if (match) return request.method === "GET" ? await deletionReviewCommitResponse(match[0]!, url) : textResponse("Method not allowed", { status: 405 });
    match = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/(file|image|unchanged|unchanged-media)$/);
    if (match) {
      if (request.method !== "GET") return textResponse("Method not allowed", { status: 405 });
      const workspaceId = match[0]!, { snapshot } = await current(workspaceId);
      if (url.searchParams.get("snapshot") !== snapshot.id) return textResponse("This comparison has changed. Reopen Changes to load the current snapshot.", { status: 409 });
      if (match[1] === "unchanged") return response(renderUnchangedPaths([...await unchanged(workspaceId, snapshot)]));
      const path = url.searchParams.get("path") ?? "";
      const file = snapshot.files.get(path);
      const deferred = file?.kind === "deferred";
      if (match[1] === "unchanged-media") {
        const contentType = unchangedMediaType(path);
        if (!contentType || (!deferred && !await isUnchanged(workspaceId, snapshot, path))) return textResponse("Unchanged file not found", { status: 404 });
        const { contents, oversized } = await readUnchangedContents(rootFor(workspaceId, snapshot.repository ?? ""), snapshot.target, path);
        if (oversized) return textResponse("File is too large to preview safely", { status: 413 });
        return new Response(new Uint8Array(contents), { headers: {
          "Content-Type": contentType, "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        } });
      }
      if (match[1] === "file" && (deferred || (!file && await isUnchanged(workspaceId, snapshot, path)))) {
        const unchangedFile = await readUnchangedFile(rootFor(workspaceId, snapshot.repository ?? ""), snapshot.target, path);
        // Deferred content is a live preview, not pinned text for edits or revert.
        const editable = deferred ? undefined : editableUnchangedFile(snapshot, path, unchangedFile);
        return response(renderUnchangedFile(workspaceId, snapshot.id, path, unchangedFile, editable !== undefined && canEditFile(editable)));
      }
      if (!file) return textResponse("Changed file not found", { status: 404 });
      if (match[1] === "file") return response(renderChangesFile(file, snapshot.id, snapshot.endpoints.target === "working"));
      const side = url.searchParams.get("side");
      if (side !== "before" && side !== "after") return textResponse("Invalid image side", { status: 400 });
      const image = file.images?.[side];
      return image ? new Response(new Uint8Array(image.contents), { headers: {
        "Content-Type": image.contentType, "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      } }) : textResponse("Image not found", { status: 404 });
    }
    match = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/history$/);
    if (match) {
      if (request.method !== "GET") return textResponse("Method not allowed", { status: 405 });
      const workspaceId = match[0]!, state = await current(workspaceId), history = state.snapshot.history;
      if (url.searchParams.get("history") !== history.id) return textResponse("This history has been refreshed.", { status: 409 });
      const skip = Number(url.searchParams.get("skip"));
      if (!Number.isInteger(skip) || skip !== history.loaded) return textResponse("Invalid history page", { status: 400 });
      const page = await commitHistory(rootFor(workspaceId, state.repository), history, skip);
      // A refresh may have replaced this history while Git was reading its pinned tips.
      if (state.snapshot.history !== history || history.loaded !== skip) return new Response(null, { status: 204 });
      history.commits.push(...page.commits);
      history.loaded += page.commits.length;
      history.hasMore = page.hasMore;
      return turboStreamResponse(replace(historyContentId(history), renderHistory(state.snapshot)));
    }
    match = matchRoute(url, /^\/workspaces\/([^/]+)\/changes\/(refresh|compare)$/);
    if (!match) return undefined;
    if (request.method !== "POST") return textResponse("Method not allowed", { status: 405 });
    const workspaceId = match[0]!, state = await current(workspaceId), previous = state.snapshot;
    const data = await request.formData();
    const order = { client: data.get("client"), sequence: Number(data.get("sequence")), generation: data.get("generation"), history: data.get("history") };
    if (!Value.Check(requestSchema, order)) return textResponse("Invalid comparison request", { status: 400 });
    if (order.generation !== state.generation) return new Response(null, { status: 204 });
    if (order.sequence <= (state.clients.get(order.client) ?? 0)) return new Response(null, { status: 204 });
    state.clients.set(order.client, order.sequence);
    const ticket = state.select();
    let buckets: readonly ChangeBucket[] = state.buckets;
    // The browser's own history; it is older than the server's when, say, an open code edit kept a refresh out.
    const shown = order.history, upToDate = shown === previous.history.id;
    // Existing HTTP field names map to the canonical Diff endpoints model.
    const requestedEndpoints = { target: data.get("end"), base: data.has("start") ? data.get("start") === "" ? null : data.get("start") : undefined };
    let next: ChangesSnapshot | undefined;
    try {
      if (!Value.Check(diffEndpointsSchema, requestedEndpoints)) throw new InvalidDiffEndpoints("Invalid comparison endpoints.");
      const endpoints: DiffEndpoints = requestedEndpoints;
      const root = rootFor(workspaceId, state.repository);
      // An older history is refreshed. A comparison picked or refreshed there still wins when its commits survived.
      // Changes refreshing because it was shown follows the server instead: a commit link that just opened it
      // replaced the comparison, and its live update may not have reached this browser yet.
      const kept = upToDate || data.get("shown") !== "true";
      next = await state.publishSelection(ticket, async outdated => {
        let snapshot: ChangesSnapshot;
        [snapshot, buckets] = await Promise.all([
          match[1] === "compare" && upToDate && !outdated ? captureChanges(root, endpoints, previous.history) : refreshChanges(root, previous, kept ? endpoints : previous.endpoints),
          workspaceChangeBuckets(workspaceId),
        ]);
        snapshot.repository = state.repository;
        return snapshot;
      });
    } catch (thrown) {
      const error = thrown instanceof Error ? thrown : new Error(String(thrown));
      const invalid = error instanceof InvalidDiffEndpoints;
      if (!invalid) console.error(`Could not ${match[1]} Changes for workspace ${workspaceId}`, error);
      if (state.superseded(ticket)) return new Response(null, { status: 204 });
      return turboStreamResponse(replace(errorId(workspaceId, shown), renderError(workspaceId, shown, invalid ? error.message : `Couldn’t generate this comparison: ${error.message}`)), { status: invalid ? 422 : 500 });
    }
    // Repository switches invalidate the old loaded state even if its capture is still running.
    if (states.get(workspaceId)?.state !== state) return new Response(null, { status: 204 });
    // Last request wins. A slow earlier capture must not publish or overwrite a newer selection.
    if (!next) return new Response(null, { status: 204 });
    state.buckets = buckets;
    invalidateWorkspace(workspaceId);
    if (next.history.id !== shown) {
      state.clients.clear();
      return turboStreamResponse(replace(changesBodyId(workspaceId, shown), renderState(workspaceId, state, data.get("pickerOpen") === "true", next)));
    }
    return turboStreamResponse(replace(comparisonId(workspaceId, shown), renderComparison(workspaceId, next, state.buckets, true)) + replace(errorId(workspaceId, shown), renderError(workspaceId, shown)));
  } }],
  initialize(context) {
    registerWorkspacePresenter("changes", workspaceId => createWorkViewPresenter("changes", "Changes", "Show the workspace’s Changes pane without submitting review comments.", async () => {
      await context.presentWorkView(workspaceId, reference);
      return reference;
    }));
    invalidateWorkspace = context.invalidateWorkspace;
    registerWorkspaceAgentTool("code_review", workspaceId => createCodeReviewTool(workspaceId, reviewDeliveries, () => reviewComments.list(workspaceId)));
    context.events.on("workspace_agent_turn_finished", async ({ workspaceId }) => {
      // Do not scan repositories for workspaces whose Changes view has never been opened.
      const pending = states.get(workspaceId);
      if (pending && !pending.failed) {
        const state = await pending.result.catch(() => undefined); // Initial failure is reported by the loader.
        await state?.changed();
      }
    });
    context.events.on("workspace_delete_inspect", ({ workspaceId, issues }) => {
      const uncopied = reviewComments.list(workspaceId).filter(comment => comment.copiedRevision !== comment.revision);
      if (uncopied.length) issues.push({ kind: "uncopied_review_comments", message: `${uncopied.length} review comments haven’t been copied. Deleting this workspace will delete them.`, count: uncopied.length });
    });
    context.onWorkspaceRemoved(workspaceId => {
      const load = states.get(workspaceId);
      states.delete(workspaceId);
      load?.cancel.abort();
      selectedRepositories.delete(workspaceId); changesEdits.delete(workspaceId); clearDeletionReview(workspaceId); reviewComments.delete(workspaceId); reviewDeliveries.delete(workspaceId);
    });
  },
  attachToWorkspace() {
    // Attaching a closed view must not put repository capture on the workspace's critical path.
    return {
      workViews: [{ reference, sourceKey: "changes:workspace", label: "Changes", kind: "contextual", iconHtml: Icons.Changes, availability: { phase: "live" }, initiallyOpen: false }],
      commands: [{ id: "review.open", label: "Review comments", description: "Review changes and explicitly send saved comments to the selected Agent.", scope: "workspace" }, { id: "changes.open", label: "Changes", description: "Compare local commits and uncommitted changes.", scope: "workspace", surfaces: { ui: { placement: "work-launcher", iconHtml: Icons.Changes, label: "Changes" }, shortcut: { defaultBinding: "Meta+Alt+KeyC" } } }],
    };
  },
};
