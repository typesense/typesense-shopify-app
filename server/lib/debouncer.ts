export interface DebouncerOptions {
  readonly quietMs: number;
  readonly maxWaitMs: number;
  readonly handler: (ids: ReadonlyArray<string>) => Promise<unknown>;
  readonly now: () => number;
}

export interface Debouncer {
  add(ids: ReadonlyArray<string>): void;
  pending(): number;
  // drops the collected ids and waits for a running handler
  clear(): Promise<void>;
}

const ignore = (): void => {};

// a window fires quietMs after its last id or maxWaitMs after its first, whichever comes first.
// ids that arrive while the handler runs wait for the next window
export const createDebouncer = ({ quietMs, maxWaitMs, handler, now }: DebouncerOptions): Debouncer => {
  let ids = new Set<string>();
  let firstAt = 0;
  let lastAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | null = null;

  const schedule = () => {
    clearTimeout(timer);
    const due = Math.min(lastAt + quietMs, firstAt + maxWaitMs);
    timer = setTimeout(fire, Math.max(0, due - now()));
  };

  const fire = () => {
    timer = undefined;
    const batch = [...ids];
    ids = new Set();
    const run = handler(batch).then(ignore);
    running = run;
    void run.finally(() => {
      running = null;
      if (ids.size > 0) {
        schedule();
      }
    });
  };

  return {
    add: (added) => {
      if (added.length === 0) {
        return;
      }
      const at = now();
      if (ids.size === 0) {
        firstAt = at;
      }
      for (const id of added) {
        ids.add(id);
      }
      lastAt = at;
      if (running === null) {
        schedule();
      }
    },
    pending: () => ids.size,
    clear: async () => {
      clearTimeout(timer);
      timer = undefined;
      ids = new Set();
      await running?.then(ignore, ignore);
    },
  };
};
