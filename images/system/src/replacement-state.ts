export interface PersistedReplacementImages {
  currentImage?: string;
  previousImage?: string;
  pendingImage?: string;
}

export function completedReplacementState(
  persisted: PersistedReplacementImages,
  exact: string,
  stopping: boolean,
): PersistedReplacementImages | undefined {
  if (stopping) return;
  const next = { ...persisted, currentImage: exact };
  if (persisted.currentImage && persisted.currentImage !== exact) next.previousImage = persisted.currentImage;
  if (next.pendingImage === exact) delete next.pendingImage;
  return next;
}
