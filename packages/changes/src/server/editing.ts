import { createHash } from "node:crypto";
import type { Repository, WorkingFileRevision } from "@kintsugi/workspace/git";
import { canEditFile, diskContents, editLineEnding, maxChangesTextBytes, maxChangesTextLines, type EditModel, type EditedCommentRange } from "../editing.ts";
import { refreshChanges } from "./refresh.ts";
import { workingTree, type ChangesSnapshot } from "./snapshot.ts";

export class EditError extends Error {
  constructor(message: string, readonly status = 422) { super(message); }
}
const fingerprint = (contents: Uint8Array) => createHash("sha256").update(contents).digest("hex");
type StartingEdit = { status: "starting"; token: string; touchedAt: number };
type OpenEdit = { status: "open"; token: string; model: EditModel; repository: string; root: Repository; snapshot: ChangesSnapshot; expected: WorkingFileRevision; saving: boolean; touchedAt: number };
type EditSession = StartingEdit | OpenEdit;
interface EditLease { root: Repository; repository: string; snapshot: ChangesSnapshot }

/** A lease pins the reviewed input and repository, independent of subsequent live snapshot refreshes. */
export function createChangesEditStore(options: { leaseTimeoutMs?: number; startingTimeoutMs?: number; now?: () => number } = {}) {
  const sessions = new Map<string, Map<string, EditSession>>();
  const switching = new Set<string>();
  const now = options.now ?? Date.now;
  const leaseTimeoutMs = options.leaseTimeoutMs ?? 10 * 60_000;
  const startingTimeoutMs = options.startingTimeoutMs ?? 2 * 60_000;
  function prune(workspaceId: string): Map<string, EditSession> | undefined {
    const workspace = sessions.get(workspaceId);
    if (!workspace) return undefined;
    const time = now();
    for (const [token, edit] of workspace) {
      const timeout = edit.status === "starting" ? startingTimeoutMs : leaseTimeoutMs;
      if ((edit.status === "starting" || !edit.saving) && time - edit.touchedAt > timeout) workspace.delete(token);
    }
    if (!workspace.size) sessions.delete(workspaceId);
    return sessions.get(workspaceId);
  }
  function workspace(workspaceId: string): Map<string, EditSession> {
    let workspace = sessions.get(workspaceId);
    if (!workspace) sessions.set(workspaceId, workspace = new Map());
    return workspace;
  }
  function reserve(workspaceId: string): string {
    prune(workspaceId);
    if (switching.has(workspaceId)) throw new EditError("Wait for the repository switch to finish, then try again.", 409);
    const token = crypto.randomUUID();
    const entries = workspace(workspaceId);
    if (entries.size >= 32) throw new EditError("Too many file edits are open in this workspace. Save or cancel one before continuing.", 409);
    entries.set(token, { status: "starting", token, touchedAt: now() });
    return token;
  }
  function open(workspaceId: string, token: string): OpenEdit {
    prune(workspaceId);
    const edit = sessions.get(workspaceId)?.get(token);
    if (!edit) throw new EditError("This edit session ended. Copy your edits, then discard the editor and reopen the file.", 409);
    if (edit.status !== "open") throw new EditError("This edit is still opening. Try again in a moment.", 409);
    return edit;
  }
  async function begin(workspaceId: string, root: Repository, snapshot: ChangesSnapshot, path: string, file = snapshot.files.get(path), reservation = reserve(workspaceId)): Promise<EditModel> {
    if (sessions.get(workspaceId)?.get(reservation)?.status !== "starting") throw new EditError("This edit session changed. Try again.", 409);
    try {
      if (snapshot.endpoints.target !== workingTree || !file || !canEditFile(file)) throw new EditError("This file is read-only in this comparison.");
      const working = await root.workingFile(path, true, maxChangesTextBytes);
      if (!working || working.oversized || working.mode !== file.newMode) throw new EditError("This file is no longer editable. Refresh Changes.", 409);
      if (!working.contents.equals(Buffer.from(file.newContents!))) throw new EditError("This file changed. Refresh Changes before editing.", 409);
      if (sessions.get(workspaceId)?.get(reservation)?.status !== "starting") throw new EditError("This edit session ended before the file opened. Try again.", 409);
      const model: EditModel = { token: reservation, path, contents: file.newContents!, ending: editLineEnding(file.newContents!)! };
      workspace(workspaceId).set(model.token, { status: "open", token: model.token, model, repository: snapshot.repository ?? "", root, snapshot, expected: { hash: fingerprint(working.contents), mode: working.mode }, saving: false, touchedAt: now() });
      return model;
    } catch (error) {
      sessions.get(workspaceId)?.delete(reservation);
      if (!sessions.get(workspaceId)?.size) sessions.delete(workspaceId);
      throw error;
    }
  }
  async function save(workspaceId: string, _root: Repository, token: string, text: string, ranges: readonly EditedCommentRange[], relocate: (snapshot: ChangesSnapshot, path: string, contents: string, ranges: readonly EditedCommentRange[]) => void): Promise<ChangesSnapshot> {
    const edit = open(workspaceId, token);
    if (edit.saving) throw new EditError("This file is already saving.", 409);
    const contents = diskContents(text, edit.model.ending);
    if (contents.includes("\0") || editLineEnding(contents) === undefined || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(contents)) throw new EditError("Only UTF-8 text with consistent line endings can be saved.");
    if (Buffer.byteLength(contents) > maxChangesTextBytes || contents.split("\n").length > maxChangesTextLines) throw new EditError("This file is too large to edit in Changes.", 413);
    edit.saving = true;
    edit.touchedAt = now();
    try {
      const result = await edit.root.writeWorkingFile(edit.model.path, edit.expected, contents);
      if (result === "changed") throw new EditError("This file changed while you were editing. Your edits haven’t been saved.", 409);
      if (result === "unsupported") throw new EditError("This file is no longer a regular file inside the repository. Your edits haven’t been saved.", 409);
      // Update the lease before recapturing: a transport/capture failure can retry without overwriting a later change.
      edit.expected.hash = fingerprint(Buffer.from(contents));
      relocate(edit.snapshot, edit.model.path, contents, ranges);
      // A fresh history: the saved file changes the Working tree's counts, and commits may have changed meanwhile.
      const next = await refreshChanges(edit.root, edit.snapshot);
      sessions.get(workspaceId)?.delete(token);
      if (!sessions.get(workspaceId)?.size) sessions.delete(workspaceId);
      return next;
    } finally {
      edit.saving = false;
      edit.touchedAt = now();
    }
  }
  function cancel(workspaceId: string, token: string): void {
    const edit = sessions.get(workspaceId)?.get(token);
    if (edit?.status === "open" && edit.saving) throw new EditError("Wait for this file to finish saving.", 409);
    sessions.get(workspaceId)?.delete(token);
    if (!sessions.get(workspaceId)?.size) sessions.delete(workspaceId);
  }
  function touch(workspaceId: string, token: string): void {
    open(workspaceId, token).touchedAt = now();
  }
  function lease(workspaceId: string, token: string): EditLease {
    const edit = open(workspaceId, token);
    return { root: edit.root, repository: edit.repository, snapshot: edit.snapshot };
  }
  function has(workspaceId: string): boolean { return (prune(workspaceId)?.size ?? 0) > 0; }
  function beginSwitch(workspaceId: string): () => void {
    if (has(workspaceId)) throw new EditError("Save or cancel the open file edit before switching repositories.", 409);
    if (switching.has(workspaceId)) throw new EditError("A repository switch is already in progress.", 409);
    switching.add(workspaceId);
    let active = true;
    return () => { if (active) { active = false; switching.delete(workspaceId); } };
  }
  return { begin, reserve, save, cancel, touch, lease, has, beginSwitch, delete: (workspaceId: string) => { sessions.delete(workspaceId); switching.delete(workspaceId); } };
}
export const changesEdits = createChangesEditStore();
