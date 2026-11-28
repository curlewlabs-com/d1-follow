// A class's wait between creation attempts at the primary's gap
// (schema/creator.sql's follow_backoff).
import { integerField, type SqlDatabase } from "./sql-database";

export const BACKOFF_SQL = {
  readBackoff:
    "SELECT class_code, wait_ms, next_attempt_at_ms FROM follow_backoff",
  setBackoff:
    "INSERT INTO follow_backoff (class_code, wait_ms, next_attempt_at_ms) VALUES (?, ?, ?) ON CONFLICT (class_code) DO UPDATE SET wait_ms = excluded.wait_ms, next_attempt_at_ms = excluded.next_attempt_at_ms",
  clearBackoff: "DELETE FROM follow_backoff WHERE class_code = ?",
} as const;

// A class's backoff for attempts at the primary's gap. A class with none attempts on every pass.
export interface Backoff {
  readonly waitMs: number;
  readonly nextAttemptAtMs: number;
}

export async function readBackoff(
  db: SqlDatabase,
): Promise<ReadonlyMap<number, Backoff>> {
  const { results } = await db.prepare(BACKOFF_SQL.readBackoff).all();
  return new Map(
    results.map((row) => [
      integerField(row, "class_code"),
      {
        waitMs: integerField(row, "wait_ms"),
        nextAttemptAtMs: integerField(row, "next_attempt_at_ms"),
      },
    ]),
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
  await db.prepare(BACKOFF_SQL.clearBackoff).bind(classCode).run();
}
