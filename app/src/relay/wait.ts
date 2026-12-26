/** Stop waiting without cancelling another screen's connection or token refresh. */
export async function waitForRelay<T>(start: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return start();
  if (signal.aborted) throw signal.reason ?? new Error("Aborted.");
  let abort!: () => void;
  const canceled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason ?? new Error("Aborted."));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([start(), canceled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
