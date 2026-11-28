// The creator's release queue (schema/creator.sql's follow_release_pending).
// A hold starts as a slot leaves the registry and ends after it is released.
import { ledgerStatement } from "./ledger-store";
import { RELEASE_QUERIES } from "./queries/release.generated";
import {
  requireInteger,
  requireText,
  rowDecoder,
  type QueryColumns,
} from "./row-decoder";
import {
  prepareBound,
  type SqlDatabase,
  type SqlStatement,
} from "./sql-database";

export const RELEASE_SQL = {
  holdForRelease: RELEASE_QUERIES.holdForRelease.sql,
  readReleasePending: RELEASE_QUERIES.readReleasePending.sql,
  // The protected names have no fixed ceiling; the builder's JSON list requires one.
  readReleaseDue:
    "SELECT name, class_code, object_id, unregistered_at_ms FROM follow_release_pending WHERE class_code = ? AND unregistered_at_ms <= ? AND name NOT IN (SELECT value FROM json_each(?)) ORDER BY attempted_at_ms, unregistered_at_ms LIMIT ?",
  stampReleaseTried: RELEASE_QUERIES.stampReleaseTried.sql,
  dropReleasePending: RELEASE_QUERIES.dropReleasePending.sql,
  restampReleasePending: RELEASE_QUERIES.restampReleasePending.sql,
} as const;

// This reads the slot in its unregister batch, before its registry row is gone.
export function prepareReleaseHold(
  db: SqlDatabase,
  hold: {
    readonly name: string;
    readonly verifiedAtMs: number | null;
    readonly atMs: number;
  },
): SqlStatement {
  return prepareBound(db, RELEASE_QUERIES.holdForRelease.bound(hold));
}

// An object out of the registry and not released yet.
export interface PendingRelease {
  readonly name: string;
  readonly classCode: number;
  readonly objectId: string;
  readonly unregisteredAtMs: number;
}

const pendingRow = rowDecoder({
  name: requireText,
  class_code: requireInteger,
  object_id: requireText,
  unregistered_at_ms: requireInteger,
} satisfies QueryColumns<typeof RELEASE_QUERIES.readReleasePending>);

export function pendingFromRow(raw: unknown): PendingRelease {
  const row = pendingRow(raw);
  return {
    name: row.name,
    classCode: row.class_code,
    objectId: row.object_id,
    unregisteredAtMs: row.unregistered_at_ms,
  };
}

export async function readReleasePending(
  db: SqlDatabase,
): Promise<PendingRelease[]> {
  const { results } = await prepareBound(
    db,
    RELEASE_QUERIES.readReleasePending.bound({}),
  ).all();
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
    prepareBound(
      db,
      RELEASE_QUERIES.stampReleaseTried.bound({
        atMs: release.atMs,
        name: release.name,
      }),
    ),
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
  await prepareBound(
    db,
    RELEASE_QUERIES.restampReleasePending.bound({ atMs, name }),
  ).run();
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
    prepareBound(
      db,
      RELEASE_QUERIES.dropReleasePending.bound({ name: release.name }),
    ),
  ]);
}
