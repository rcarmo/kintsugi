import { expect, test } from "bun:test";
import { terminalOutputHtml } from "../src/server/output-html.ts";

test("normal and bright SGR use the live terminal palette", () => {
  expect(terminalOutputHtml("\x1b[30mblack\x1b[31mred\x1b[97mwhite")).toBe(
    '<span style="color:var(--terminal-black)">black</span><span style="color:var(--terminal-red)">red</span><span style="color:var(--terminal-bright-white)">white</span>',
  );
});

test("indexed ANSI preserves the first 16 palette slots and fixed extended colours", () => {
  expect(terminalOutputHtml("\x1b[38;5;0mzero\x1b[38;5;15mfifteen\x1b[38;5;16msixteen\x1b[48;5;255mgrey"))
    .toBe('<span style="color:var(--terminal-black)">zero</span><span style="color:var(--terminal-bright-white)">fifteen</span><span style="color:rgb(0,0,0)">sixteen</span><span style="color:rgb(0,0,0);background-color:rgb(238,238,238)">grey</span>');
});
