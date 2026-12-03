/**
 * The reason that goes with an audit log row (docs/12, 12.9): a bot sends it in
 * `X-Audit-Log-Reason`, and it's written as `changes.reason`. The app doesn't send one, so the
 * rows `/api/v1` writes stay the same as before.
 */

/** The reason that goes to the audit log, when there is one (a bot's `X-Audit-Log-Reason`). */
export interface AuditReason {
  readonly reason?: string | null | undefined;
}

type Changes = Record<string, { before: unknown; after: unknown }>;

/** `changes.reason`, only when there's a reason: without one, the row is the same as before. */
export function reasonChange(reason: string | null | undefined): Changes {
  const text = reason?.trim() ?? '';
  return text === '' ? {} : { reason: { before: null, after: text } };
}

/**
 * An audit row's `changes` with the reason added, or nothing at all when both are empty (the
 * spread form `audit` takes: `...withReason(changes, reason)`).
 */
export function withReason(
  changes: Changes | undefined,
  reason: string | null | undefined,
): { changes?: Changes } {
  const all = { ...changes, ...reasonChange(reason) };
  return Object.keys(all).length === 0 ? {} : { changes: all };
}
