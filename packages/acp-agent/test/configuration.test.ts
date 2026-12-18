import { expect, test } from "bun:test";
import { AcpConfiguration } from "../src/server/configuration.ts";

test("ACP settings constrain grouped selections, legacy modes/models and booleans to advertised options", () => {
  const config = new AcpConfiguration();
  config.read({
    configOptions: [
      { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "normal", options: [{ group: "tiers", name: "Tiers", options: [{ name: "Normal", value: "normal" }, { name: "High", value: "high" }] }] },
      { id: "verbose", name: "Verbose", type: "boolean", currentValue: false },
    ],
    modes: { currentModeId: "plan", availableModes: [{ id: "edit", name: "Edit" }] },
    models: { currentModelId: "fast", availableModels: [{ modelId: "slow", name: "Slow" }] },
  });
  expect(config.request("s", "config", "effort", "high")).toEqual({ method: "session/set_config_option", params: { sessionId: "s", configId: "effort", value: "high" } });
  expect(config.request("s", "config", "verbose", "true").params.value).toBe(true);
  expect(config.request("s", "mode", "mode", "edit").method).toBe("session/set_mode");
  expect(config.request("s", "model", "model", "slow").method).toBe("session/set_model");
  expect(() => config.request("s", "config", "effort", "other")).toThrow("advertised ACP");
  config.applied("mode", "edit", {});
  expect(config.selections.find(item => item.kind === "mode")?.current).toBe("edit");
  config.update({ sessionUpdate: "plan", entries: [{ content: "Read", status: "completed" }, { content: "Write", status: "in_progress" }] });
  expect(config.steps).toEqual([{ title: "Read", status: "done" }, { title: "Write", status: "in_progress" }]);
});
