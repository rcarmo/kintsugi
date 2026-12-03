import { expect, test } from "bun:test";
import { completedReplacementState } from "./replacement-state.ts";

test("late stopping preserves previous/current rollback history without mutating state", () => {
  const persisted = { currentImage: "sha256:current", previousImage: "sha256:previous", pendingImage: "sha256:next" };
  expect(completedReplacementState(persisted, "sha256:next", true)).toBeUndefined();
  expect(persisted).toEqual({ currentImage: "sha256:current", previousImage: "sha256:previous", pendingImage: "sha256:next" });
  expect(completedReplacementState(persisted, "sha256:next", false)).toEqual({ currentImage: "sha256:next", previousImage: "sha256:current" });
});
