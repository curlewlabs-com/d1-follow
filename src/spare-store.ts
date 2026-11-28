// The spare table's statements (schema/creator.sql's follow_spare). A spare is
// an object of a class kept beside its base slot in the primary's colo (README
// sec."Spare slots in a table of their own"), which a verified spare can
// become.
import { prepareCloseIntent } from "./intent-store";
import { LEDGER_KIND, ledgerStatement } from "./ledger-store";
import { SPARE_QUERIES } from "./queries/spare.generated";
import { prepareBound, returnedRows, type SqlDatabase } from "./sql-database";
import { returnedVerification, slotFromRow, type Slot } from "./registry-store";
import type { Colo } from "./colo";
import { holdIdentity, releaseIdentity } from "./slot-identity";

// Keep these statements together so the creator's plan suite checks them.
export const SPARE_SQL = {
  // The spares (schema/creator.sql's follow_spare), in the registry's own
  // order: registration time, then name.
  readSpares: SPARE_QUERIES.readSpares.sql,
  // The frozen INSERT SELECT adds a constant-row scan to the plan.
  insertSpare:
    "INSERT INTO follow_spare (class_code, colo, name, object_id, registered_at_ms, verified_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
  // As the registry's stamp: both match the spare only in the colo its answer
  // came from.
  recordFirstSpareVerification: SPARE_QUERIES.recordFirstSpareVerification.sql,
  stampSpareVerified: SPARE_QUERIES.stampSpareVerified.sql,
  // As the registry's unregister: each statement matches the spare only while
  // its verification is the one the pass decided on.
  recordSpareUnregistered: SPARE_QUERIES.recordSpareUnregistered.sql,
  holdSpareForRelease: SPARE_QUERIES.holdSpareForRelease.sql,
  deleteSpare: SPARE_QUERIES.deleteSpare.sql,
  // A spare becomes its colo's base slot: copied into follow_slot while still a
  // spare, with the ledger row taken from it, then removed from follow_spare.
  recordPromoted: SPARE_QUERIES.recordPromoted.sql,
  promoteSpare: SPARE_QUERIES.promoteSpare.sql,
  deletePromotedSpare: SPARE_QUERIES.deletePromotedSpare.sql,
} as const;

// The spares, in registry order within each class and colo.
export async function readSpares(db: SqlDatabase): Promise<Slot[]> {
  const { results } = await prepareBound(
    db,
    SPARE_QUERIES.readSpares.bound({}),
  ).all();
  return results.map(slotFromRow);
}

// Registers a spare with its identity and the ledger row that records why, in
// one batch: a name or object id another registered slot holds fails the
// batch whole, so no record claims it.
export async function registerSpare(
  db: SqlDatabase,
  spare: Slot,
  record: { readonly opId: string; readonly kind: "created" | "seeded" },
): Promise<void> {
  await db.batch([
    holdIdentity(db, spare),
    db
      .prepare(SPARE_SQL.insertSpare)
      .bind(
        spare.classCode,
        spare.colo,
        spare.name,
        spare.objectId,
        spare.registeredAtMs,
        spare.verifiedAtMs,
      ),
    ledgerStatement(db, {
      opId: record.opId,
      atMs: spare.registeredAtMs,
      kind: record.kind,
      classCode: spare.classCode,
      name: spare.name,
      objectId: spare.objectId,
      colo: spare.colo,
    }),
    ...(record.kind === "created" ? [prepareCloseIntent(db, record.opId)] : []),
  ]);
}

// A spare's latest verification (creator-spares.ts decides what verifies one),
// recorded as stampVerified records a base slot's: only the first stamp writes
// a ledger row and it matches only in the colo the answer came from. Returns
// the stored verification or null when there was no match.
export async function stampSpareVerified(
  db: SqlDatabase,
  stamp: {
    readonly name: string;
    readonly colo: Colo;
    readonly opId: string;
    readonly atMs: number;
  },
): Promise<number | null> {
  const results = await db.batch([
    prepareBound(
      db,
      SPARE_QUERIES.recordFirstSpareVerification.bound({
        opId: stamp.opId,
        atMs: stamp.atMs,
        kind: LEDGER_KIND.verified,
        name: stamp.name,
        colo: stamp.colo,
      }),
    ),
    prepareBound(
      db,
      SPARE_QUERIES.stampSpareVerified.bound({
        atMs: stamp.atMs,
        name: stamp.name,
        colo: stamp.colo,
      }),
    ),
  ]);
  return returnedVerification(results[1], "spare stamp's update");
}

// Takes a spare out of the spare table into the release queue, as
// unregisterSlot does a base slot, and true when it did.
export async function unregisterSpare(
  db: SqlDatabase,
  spare: Pick<Slot, "name" | "verifiedAtMs">,
  record: {
    readonly opId: string;
    readonly atMs: number;
    readonly detail: string;
  },
): Promise<boolean> {
  const results = await db.batch([
    prepareBound(
      db,
      SPARE_QUERIES.recordSpareUnregistered.bound({
        opId: record.opId,
        atMs: record.atMs,
        kind: LEDGER_KIND.unregistered,
        detail: record.detail,
        name: spare.name,
        verifiedAtMs: spare.verifiedAtMs,
      }),
    ),
    // A clock correction cannot let release outrun an issued standby answer.
    prepareBound(
      db,
      SPARE_QUERIES.holdSpareForRelease.bound({
        atMs: Math.max(record.atMs, spare.verifiedAtMs ?? record.atMs),
        name: spare.name,
        verifiedAtMs: spare.verifiedAtMs,
      }),
    ),
    releaseIdentity(db, "spare", spare),
    prepareBound(
      db,
      SPARE_QUERIES.deleteSpare.bound({
        name: spare.name,
        verifiedAtMs: spare.verifiedAtMs,
      }),
    ),
  ]);
  return returnedRows(results[3], "spare unregister's delete").length > 0;
}

// Makes a verified spare its colo's base slot, in one batch with its ledger
// record (kind seeded: an object already placed, newly the registry's), so the
// colo keeps a base slot with no creation. Its identity stays as it is. Returns
// the copied verification, or null when the spare is gone or unverified. The
// caller promotes only into a colo whose base slot has left the registry:
// follow_slot's key refuses a second base slot there, failing the batch whole.
export async function promoteSpare(
  db: SqlDatabase,
  name: string,
  record: { readonly opId: string; readonly atMs: number },
): Promise<number | null> {
  const results = await db.batch([
    prepareBound(
      db,
      SPARE_QUERIES.recordPromoted.bound({
        opId: record.opId,
        atMs: record.atMs,
        kind: LEDGER_KIND.seeded,
        detail: "promoted from spare",
        name,
      }),
    ),
    prepareBound(db, SPARE_QUERIES.promoteSpare.bound({ name })),
    prepareBound(db, SPARE_QUERIES.deletePromotedSpare.bound({ name })),
  ]);
  return returnedVerification(results[1], "promotion's insert");
}
