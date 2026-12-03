export interface PersistedReplacementImages {
  currentImage?: string;
  previousImage?: string;
  pendingImage?: string;
}

export interface CompletedReplacementState {
  value: PersistedReplacementImages;
  removePendingImage: boolean;
}

export function completedReplacementState(
  persisted: PersistedReplacementImages,
  exact: string,
  stopping: boolean,
): CompletedReplacementState | undefined {
  if (stopping) return;
  const value = { ...persisted, currentImage: exact };
  if (persisted.currentImage && persisted.currentImage !== exact) value.previousImage = persisted.currentImage;
  delete value.pendingImage;
  return { value, removePendingImage: true };
}
