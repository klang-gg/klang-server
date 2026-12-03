/**
 * Reading what this browser keeps (`localStorage`, `sessionStorage`). A storage that throws
 * (private mode, blocked) is like an empty one.
 */
export function readItem(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  key: string,
): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
