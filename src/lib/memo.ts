/** Cache an async function's result for `ttlMs`. Callers that arrive while it is
 * being computed share the same promise; a failure isn't cached. */
export function memo<T>(ttlMs: number, fn: () => Promise<T>): () => Promise<T> {
  let value: { at: number; data: T } | null = null;
  let pending: Promise<T> | null = null;
  return () => {
    if (value && Date.now() - value.at < ttlMs) return Promise.resolve(value.data);
    return (pending ??= fn()
      .then((data) => { value = { at: Date.now(), data }; return data; })
      .finally(() => { pending = null; }));
  };
}
