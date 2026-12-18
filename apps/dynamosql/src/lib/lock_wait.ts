import { SQLError } from '@/error';

const MAX_TIMER_MS = 2_147_483_647;

export function waitInQueue<W extends { grant: () => void }>(params: {
  queue: W[];
  createWaiter: (grant: () => void) => W;
  onLeave: () => void;
  timeoutSeconds: number;
  signal: AbortSignal;
}): Promise<void> {
  const { queue, createWaiter, onLeave, timeoutSeconds, signal } = params;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const waiter = createWaiter(() => {
      release();
      resolve();
    });
    const timer = setTimeout(
      () => {
        fail(new SQLError('ER_LOCK_WAIT_TIMEOUT'));
      },
      Math.min(timeoutSeconds * 1000, MAX_TIMER_MS)
    );
    function onAbort(): void {
      fail(
        signal.reason instanceof Error ? signal.reason : new Error('aborted')
      );
    }
    function release(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
    function fail(err: Error): void {
      release();
      const index = queue.indexOf(waiter);
      if (index >= 0) {
        queue.splice(index, 1);
      }
      onLeave();
      reject(err);
    }
    signal.addEventListener('abort', onAbort, { once: true });
    queue.push(waiter);
  });
}
