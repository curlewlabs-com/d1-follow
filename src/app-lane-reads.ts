// The creator's reads of the app database's lane tables (schema/lane.sql).
import { APP_LANE_QUERIES } from "./queries/app-lane.generated";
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
import type { LaneChangedBy } from "./ledger-store";
import { LANE_CHANGED_BY } from "./lane";

// Planned against schema/lane.sql rather than creator.sql. Each reads by the
// change log's key or the record's.
export const CREATOR_APP_SQL = {
  laneChangesAfter: APP_LANE_QUERIES.laneChangesAfter.sql,
  laneHolders: APP_LANE_QUERIES.laneHolders.sql,
} as const;

// One row of the app's lane change log (schema/lane.sql).
export interface LaneChangeRow {
  readonly laneCode: number;
  readonly seq: number;
  readonly fromHolder: string | null;
  readonly toHolder: string;
  readonly changedAtMs: number;
  readonly changedBy: LaneChangedBy;
}

const CHANGED_BY_OF_CODE: ReadonlyMap<number, LaneChangedBy> = new Map(
  Object.entries(LANE_CHANGED_BY).map(([by, code]) => [
    code,
    by as LaneChangedBy,
  ]),
);

const changeColumns = {
  changed_by: requireInteger,
  lane: requireInteger,
  seq: requireInteger,
  from_holder: nullableColumn(requireText),
  to_holder: requireText,
  changed_at_ms: requireInteger,
} satisfies QueryColumns<typeof APP_LANE_QUERIES.laneChangesAfter>;
const { changed_by: changedByColumn, ...changeDetails } = changeColumns;

const laneChangeCodeRow = rowDecoder({ changed_by: changedByColumn });
const laneChangeRow = rowDecoder(changeDetails);

const laneHolderRow = rowDecoder({
  holder: requireText,
} satisfies QueryColumns<typeof APP_LANE_QUERIES.laneHolders>);

// A lane's change-log rows after `afterSeq`, in order, at most `limit` of them:
// what the ledger has not copied yet.
export async function readLaneChangesAfter(
  appDb: SqlDatabase,
  laneCode: number,
  afterSeq: number,
  limit: number,
): Promise<LaneChangeRow[]> {
  const { results } = await prepareBound(
    appDb,
    APP_LANE_QUERIES.laneChangesAfter.bound({ laneCode, afterSeq, limit }),
  ).all();
  return results.map((raw) => {
    const code = laneChangeCodeRow(raw).changed_by;
    const changedBy = CHANGED_BY_OF_CODE.get(code);
    if (changedBy === undefined) {
      throw new CreatorStoreError(`changed_by is not a change code: ${code}`);
    }
    const row = laneChangeRow(raw);
    return {
      laneCode: row.lane,
      seq: row.seq,
      fromHolder: row.from_holder,
      toHolder: row.to_holder,
      changedAtMs: row.changed_at_ms,
      changedBy,
    };
  });
}

// Every lane's current holder, which the release rule never releases.
export async function readLaneHolders(appDb: SqlDatabase): Promise<string[]> {
  const { results } = await prepareBound(
    appDb,
    APP_LANE_QUERIES.laneHolders.bound({}),
  ).all();
  return results.map((row) => laneHolderRow(row).holder);
}
