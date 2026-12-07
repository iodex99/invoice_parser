/**
 * One action at a time (pure, unit-tested). A button's `busy` state only disables it after React re-renders, and
 * Enter in a form without a submit button or a keyboard shortcut does not look at the button at all; the gate is
 * closed synchronously, so a second approve / reject / delete cannot start while the first is still running.
 */
export interface Gate {
  readonly busy: boolean;
  /** Runs `fn` unless a run is in progress; resolves false when the call was ignored. Errors are passed on. */
  run(fn: () => Promise<unknown>): Promise<boolean>;
}

export function createGate(): Gate {
  let busy = false;
  return {
    get busy() {
      return busy;
    },
    async run(fn) {
      if (busy) return false;
      busy = true;
      try {
        await fn();
        return true;
      } finally {
        busy = false;
      }
    },
  };
}
