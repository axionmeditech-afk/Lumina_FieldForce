/** Poll only visible foreground screens; resume with an immediate refresh. */
export function startVisiblePolling(deps: {
  active: () => boolean; refresh: () => void;
  interval: (callback: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
  subscribe: (callback: () => void) => () => void;
}, milliseconds: number): () => void {
  const refresh = () => { if (deps.active()) deps.refresh(); };
  const timer = deps.interval(refresh, milliseconds);
  const unsubscribe = deps.subscribe(refresh);
  return () => { deps.clear(timer); unsubscribe(); };
}
