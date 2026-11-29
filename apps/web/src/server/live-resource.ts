import { createLivePresentation, createPublishedRefresh, type LiveRegion, type LiveRegionDigests } from "@kintsugi/shared";

/** I/O publishes a committed value shared by HTTP rendering and Cable snapshots. */
export function createLiveResource<T>(load: () => Promise<T>, render: (state: T) => readonly LiveRegion[], onError: (error: Error) => void, discardWhenIdle = false) {
  let state: T | undefined;
  let subscribers = 0;
  let readers = 0;
  let disposed = false;
  let loading: Promise<void> | undefined;
  const idle = () => discardWhenIdle && subscribers === 0 && readers === 0;
  const discard = () => { if (idle()) state = undefined; };
  const presentation = createLivePresentation(() => render(state!));
  const refresh = createPublishedRefresh(load, next => {
    if (idle()) return;
    state = next;
    presentation.invalidate();
  });
  async function read(): Promise<T> {
    readers++;
    try {
      for (;;) {
        if (disposed) throw new Error("Live resource is disposed");
        if (state !== undefined) return state;
        // Readers join one load; only invalidation requests a newer generation.
        loading ??= refresh.refresh().finally(() => { loading = undefined; });
        await loading;
      }
    } finally { readers--; discard(); }
  }
  return {
    read,
    /** What a page shows for `state`; see `placeLiveRegions`. */
    regions: render,
    async subscribe(listener: (html: string) => void, shown?: LiveRegionDigests) {
      subscribers++;
      try {
        await read();
        const subscription = presentation.subscribe(listener, shown);
        let active = true;
        return { unsubscribe() {
          if (!active) return;
          active = false;
          subscription.unsubscribe();
          subscribers--;
          discard();
        } };
      } catch (error) {
        subscribers--;
        discard();
        throw error;
      }
    },
    invalidate() {
      if (disposed) return;
      if (!subscribers) { state = undefined; refresh.invalidate(); return; }
      void refresh.refresh().catch(error => onError(error instanceof Error ? error : new Error(String(error))));
    },
    dispose() {
      disposed = true;
      refresh.dispose();
      presentation.dispose();
      state = undefined;
    },
  };
}
