import { expect, test } from "bun:test";
import { renderThemeSettings } from "../src/server/settings/theme.ts";

test("theme settings group light and dark themes in one radio group", async () => {
  const html = await renderThemeSettings();
  expect(html.match(/class="theme-group"/g)).toHaveLength(2);
  expect(html.match(/type="radio" name="theme"/g)).toHaveLength(39);
  expect(html).toContain('<h3 id="theme-light">Light</h3>');
  expect(html).toContain('<h3 id="theme-dark">Dark</h3>');
  const light = html.slice(html.indexOf('id="theme-light"'), html.indexOf('id="theme-dark"'));
  const dark = html.slice(html.indexOf('id="theme-dark"'));
  expect(light).toContain('value="crema"');
  expect(light).not.toContain('value="cappuccino"');
  expect(dark).toContain('value="cappuccino"');
  expect(dark).not.toContain('value="crema"');
});
