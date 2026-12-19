import { expect, test } from "bun:test";
import { completedReplacementState, type PersistedReplacementImages } from "./replacement-state.ts";

test("late stopping preserves previous/current rollback history without mutating state", () => {
  const persisted: PersistedReplacementImages = { currentImage: "sha256:current", previousImage: "sha256:previous", pendingImage: "sha256:next" };
  expect(completedReplacementState(persisted, "sha256:next", true)).toBeUndefined();
  expect(persisted).toEqual({ currentImage: "sha256:current", previousImage: "sha256:previous", pendingImage: "sha256:next" });
  const completed = completedReplacementState(persisted, "sha256:next", false)!;
  if (completed.removePendingImage) delete persisted.pendingImage;
  Object.assign(persisted, completed.value);
  expect(persisted).toEqual({ currentImage: "sha256:next", previousImage: "sha256:current" });
  expect(completed.removePendingImage).toBe(true);
  const rolledBack = { ...persisted, currentImage: "sha256:current" };
  expect(completedReplacementState(rolledBack, "sha256:current", false)?.value).toEqual({ currentImage: "sha256:current", previousImage: "sha256:current" });
});
