const confirmationLifetime = 5 * 60 * 1000;

/** Retry the retention checkpoint after provider cleanup, including partial cleanup failure. */
export async function finishWorkspaceAgentReset(cleanup: () => Promise<void>, retain: () => void): Promise<void> {
  let resetError: { value: unknown } | undefined;
  try { await cleanup(); }
  catch (error) { resetError = { value: error }; }
  let retentionError: { value: unknown } | undefined;
  try { retain(); }
  catch (error) { retentionError = { value: error }; }
  if (resetError) throw resetError.value;
  if (retentionError) throw retentionError.value;
}

/** A short-lived confirmation is usable once, in its own workspace, and never during another mutation. */
export function createWorkspaceAgentResetGate(now = Date.now) {
  const confirmations = new Map<string, { token: string; expires: number }>();
  const mutations = new Map<string, number>();
  const resetting = new Set<string>();
  return {
    isResetting: (workspaceId: string) => resetting.has(workspaceId),
    isResettingAny: () => resetting.size > 0,
    issue(workspaceId: string): string {
      const time = now();
      for (const [id, entry] of confirmations) if (entry.expires <= time) confirmations.delete(id);
      const token = crypto.randomUUID();
      confirmations.set(workspaceId, { token, expires: time + confirmationLifetime });
      return token;
    },
    beginMutation(workspaceId: string): (() => void) | null {
      if (resetting.has(workspaceId)) return null;
      mutations.set(workspaceId, (mutations.get(workspaceId) ?? 0) + 1);
      return () => {
        const remaining = (mutations.get(workspaceId) ?? 1) - 1;
        if (remaining === 0) mutations.delete(workspaceId);
        else mutations.set(workspaceId, remaining);
      };
    },
    beginReset(workspaceId: string, token: string): { status: "expired" | "busy" } | { status: "started"; finish(): void } {
      const entry = confirmations.get(workspaceId);
      if (!entry || entry.token !== token || entry.expires <= now()) return { status: "expired" };
      confirmations.delete(workspaceId);
      if (resetting.has(workspaceId) || mutations.has(workspaceId)) return { status: "busy" };
      resetting.add(workspaceId);
      return { status: "started", finish() { resetting.delete(workspaceId); } };
    },
  };
}
