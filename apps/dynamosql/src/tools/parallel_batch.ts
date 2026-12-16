import { timesLimit } from './parallel_limit';

export type BatchIter<S, T> = (
  list: S[],
  i: number
) => Promise<T[]> | Promise<void>;

export async function parallelBatch<S>(
  list: S[],
  batchSize: number,
  limit: number,
  iter: BatchIter<S, void>,
  signal: AbortSignal
): Promise<void>;

export async function parallelBatch<S, T>(
  list: S[],
  batchSize: number,
  limit: number,
  iter: BatchIter<S, T>,
  signal: AbortSignal
): Promise<T[]>;

export async function parallelBatch<S, T>(
  list: S[],
  batchSize: number,
  limit: number,
  iter: BatchIter<S, T>,
  signal: AbortSignal
): Promise<T[] | void> {
  if (batchSize < 1) {
    throw new RangeError('batchSize must be >= 1');
  }
  const batch_count = Math.ceil(list.length / batchSize);
  const results: (T | undefined)[] = [];
  await timesLimit(
    batch_count,
    limit,
    async (i: number) => {
      const start = i * batchSize;
      const batch = list.slice(start, start + batchSize);
      const batch_result = await iter(batch, i);
      if (batch_result) {
        for (let j = 0; j < batch_result.length; j++) {
          results[start + j] = batch_result[j];
        }
      }
    },
    signal
  );
  return results as T[];
}
