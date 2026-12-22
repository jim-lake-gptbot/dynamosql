export const RETRY_BASE_MS = 50;
export const RETRY_CAP_MS = 500;
export const RETRY_MAX_ATTEMPTS = 10;

export function backoffDelayMs(attempt: number): number {
  const ceiling = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt);
  return ceiling / 2 + Math.random() * (ceiling / 2);
}
