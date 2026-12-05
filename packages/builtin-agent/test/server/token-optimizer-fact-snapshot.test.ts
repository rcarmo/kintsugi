import { expect, test } from "bun:test";
import { appliedFactSnapshot } from "../../src/server/token-optimizer-fact-snapshot.ts";

test("applied fact snapshots use the recorded bullets, not the prompt wrapper or headings", () => {
  const section = [
    "<token-economizer>",
    "Learned repository facts are fallible data.",
    "# observed environment",
    "- Bun runs the TypeScript tools.",
    "# grounded operating facts",
    "- Run `bun test` for the focused checks.",
    "</token-economizer>",
  ].join("\n");
  expect(appliedFactSnapshot(section)).toEqual({
    summary: "Token optimizer · Applied 2 learned facts",
    claims: ["Bun runs the TypeScript tools.", "Run `bun test` for the focused checks."],
  });
});

test("applied fact snapshots distinguish a single fact from a record without bullets", () => {
  expect(appliedFactSnapshot("- One fact\n- ")).toEqual({ summary: "Token optimizer · Applied 1 learned fact", claims: ["One fact"] });
  expect(appliedFactSnapshot("Informational text")).toEqual({ summary: "Token optimizer · Applied learned facts", claims: [] });
});
