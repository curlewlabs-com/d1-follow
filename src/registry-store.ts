// The base slot registry (schema/creator.sql's follow_slot). Its batches
// keep a slot's identity, verification, ledger and release hold consistent.
import { parseColo, type Colo } from "./colo";
import { INTENT_SQL } from "./intent-store";
import { LEDGER_KIND, ledgerStatement } from "./ledger-store";
import { RELEASE_SQL } from "./release-store";
import { holdIdentity, releaseIdentity } from "./slot-identity";
import {
  CreatorStoreError,
  field,
  integerField,
  returnedRows,
  stringField,
  type SqlDatabase,
} from "./sql-database";

export const REGISTRY_SQL = {
  readSlots:
    "SELECT class_code, colo, name, object_id, registered_at_ms, verified_at_ms FROM follow_slot ORDER BY class_code, colo",
  insertSlot:
    "INSERT INTO follow_slot (class_code, colo, name, object_id, registered_at_ms, verified_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
  // Both stamp statements match the slot only in the colo its answer came from
  // (stampVerified says why).
  recordFirstVerification:
    "INSERT INTO follow_ledger (op_id, at_ms, kind, class_code, name, object_id, colo) SELECT ?, ?, ?, class_code, name, object_id, colo FROM follow_slot WHERE name = ? AND colo = ? AND verified_at_ms IS NULL",
  // Never moves the time back (stampVerified says why); a slot not yet
  // verified takes the stamp as it is.
  stampVerified:
    "UPDATE follow_slot SET verified_at_ms = max(ifnull(verified_at_ms, 0), ?) WHERE name = ? AND colo = ? RETURNING verified_at_ms",
  // Each of an unregister's statements matches the slot only while its
  // verification is the one the pass decided on (unregisterSlot says why), and
  // the ledger row and the release-queue row are copied from the slot ahead of
  // the delete, while it is still there.
  recordUnregistered:
    "INSERT INTO follow_ledger (op_id, at_ms, kind, class_code, name, object_id, colo, detail) SELECT ?, ?, ?, class_code, name, object_id, colo, ? FROM follow_slot WHERE name = ? AND verified_at_ms IS ?",
  deleteSlot:
    "DELETE FROM follow_slot WHERE name = ? AND verified_at_ms IS ? RETURNING name",
  // A slot kept where it moved: its row changes colo, recorded as leaving the
  // old colo and seeded in the new, since the ledger's kinds are fixed.
  moveSlot:
    "UPDATE follow_slot SET colo = ?, verified_at_ms = ? WHERE name = ? AND verified_at_ms IS ? RETURNING verified_at_ms",
  recordMovedIn:
    "INSERT INTO follow_ledger (op_id, at_ms, kind, class_code, name, object_id, colo, detail) SELECT ?, ?, ?, class_code, name, object_id, colo, ? FROM follow_slot WHERE name = ? AND colo = ? AND verified_at_ms = ?",
} as const;

export interface Slot {
  readonly classCode: number;
  readonly colo: Colo;
  readonly name: string;
  readonly objectId: string;
  readonly registeredAtMs: number;
  // Null until the slot is first verified: a base slot by an answer from its
  // colo, a spare as creator-spares.ts decides.
  readonly verifiedAtMs: number | null;
}

export function slotFromRow(row: unknown): Slot {
  const colo = parseColo(field(row, "colo"));
  if (colo === null) {
    throw new CreatorStoreError(
      `colo is not a colo: ${String(field(row, "colo"))}`,
    );
  }
  const verified = field(row, "verified_at_ms");
  return {
    classCode: integerField(row, "class_code"),
    colo,
    name: stringField(row, "name"),
    objectId: stringField(row, "object_id"),
    registeredAtMs: integerField(row, "registered_at_ms"),
    verifiedAtMs:
      verified === null ? null : integerField(row, "verified_at_ms"),
  };
}

export async function readSlots(db: SqlDatabase): Promise<Slot[]> {
  const { results } = await db.prepare(REGISTRY_SQL.readSlots).all();
  return results.map(slotFromRow);
}

// Registers a slot with the ledger row that records why, in one batch, so a
// registry row never exists without its record. `kind` is `created` for a
// slot the creator made and `seeded` for an object that was serving already.
export async function registerSlot(
  db: SqlDatabase,
  slot: Slot,
  record: { readonly opId: string; readonly kind: "created" | "seeded" },
): Promise<void> {
  await db.batch([
    holdIdentity(db, slot),
    db
      .prepare(REGISTRY_SQL.insertSlot)
      .bind(
        slot.classCode,
        slot.colo,
        slot.name,
        slot.objectId,
        slot.registeredAtMs,
        slot.verifiedAtMs,
      ),
    ledgerStatement(db, {
      opId: record.opId,
      atMs: slot.registeredAtMs,
      kind: record.kind,
      classCode: slot.classCode,
      name: slot.name,
      objectId: slot.objectId,
      colo: slot.colo,
    }),
    // A created slot closes its creation's intent. A seed has no creation
    // intent to close, whatever its op id.
    ...(record.kind === "created"
      ? [db.prepare(INTENT_SQL.closeIntent).bind(record.opId)]
      : []),
  ]);
}

