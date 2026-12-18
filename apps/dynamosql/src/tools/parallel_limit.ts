export type TimesIter = (i: number) => Promise<void>;
export type ParallelIter<S, T> = (item: S, i: number) => Promise<T>;

export async function timesLimit(
  length: number,
  limit: number,
  iter: TimesIter,
  signal: AbortSignal
): Promise<void> {
  if (limit < 1) {
    throw new RangeError('limit must be >= 1');
  }
  if (length <= 0) {
    return;
  }
  let i = 0;
  let running = 0;
  let stop = false;
  return new Promise((resolve, reject) => {
    function _done() {
      if (!stop) {
        running--;
        if (i >= length && running === 0) {
          resolve();
        } else {
          _loopLaunch();
        }
      }
    }
    function _catch(err: unknown) {
      stop = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    }
    function _loopLaunch() {
      while (!stop && i < length && running < limit) {
        try {
          signal.throwIfAborted();
        } catch (err: unknown) {
          _catch(err);
          return;
        }
        running++;
        iter(i++).then(_done, _catch);
      }
    }
    _loopLaunch();
  });
}
export async function parallelLimit<S, T>(
  list: S[],
  limit: number,
  iter: ParallelIter<S, T>,
  signal: AbortSignal
): Promise<T[]> {
  const results: T[] = [];
  await timesLimit(
    list.length,
    limit,
    async (i: number) => {
      results[i] = await iter(list[i] as S, i);
    },
    signal
  );
  return results;
}
