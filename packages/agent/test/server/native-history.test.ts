import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeHistoryStore } from "../../src/server/native-history.ts";

test("retained native search is literal, bounded, and fenced by Workspace and agent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "native-history-"));
  try {
    const history = createNativeHistoryStore(dir);
    history.record("first", [{ agentId: "a", title: "ACP", role: "assistant", text: "A [literal] match" }]);
    history.record("second", [{ agentId: "b", title: "Other", role: "assistant", text: "A different [literal] match" }]);
    const reopened = createNativeHistoryStore(dir);
    expect(reopened.search("first", "[LITERAL]")).toEqual([{ agentId: "a", title: "ACP", role: "assistant", excerpt: "A [literal] match", path: "/workspaces/first?agent=a" }]);
    expect(reopened.search("first", "[literal]", "b")).toEqual([]);
    reopened.record("first", Array.from({ length: 310 }, (_, index) => ({ agentId: "a", title: "ACP", role: "user", text: `more ${index}` })));
    expect(reopened.search("first", "literal")).toEqual([]);
    expect(reopened.search("first", "more")).toHaveLength(30);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
