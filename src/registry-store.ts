// The base slot registry (schema/creator.sql's follow_slot). Its batches
// keep a slot's identity, verification, ledger and release hold consistent.
import type { Colo } from "./colo";
import { prepareCloseIntent } from "./intent-store";
import { LEDGER_KIND, ledgerStatement } from "./ledger-store";
import { REGISTRY_QUERIES } from "./queries/registry.generated";
import type { LANE_TARGET_QUERIES } from "./queries/lane-target.generated";
import type { SPARE_QUERIES } from "./queries/spare.generated";
import { prepareReleaseHold } from "./release-store";
import { holdIdentity, releaseIdentity } from "./slot-identity";
import {
  nullableColumn,
  requireColo,
  requireInteger,
  requireText,
  rowDecoder,
  type QueryColumns,
} from "./row-decoder";
import { prepareBound, returnedRows, type SqlDatabase } from "./sql-database";

export const REGISTRY_SQL = {
  readSlots: REGISTRY_QUERIES.readSlots.sql,
  // The frozen INSERT SELECT adds a constant-row scan to the plan.
  insertSlot:
    "INSERT INTO follow_slot (class_code, colo, name, object_id, registered_at_ms, verified_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
  // Both stamp statements match the slot only in the colo its answer came from
  // (stampVerified says why).
  recordFirstVerification: REGISTRY_QUERIES.recordFirstVerification.sql,
  // Never moves the time back (stampVerified says why); a slot not yet
  // verified takes the stamp as it is.
  stampVerified: REGISTRY_QUERIES.stampVerified.sql,
  // Each of an unregister's statements matches the slot only while its
  // verification is the one the pass decided on (unregisterSlot says why), and
  // the ledger row and the release-queue row are copied from the slot ahead of
  // the delete, while it is still there.
  recordUnregistered: REGISTRY_QUERIES.recordUnregistered.sql,
  deleteSlot: REGISTRY_QUERIES.deleteSlot.sql,
  // A slot kept where it moved: its row changes colo, recorded as leaving the
  // old colo and seeded in the new, since the ledger's kinds are fixed.
  moveSlot: REGISTRY_QUERIES.moveSlot.sql,
  recordMovedIn: REGISTRY_QUERIES.recordMovedIn.sql,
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

const slotColumns = {
  colo: requireColo,
  class_code: requireInteger,
  name: requireText,
  object_id: requireText,
  registered_at_ms: requireInteger,
  verified_at_ms: nullableColumn(requireInteger),
} satisfies QueryColumns<typeof REGISTRY_QUERIES.readSlots>;
const slotRow = rowDecoder(
  slotColumns satisfies QueryColumns<
    typeof SPARE_QUERIES.readSpares,
    typeof slotColumns
  > &
    QueryColumns<typeof LANE_TARGET_QUERIES.readSlotNamed, typeof slotColumns>,
);

export function slotFromRow(raw: unknown): Slot {
  const row = slotRow(raw);
  return {
    classCode: row.class_code,
    colo: row.colo,
    name: row.name,
    objectId: row.object_id,
    registeredAtMs: row.registered_at_ms,
    verifiedAtMs: row.verified_at_ms,
  };
}

export async function readSlots(db: SqlDatabase): Promise<Slot[]> {
  const { results } = await prepareBound(
    db,
    REGISTRY_QUERIES.readSlots.bound({}),
  ).all();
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
    ...(record.kind === "created" ? [prepareCloseIntent(db, record.opId)] : []),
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
    prepareBound(
      db,
      REGISTRY_QUERIES.recordFirstVerification.bound({
        opId: stamp.opId,
        atMs: stamp.atMs,
        kind: LEDGER_KIND.verified,
        name: stamp.name,
        colo: stamp.colo,
      }),
    ),
    prepareBound(
      db,
      REGISTRY_QUERIES.stampVerified.bound({
        atMs: stamp.atMs,
        name: stamp.name,
        colo: stamp.colo,
      }),
    ),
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
    prepareBound(
      db,
      REGISTRY_QUERIES.recordUnregistered.bound({
        opId: record.opId,
        atMs: record.atMs,
        kind: LEDGER_KIND.unregistered,
        detail: record.detail,
        name: slot.name,
        verifiedAtMs: slot.verifiedAtMs,
      }),
    ),
    // A base can be a promoted spare with an outstanding standby answer. A
    // backward clock must preserve its release hold from verification.
    prepareReleaseHold(db, {
      atMs: Math.max(record.atMs, slot.verifiedAtMs ?? record.atMs),
      name: slot.name,
      verifiedAtMs: slot.verifiedAtMs,
    }),
    releaseIdentity(db, "base", slot),
    prepareBound(
      db,
      REGISTRY_QUERIES.deleteSlot.bound({
        name: slot.name,
        verifiedAtMs: slot.verifiedAtMs,
      }),
    ),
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
    prepareBound(
      db,
      REGISTRY_QUERIES.recordUnregistered.bound({
        opId: to.opId,
        atMs: to.atMs,
        kind: LEDGER_KIND.unregistered,
        detail: `moved to ${to.colo}`,
        name: slot.name,
        verifiedAtMs: slot.verifiedAtMs,
      }),
    ),
    prepareBound(
      db,
      REGISTRY_QUERIES.moveSlot.bound({
        colo: to.colo,
        movedAtMs: verifiedAtMs,
        name: slot.name,
        verifiedAtMs: slot.verifiedAtMs,
      }),
    ),
    prepareBound(
      db,
      REGISTRY_QUERIES.recordMovedIn.bound({
        opId: to.opId,
        atMs: to.atMs,
        kind: LEDGER_KIND.seeded,
        detail: `moved from ${slot.colo}`,
        name: slot.name,
        colo: to.colo,
        verifiedAtMs,
      }),
    ),
  ]);
  return returnedVerification(results[1], "move's update");
}

const verifiedColumns = {
  verified_at_ms: requireInteger,
} satisfies QueryColumns<typeof REGISTRY_QUERIES.stampVerified>;
const verifiedRow = rowDecoder(
  verifiedColumns satisfies QueryColumns<
    typeof REGISTRY_QUERIES.moveSlot,
    typeof verifiedColumns
  > &
    QueryColumns<
      typeof SPARE_QUERIES.stampSpareVerified,
      typeof verifiedColumns
    > &
    QueryColumns<typeof SPARE_QUERIES.promoteSpare, typeof verifiedColumns>,
);

// The persisted stamp can be newer than the one this pass offered. Reading
// it from the write result lets the pass judge coverage without a second query.
export function returnedVerification(
  result: unknown,
  statement: string,
): number | null {
  const [row] = returnedRows(result, statement);
  return row === undefined ? null : verifiedRow(row).verified_at_ms;
}
