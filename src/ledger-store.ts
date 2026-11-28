// The creator's durable history (schema/creator.sql's follow_ledger).
// Store batches append their own changes; the census reads it by object id
// and the creator copies the app's lane changes by sequence.
import type { Colo } from "./colo";
import { LANE_CHANGED_BY } from "./lane";
import { LEDGER_KIND, type LedgerKind } from "./ledger-kind";
import { MODE_CODE, type Mode } from "./mode-code";
import { LEDGER_QUERIES } from "./queries/ledger.generated";
import {
  nullableColumn,
  requireInteger,
  requireRowObject,
  requireText,
  rowDecoder,
  type QueryColumns,
} from "./row-decoder";
import {
  CreatorStoreError,
  prepareBound,
  type SqlDatabase,
  type SqlStatement,
} from "./sql-database";

export { LEDGER_KIND, type LedgerKind } from "./ledger-kind";

export type LaneChangedBy = keyof typeof LANE_CHANGED_BY;

export const LEDGER_SQL = {
  // The latest row per requested object, one indexed seek each: the object
  // index orders an object's rows by id, so `ORDER BY id DESC LIMIT 1` reads
  // one entry, however many intents an object's failing releases appended. A
  // grouped max(id) would return one row too, but SQLite drops its min/max
  // shortcut under GROUP BY and reads the whole history. An object the ledger
  // never names comes back with a null kind, which readLedgerKinds leaves out;
  // filtering it here would run the seek a second time. The builder requires
  // a ceiling that the census's JSON list does not have.
  readLedgerByObjects:
    "SELECT requested.value AS object_id, (SELECT kind FROM follow_ledger WHERE follow_ledger.object_id = requested.value ORDER BY follow_ledger.id DESC LIMIT 1) AS kind FROM json_each(?) AS requested",
  // The frozen INSERT SELECT forms for the ledger writes add a constant-row scan.
  appendLedger:
    "INSERT INTO follow_ledger (op_id, at_ms, kind, class_code, name, object_id, colo, lane_code, lane_seq, from_name, changed_by, mode, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  // The conflict target names schema/creator.sql's partial index, whose
  // WHERE has to match it.
  copyLaneChange: `INSERT INTO follow_ledger (op_id, at_ms, kind, name, lane_code, lane_seq, from_name, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (lane_code, lane_seq) WHERE kind = ${LEDGER_KIND.lane_changed} DO NOTHING`,
  lastCopiedLaneSeq: LEDGER_QUERIES.lastCopiedLaneSeq.sql,
} as const;

// One ledger row. Which fields a kind carries is schema/creator.sql's per-kind
// CHECK, so a row missing its identity is refused rather than written.
export interface LedgerEntry {
  readonly opId: string;
  readonly atMs: number;
  readonly kind: LedgerKind;
  readonly classCode?: number;
  readonly name?: string;
  readonly objectId?: string;
  readonly colo?: Colo;
  readonly laneCode?: number;
  readonly laneSeq?: number;
  readonly fromName?: string;
  readonly changedBy?: LaneChangedBy;
  readonly mode?: Mode;
  // Reason text for a person. Nothing parses it.
  readonly detail?: string;
}

const latestKindRow = rowDecoder<{ object_id: string; kind: number }>({
  object_id: requireText,
  kind: requireInteger,
});

const laneWatermarkRow = rowDecoder({
  seq: nullableColumn(requireInteger),
} satisfies QueryColumns<typeof LEDGER_QUERIES.lastCopiedLaneSeq>);

// The kind of the latest ledger row naming each of `objectIds`, for those the
// ledger names at all: what the ledger last said happened to the object.
export async function readLedgerKinds(
  db: SqlDatabase,
  objectIds: readonly string[],
): Promise<Map<string, LedgerKind>> {
  const { results } = await db
    .prepare(LEDGER_SQL.readLedgerByObjects)
    .bind(JSON.stringify(objectIds))
    .all();
  const latest = new Map<string, LedgerKind>();
  for (const raw of results) {
    requireRowObject(raw);
    if (raw["kind"] === null) continue;
    const row = latestKindRow(raw);
    latest.set(row.object_id, ledgerKindOf(row.kind));
  }
  return latest;
}

export function ledgerKindOf(code: number): LedgerKind {
  const kind = (Object.keys(LEDGER_KIND) as LedgerKind[]).find(
    (k) => LEDGER_KIND[k] === code,
  );
  if (kind === undefined) {
    throw new CreatorStoreError(`kind is not a ledger kind: ${code}`);
  }
  return kind;
}

// A statement that appends one ledger row, for a caller to batch with the act
// the row records.
export function ledgerStatement(
  db: SqlDatabase,
  entry: LedgerEntry,
): SqlStatement {
  return db
    .prepare(LEDGER_SQL.appendLedger)
    .bind(
      entry.opId,
      entry.atMs,
      LEDGER_KIND[entry.kind],
      entry.classCode ?? null,
      entry.name ?? null,
      entry.objectId ?? null,
      entry.colo ?? null,
      entry.laneCode ?? null,
      entry.laneSeq ?? null,
      entry.fromName ?? null,
      entry.changedBy === undefined ? null : LANE_CHANGED_BY[entry.changedBy],
      entry.mode === undefined ? null : MODE_CODE[entry.mode],
      entry.detail ?? null,
    );
}

// Copies one row of the app's lane change log (schema/lane.sql) into the
// ledger. A row already copied is left as it is, so a pass that repeats a copy
// after a lost answer writes nothing new.
export async function recordLaneChange(
  db: SqlDatabase,
  change: {
    readonly opId: string;
    readonly laneCode: number;
    readonly seq: number;
    // Null for the change that seeded the lane.
    readonly fromHolder: string | null;
    readonly toHolder: string;
    readonly changedAtMs: number;
    readonly changedBy: LaneChangedBy;
  },
): Promise<void> {
  await db
    .prepare(LEDGER_SQL.copyLaneChange)
    .bind(
      change.opId,
      change.changedAtMs,
      LEDGER_KIND.lane_changed,
      change.toHolder,
      change.laneCode,
      change.seq,
      change.fromHolder,
      LANE_CHANGED_BY[change.changedBy],
    )
    .run();
}

// The highest lane change sequence number the ledger holds for a lane, or null
// before its first copy: the creator copies the change log's rows above it.
export async function lastCopiedLaneSeq(
  db: SqlDatabase,
  laneCode: number,
): Promise<number | null> {
  const { results } = await prepareBound(
    db,
    LEDGER_QUERIES.lastCopiedLaneSeq.bound({ laneCode }),
  ).all();
  const [row] = results;
  return row === undefined ? null : laneWatermarkRow(row).seq;
}
