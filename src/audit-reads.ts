// The reads an app's audit makes of the creator's database: a class's registry
// as one consistent snapshot, and one object's ledger history. Both are reads
// of tables the package owns, so their statements and plans live here rather
// than in the app.
import { parseColo, type Colo } from "./colo";
import { AUDIT_QUERIES } from "./queries/audit.generated";
import {
  nullableColumn,
  requireInteger,
  requireText,
  rowDecoder,
  type QueryColumns,
} from "./row-decoder";
import {
  CreatorStoreError,
  prepareBound,
  type SqlDatabase,
} from "./sql-database";
import { ledgerKindOf, type LedgerKind } from "./ledger-store";
import { pendingFromRow, type PendingRelease } from "./release-store";
import { slotFromRow, type Slot } from "./registry-store";

// Every statement this module runs, so the store's tests check each one's
// query plan the same way as the store's own.
export const AUDIT_SQL = {
  // One statement over the three tables, so a promotion or an unregister that
  // commits between two reads cannot hide an object from all of them, or show
  // it in two. Each branch seeks its table's class index using the same
  // SQLite parameter, which the freezer cannot share across arms.
  readRegistrySnapshot:
    "SELECT 1 AS source, class_code, colo, name, object_id, registered_at_ms, verified_at_ms, NULL AS unregistered_at_ms FROM follow_slot WHERE class_code = ?1 " +
    "UNION ALL SELECT 2, class_code, colo, name, object_id, registered_at_ms, verified_at_ms, NULL FROM follow_spare WHERE class_code = ?1 " +
    "UNION ALL SELECT 3, class_code, NULL, name, object_id, NULL, NULL, unregistered_at_ms FROM follow_release_pending WHERE class_code = ?1",
  // follow_ledger_by_object is keyed by object alone and orders an object's
  // rows by id, so the LIMIT bounds the entries the read visits. A filter on
  // kind here would let the read walk past every row it discards. Require the
  // index so an older database without it fails the read before a table scan.
  readLedgerHistory: AUDIT_QUERIES.readLedgerHistory.sql,
} as const;

// A class's registry at one instant: its base slots, its spares, and the
// objects out of the registry that are not released yet.
export interface RegistrySnapshot {
  readonly slots: readonly Slot[];
  readonly spares: readonly Slot[];
  readonly pendingReleases: readonly PendingRelease[];
}

const snapshotSourceRow = rowDecoder<{ source: number }>({
  source: requireInteger,
});

export async function readRegistrySnapshot(
  db: SqlDatabase,
  classCode: number,
): Promise<RegistrySnapshot> {
  const { results } = await db
    .prepare(AUDIT_SQL.readRegistrySnapshot)
    .bind(classCode)
    .all();
  const slots: Slot[] = [];
  const spares: Slot[] = [];
  const pendingReleases: PendingRelease[] = [];
  for (const row of results) {
    const { source } = snapshotSourceRow(row);
    if (source === 1) {
      slots.push(auditSlotFromRow(row));
    } else if (source === 2) {
      spares.push(auditSlotFromRow(row));
    } else if (source === 3) {
      pendingReleases.push(pendingFromRow(row));
    } else {
      throw new CreatorStoreError(
        `unknown registry snapshot source: ${source}`,
      );
    }
  }
  return { slots, spares, pendingReleases };
}

function auditSlotFromRow(row: unknown): Slot {
  const slot = slotFromRow(row);
  if (slot.verifiedAtMs !== null)
    auditTimestamp(slot.verifiedAtMs, "verified_at_ms");
  return slot;
}

interface LedgerHistoryFields {
  readonly atMs: number;
  // The colo the act recorded, where it learned one.
  readonly colo: Colo | null;
}

// One ledger row about an object. Lane and mode changes can identify a lane
// in place of an object class, and a mode change can omit the object name.
export type LedgerHistoryEntry = LedgerHistoryFields &
  (
    | {
        readonly kind: Exclude<LedgerKind, "lane_changed" | "mode_changed">;
        readonly classCode: number;
        readonly name: string;
      }
    | {
        readonly kind: "lane_changed";
        readonly classCode: number | null;
        readonly name: string;
      }
    | {
        readonly kind: "mode_changed";
        readonly classCode: number | null;
        readonly name: string | null;
      }
  );

// The first `limit` ledger rows naming `objectId`, in ledger insertion order.
// The limit is a nonnegative safe integer. A caller that must know whether it
// read the whole history asks for one row more than it keeps.
export async function readLedgerHistory(
  db: SqlDatabase,
  objectId: string,
  limit: number,
): Promise<LedgerHistoryEntry[]> {
  // SQLite treats a negative LIMIT as an unbounded read.
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError("ledger history requires a nonnegative integer limit");
  }
  const { results } = await prepareBound(
    db,
    AUDIT_QUERIES.readLedgerHistory.bound({ objectId, limit }),
  ).all();
  return results.map(ledgerHistoryFromRow);
}

const historyColumns = {
  kind: requireInteger,
  at_ms: requireAuditTimestamp,
  colo: requireAuditColo,
  class_code: nullableColumn(requireInteger),
  name: nullableColumn(requireText),
} satisfies QueryColumns<typeof AUDIT_QUERIES.readLedgerHistory>;
const { kind: kindColumn, ...historyDetails } = historyColumns;
const historyKindRow = rowDecoder({ kind: kindColumn });
const ledgerHistoryRow = rowDecoder(historyDetails);

function ledgerHistoryFromRow(raw: unknown): LedgerHistoryEntry {
  const kind = ledgerKindOf(historyKindRow(raw).kind);
  const {
    at_ms: atMs,
    colo,
    class_code: classCode,
    name,
  } = ledgerHistoryRow(raw);
  if (kind === "mode_changed") return { kind, atMs, colo, classCode, name };

  if (kind === "lane_changed") {
    requireText(name, "name");
    return { kind, atMs, colo, classCode, name };
  }

  requireInteger(classCode, "class_code");
  requireText(name, "name");
  return { kind, atMs, colo, classCode, name };
}

function requireAuditTimestamp(
  value: unknown,
  column: string,
): asserts value is number {
  requireInteger(value, column);
  auditTimestamp(value, column);
}

// A pre-epoch record would make an object's registration appear to cover
// traffic before the audit has evidence it was serving.
function auditTimestamp(value: number, key: string): void {
  if (value < 0) {
    throw new CreatorStoreError(`${key} is before the Unix epoch: ${value}`);
  }
}

function requireAuditColo(
  value: unknown,
  column: string,
): asserts value is Colo | null {
  if (value !== null && parseColo(value) === null) {
    throw new CreatorStoreError(
      `${column} is not a colo: ${JSON.stringify(value)}`,
    );
  }
}
