/** A request may publish only while it owns the current selection/workspace. */
export function createRequestGate() {
  let active: object | null = null;
  let queued = false;
  return {
    begin(force = false): object | null {
      if (active) {
        queued ||= force;
        return null;
      }
      active = {};
      return active;
    },
    isCurrent(ticket: object): boolean { return active === ticket; },
    finish(ticket: object): boolean {
      if (active !== ticket) return false;
      active = null;
      const retry = queued;
      queued = false;
      return retry;
    },
    invalidate(): void {
      active = null;
      queued = false;
    },
  };
}
