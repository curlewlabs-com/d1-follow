// A class's wait between creation attempts at the primary's gap
// (schema/creator.sql's follow_backoff).
import { BACKOFF_QUERIES } from "./queries/backoff.generated";
import { requireInteger, rowDecoder, type QueryColumns } from "./row-decoder";
import { prepareBound, type SqlDatabase } from "./sql-database";

export const BACKOFF_SQL = {
  readBackoff: BACKOFF_QUERIES.readBackoff.sql,
  // The builder emits INSERT ... SELECT, adding a scan to the compiled plan.
  setBackoff:
    "INSERT INTO follow_backoff (class_code, wait_ms, next_attempt_at_ms) VALUES (?, ?, ?) ON CONFLICT (class_code) DO UPDATE SET wait_ms = excluded.wait_ms, next_attempt_at_ms = excluded.next_attempt_at_ms",
  clearBackoff: BACKOFF_QUERIES.clearBackoff.sql,
} as const;

// A class's backoff for attempts at the primary's gap. A class with none attempts on every pass.
export interface Backoff {
  readonly waitMs: number;
  readonly nextAttemptAtMs: number;
}

const backoffRow = rowDecoder({
  class_code: requireInteger,
  wait_ms: requireInteger,
  next_attempt_at_ms: requireInteger,
} satisfies QueryColumns<typeof BACKOFF_QUERIES.readBackoff>);

export async function readBackoff(
  db: SqlDatabase,
): Promise<ReadonlyMap<number, Backoff>> {
  const { results } = await prepareBound(
    db,
    BACKOFF_QUERIES.readBackoff.bound({}),
  ).all();
  return new Map(
    results.map((raw) => {
      const row = backoffRow(raw);
      return [
        row.class_code,
        { waitMs: row.wait_ms, nextAttemptAtMs: row.next_attempt_at_ms },
      ];
    }),
  );
}

export async function setBackoff(
  db: SqlDatabase,
  classCode: number,
  backoff: Backoff,
): Promise<void> {
  await db
    .prepare(BACKOFF_SQL.setBackoff)
    .bind(classCode, backoff.waitMs, backoff.nextAttemptAtMs)
    .run();
}

export async function clearBackoff(
  db: SqlDatabase,
  classCode: number,
): Promise<void> {
  await prepareBound(
    db,
    BACKOFF_QUERIES.clearBackoff.bound({ classCode }),
  ).run();
}
