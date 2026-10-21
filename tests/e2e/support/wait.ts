export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface Waited<A> {
  readonly value: A;
  readonly elapsedMs: number;
}

// polls until the check passes, the last value is in the timeout message
export const waitFor = async <A>(
  label: string,
  read: () => Promise<A>,
  done: (value: A) => boolean,
  { timeoutMs = 60_000, intervalMs = 250, from = Date.now() } = {},
): Promise<Waited<A>> => {
  let last: A | undefined;
  while (Date.now() - from < timeoutMs) {
    last = await read();
    if (done(last)) {
      return { value: last, elapsedMs: Date.now() - from };
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}, last value: ${JSON.stringify(last)}`);
};

// waits until the value has not changed for quietMs
export const waitForQuiet = async <A>(
  label: string,
  read: () => Promise<A>,
  { quietMs, timeoutMs = 120_000, intervalMs = 500 }: { quietMs: number; timeoutMs?: number; intervalMs?: number },
): Promise<A> => {
  const start = Date.now();
  let last = JSON.stringify(await read());
  let changedAt = Date.now();
  while (Date.now() - start < timeoutMs) {
    await sleep(intervalMs);
    const value = await read();
    const current = JSON.stringify(value);
    if (current !== last) {
      last = current;
      changedAt = Date.now();
    } else if (Date.now() - changedAt >= quietMs) {
      return value;
    }
  }
  throw new Error(`${label} kept changing for ${timeoutMs} ms`);
};
