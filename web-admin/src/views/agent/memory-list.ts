/**
 * v0.6.37: the memory list's paging, pure so the tests can run it.
 */

/** The most rows the service lists in one request (`GET /api/memories`, `limit` at most 200). */
export const MEMORY_LIST_MAX = 200;

/**
 * How many rows a reload after a change asks for: at least a page, and as many as are loaded now (the pages the
 * operator opened with "load more" stay), never more than the service accepts.
 */
export function reloadLimit(loadedRows: number, page: number, max = MEMORY_LIST_MAX): number {
  return Math.min(max, Math.max(page, loadedRows));
}

/**
 * The rows that belong on screen: only those loaded for the category chosen now. Right after a switch, the rows of
 * the previous category are not shown under the new filter; the list shows that it is loading instead.
 */
export function rowsFor<T>(rows: readonly T[], loadedCategory: string | null, category: string): readonly T[] {
  return loadedCategory === category ? rows : [];
}
