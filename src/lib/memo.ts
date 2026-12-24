/** Cache an async function per key for `ttlMs`, counted from when it started.
 * Whoever asks meanwhile shares the same promise, and a failure isn't kept.
 * `clear()` also forgets what is still being computed: it may have read the
 * database before the change that made us clear it. */
export function memoBy<T>(ttlMs: number, fn: (key: string) => Promise<T>) {
  const entries = new Map<string, { at: number; value: Promise<T> }>();
  const get = (key: string): Promise<T> => {
    const now = Date.now(), hit = entries.get(key);
    if (hit && now - hit.at < ttlMs) return hit.value;
    if (entries.size > 500) for (const [k, e] of entries) if (now - e.at >= ttlMs) entries.delete(k);
    const entry = { at: now, value: fn(key) };
    entries.set(key, entry);
    entry.value.catch(() => { if (entries.get(key) === entry) entries.delete(key); });
    return entry.value;
  };
  return Object.assign(get, { clear: () => entries.clear() });
}

/** The same for a function without arguments. */
export function memo<T>(ttlMs: number, fn: () => Promise<T>) {
  const one = memoBy(ttlMs, fn);
  return Object.assign(() => one(""), { clear: one.clear });
}
