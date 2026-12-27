export function* batches<T>(items: Iterable<T>, limit: number, weight: (item: T) => number) {
  let batch: T[] = [];
  let total = 0;
  for (const item of items) {
    const size = weight(item);
    if (batch.length && total + size > limit) {
      yield batch;
      batch = [];
      total = 0;
    }
    batch.push(item);
    total += size;
  }
  if (batch.length) yield batch;
}

export async function mapInBatches<T, R>(items: T[], read: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < items.length; offset += 64) {
    const group = items.slice(offset, offset + 64);
    results.push(...await Promise.all(group.map((item, index) => read(item, offset + index))));
  }
  return results;
}
