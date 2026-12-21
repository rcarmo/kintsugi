import { expect, test } from "bun:test";
import { sectionPageTitle, settingsPageTitle, workspacePageTitle, workViewPageTitle } from "../src/page-title.ts";

test("page titles use stable section names or published Workspace and Agent names", () => {
  expect(sectionPageTitle()).toBe("Kintsugi - Workspaces");
  expect(settingsPageTitle("ACP agents")).toBe("Kintsugi - Settings: ACP agents");
  expect(workspacePageTitle(" Project ", " Review agent ")).toBe("Project - Review agent");
  expect(workspacePageTitle("Project", " ")).toBe("Kintsugi - Project");
  expect(workViewPageTitle("terminal:private command")).toBe("Kintsugi - Terminal");
  expect(workViewPageTitle("files:example", true)).toBe("Kintsugi - Office");
  expect(workViewPageTitle("unknown:resource")).toBe("Kintsugi - Work views");
});
