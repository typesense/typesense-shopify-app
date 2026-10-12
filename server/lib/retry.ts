import { Result } from "better-result";

export interface RetryPolicy<E> {
  // retries after the first attempt
  readonly times: number;
  // wait before the given retry, counted from 1
  readonly delayMs: (retry: number) => number;
  readonly shouldRetry: (error: E) => boolean;
}

// doubles from baseMs, each wait jittered by up to 20% either way, then capped
export const exponentialBackoff =
  (baseMs: number, capMs = Number.POSITIVE_INFINITY) =>
  (retry: number): number =>
    Math.min(capMs, baseMs * 2 ** (retry - 1) * (0.8 + Math.random() * 0.4));

// reruns an attempt while it returns a retryable error. an abort stops the waits and returns the last error
export const retrying = <A, E>(
  attempt: (signal: AbortSignal | undefined) => Promise<Result<A, E>>,
  policy: RetryPolicy<E>,
  signal?: AbortSignal,
): Promise<Result<A, E>> => {
  // carries an err through tryPromise, anything else thrown is a bug and becomes a panic
  class Failed {
    constructor(readonly error: E) {}
  }
  return Result.tryPromise(
    {
      try: async (context) => {
        const result = await attempt(context.signal);
        if (result.isErr()) {
          throw new Failed(result.error);
        }
        return result.value;
      },
      catch: (cause) => {
        if (cause instanceof Failed) {
          return cause.error;
        }
        throw cause;
      },
    },
    {
      signal,
      retry: {
        times: policy.times,
        delayMs: (_error, context) => policy.delayMs(context.attempt),
        shouldRetry: (error) => policy.shouldRetry(error),
      },
    },
  );
};
