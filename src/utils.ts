export const encoder = new TextEncoder();

export async function mapConcurrent<T, R>(
  items: readonly T[],
  signal: AbortSignal,
  map: (item: T, signal: AbortSignal) => Promise<R>,
  limit = 4
): Promise<R[]> {
  const cancellation = new AbortController();
  const combinedSignal = AbortSignal.any([signal, cancellation.signal]);
  const iterator = items.entries();
  const results: R[] = [];

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      try {
        for (const [index, item] of iterator) {
          combinedSignal.throwIfAborted();

          results[index] = await map(item, combinedSignal);
        }
      } catch (error) {
        cancellation.abort(error);
      }
    })
  );

  signal.throwIfAborted();
  cancellation.signal.throwIfAborted();

  return results;
}
