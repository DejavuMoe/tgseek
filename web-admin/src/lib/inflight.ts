/**
 * v0.6.37: one request per key at a time. A delete or a prune holds its key from its confirmation dialog until the
 * list that no longer shows the row is back (or the operator said no), so a second click on the same row (a double click, or one while the list
 * reloads) is refused instead of ending in a false "not found" error. The set is the caller's (a `SvelteSet` in a
 * component, so the button can be disabled while the key is held).
 */
export async function exclusive(keys: Set<string>, key: string, work: () => Promise<void>): Promise<boolean> {
  if (keys.has(key)) return false;
  keys.add(key);
  try {
    await work();
  } finally {
    keys.delete(key);
  }
  return true;
}
