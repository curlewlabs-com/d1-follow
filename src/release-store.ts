// The creator's release queue (schema/creator.sql's follow_release_pending).
// A hold starts as a slot leaves the registry and ends after it is released.
import { ledgerStatement } from "./ledger-store";
import { integerField, stringField, type SqlDatabase } from "./sql-database";

export const RELEASE_SQL = {
  holdForRelease:
    "INSERT INTO follow_release_pending (name, class_code, object_id, unregistered_at_ms) SELECT name, class_code, object_id, ? FROM follow_slot WHERE name = ? AND verified_at_ms IS ?",
  readReleasePending:
    "SELECT name, class_code, object_id, unregistered_at_ms FROM follow_release_pending ORDER BY unregistered_at_ms",
  readReleaseDue:
    "SELECT name, class_code, object_id, unregistered_at_ms FROM follow_release_pending WHERE class_code = ? AND unregistered_at_ms <= ? AND name NOT IN (SELECT value FROM json_each(?)) ORDER BY attempted_at_ms, unregistered_at_ms LIMIT ?",
  stampReleaseTried:
    "UPDATE follow_release_pending SET attempted_at_ms = ? WHERE name = ?",
  dropReleasePending: "DELETE FROM follow_release_pending WHERE name = ?",
  restampReleasePending:
    "UPDATE follow_release_pending SET unregistered_at_ms = max(unregistered_at_ms, ?) WHERE name = ?",
} as const;

// An object out of the registry and not released yet.
export interface PendingRelease {
  readonly name: string;
  readonly classCode: number;
  readonly objectId: string;
  readonly unregisteredAtMs: number;
}

export function pendingFromRow(row: unknown): PendingRelease {
  return {
    name: stringField(row, "name"),
    classCode: integerField(row, "class_code"),
    objectId: stringField(row, "object_id"),
    unregisteredAtMs: integerField(row, "unregistered_at_ms"),
  };
}

export async function readReleasePending(
  db: SqlDatabase,
): Promise<PendingRelease[]> {
  const { results } = await db.prepare(RELEASE_SQL.readReleasePending).all();
  return results.map(pendingFromRow);
}

// Up to `limit` of a class's releases that are due: out of the registry since
// `unregisteredByMs` or earlier and not named in `keep`, least recently
// attempted first.
export async function readReleaseDue(
  db: SqlDatabase,
  due: {
    readonly classCode: number;
    readonly unregisteredByMs: number;
    readonly keep: readonly string[];
    readonly limit: number;
  },
): Promise<PendingRelease[]> {
  const { results } = await db
    .prepare(RELEASE_SQL.readReleaseDue)
    .bind(
      due.classCode,
      due.unregisteredByMs,
      JSON.stringify(due.keep),
      due.limit,
    )
    .all();
  return results.map(pendingFromRow);
}

// A release's intent, written before the object is asked to empty itself, with
// the last-try time stamped on the pending row in the same batch. A release whose
// intent cannot be written does not run.
export async function beginRelease(
  db: SqlDatabase,
  release: PendingRelease & { readonly opId: string; readonly atMs: number },
): Promise<void> {
  await db.batch([
    ledgerStatement(db, {
      opId: release.opId,
      atMs: release.atMs,
      kind: "release_intent",
      classCode: release.classCode,
      name: release.name,
      objectId: release.objectId,
    }),
    db.prepare(RELEASE_SQL.stampReleaseTried).bind(release.atMs, release.name),
  ]);
}

// Moves a pending release's time to `atMs`, read after the unregister that
// queued it has committed, never earlier than it was. The unregister writes
// the time it sampled before its batch ran, and the settle time a release
// waits out has to run from when the object had certainly left, so a handoff
// that validated it during that batch still lands first.
export async function restampReleasePending(
  db: SqlDatabase,
  name: string,
  atMs: number,
): Promise<void> {
  await db.prepare(RELEASE_SQL.restampReleasePending).bind(atMs, name).run();
}

// A release's outcome, with the object leaving the pending set in one batch.
export async function recordReleased(
  db: SqlDatabase,
  release: PendingRelease & { readonly opId: string; readonly atMs: number },
): Promise<void> {
  await db.batch([
    ledgerStatement(db, {
      opId: release.opId,
      atMs: release.atMs,
      kind: "released",
      classCode: release.classCode,
      name: release.name,
      objectId: release.objectId,
    }),
    db.prepare(RELEASE_SQL.dropReleasePending).bind(release.name),
  ]);
}
