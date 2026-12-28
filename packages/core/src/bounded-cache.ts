/**
 * A cache of a pure function of a string, for hot paths that see the same strings again and again
 * (#66). Bounded: emptied when it holds `limit` entries. Strings longer than `maxKeyLength` are
 * computed every time: a few would hold more memory than every usual key together. Values are
 * shared between callers: keep them immutable.
 */
export type BoundedCache<V> = { get(key: string, compute: () => V): V };

export function boundedCache<V>(limit: number, maxKeyLength: number): BoundedCache<V> {
  const entries = new Map<string, V>();
  return {
    get(key, compute) {
      if (key.length > maxKeyLength) return compute();
      if (entries.has(key)) return entries.get(key) as V;
      const value = compute();
      if (entries.size >= limit) entries.clear();
      entries.set(key, value);
      return value;
    },
  };
}