// Stamps a slot's latest answer from `colo` and returns the stored time, or
// null when the slot was no longer registered there. Only the first stamp is
// a verification change, so only it writes a ledger row, in the same batch;
// later stamps refresh the time and never move it back, since a pass stamps
// without holding its lease and a stale one can land after a newer answer.
// The colo binds the stamp to
// the row the answer was about: a pass that lost its lease can stamp after
// another pass moved the slot's row to a new colo, and an answer from the old
// colo says nothing about the new one. A slot that stops answering from its
// colo leaves the registry through unregisterSlot, which records that change.
export async function stampVerified(
  db: SqlDatabase,
  stamp: {
    readonly name: string;
    readonly colo: Colo;
    readonly opId: string;
    readonly atMs: number;
  },
): Promise<number | null> {
  const results = await db.batch([
    // Ahead of the update, which is what makes "first" observable.
    db
      .prepare(REGISTRY_SQL.recordFirstVerification)
      .bind(
        stamp.opId,
        stamp.atMs,
        LEDGER_KIND.verified,
        stamp.name,
        stamp.colo,
      ),
    db
      .prepare(REGISTRY_SQL.stampVerified)
      .bind(stamp.atMs, stamp.name, stamp.colo),
  ]);
  return returnedVerification(results[1], "stamp's update");
}

// Takes a slot out of the registry with the ledger row that says why, in one
// batch, and true when it did. `slot` is the slot as the caller read it, and
// the batch acts only while the slot still carries that verification: a pass
// stamps without holding its lease, so one that lost it can verify a slot
// after the lease's holder read it, and that holder's decision to unregister
// was made on the older answer. A slot verified since is left registered,
// with no record, for the next pass to judge.
export async function unregisterSlot(
  db: SqlDatabase,
  slot: Pick<Slot, "name" | "verifiedAtMs">,
  record: {
    readonly opId: string;
    readonly atMs: number;
    readonly detail: string;
  },
): Promise<boolean> {
  const results = await db.batch([
    db
      .prepare(REGISTRY_SQL.recordUnregistered)
      .bind(
        record.opId,
        record.atMs,
        LEDGER_KIND.unregistered,
        record.detail,
        slot.name,
        slot.verifiedAtMs,
      ),
    // A base can be a promoted spare with an outstanding standby answer. A
    // backward clock must preserve its release hold from verification.
    db
      .prepare(RELEASE_SQL.holdForRelease)
      .bind(
        Math.max(record.atMs, slot.verifiedAtMs ?? record.atMs),
        slot.name,
        slot.verifiedAtMs,
      ),
    releaseIdentity(db, "base", slot),
    db.prepare(REGISTRY_SQL.deleteSlot).bind(slot.name, slot.verifiedAtMs),
  ]);
  return returnedRows(results[3], "unregister's delete").length > 0;
}

// Keeps a slot that moved where it now is: its registry row takes the new colo
// and a fresh verification, with the ledger recording it out of the old colo
// and seeded in the new, in one batch. Like an unregister it goes ahead only
// while the slot carries the verification the pass read, and the registry's
// key refuses a colo where the class already has its slot, failing the batch
// whole. The stored verification is returned when the slot moves.
export async function moveSlot(
  db: SqlDatabase,
  slot: Pick<Slot, "name" | "colo" | "verifiedAtMs">,
  to: { readonly colo: Colo; readonly atMs: number; readonly opId: string },
): Promise<number | null> {
  // A moved, promoted spare still owes the release hold from its last
  // verification. Moving it cannot rewind that stamp on a backward clock.
  const verifiedAtMs = Math.max(slot.verifiedAtMs ?? to.atMs, to.atMs);
  const results = await db.batch([
    db
      .prepare(REGISTRY_SQL.recordUnregistered)
      .bind(
        to.opId,
        to.atMs,
        LEDGER_KIND.unregistered,
        `moved to ${to.colo}`,
        slot.name,
        slot.verifiedAtMs,
      ),
    db
      .prepare(REGISTRY_SQL.moveSlot)
      .bind(to.colo, verifiedAtMs, slot.name, slot.verifiedAtMs),
    db
      .prepare(REGISTRY_SQL.recordMovedIn)
      .bind(
        to.opId,
        to.atMs,
        LEDGER_KIND.seeded,
        `moved from ${slot.colo}`,
        slot.name,
        to.colo,
        verifiedAtMs,
      ),
  ]);
  return returnedVerification(results[1], "move's update");
}

// The persisted stamp can be newer than the one this pass offered. Reading
// it from the write result lets the pass judge coverage without a second query.
export function returnedVerification(
  result: unknown,
  statement: string,
): number | null {
  const [row] = returnedRows(result, statement);
  return row === undefined ? null : integerField(row, "verified_at_ms");
}
