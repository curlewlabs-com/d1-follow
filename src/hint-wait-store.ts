// The region hints' waits (schema/creator.sql's follow_hint_wait): for each
// region hint whose last round of probes taught nothing, how long it waits and
// when its next round is due. creator-hints.ts decides what a wait makes due;
// the batch that adds a candidate colo deletes every wait (candidate-store.ts).
import {
  requireInteger,
  requireText,
  rowDecoder,
  type QueryColumns,
} from "./row-decoder";
import {
  prepareBound,
  returnedRows,
  type SqlDatabase,
  type SqlStatement,
} from "./sql-database";
import { HINT_WAIT_QUERIES } from "./queries/hint-wait.generated";

// The statements, including the one candidate-store.ts batches, are checked
// in query-plans.test.ts. The table holds at most a row per region
// hint, so a full read is a handful of rows.
// Each write carries the lease guard, so a pass that lost its lease cannot put
// back a wait the next pass deleted.
export const HINT_WAIT_SQL = {
  readWaits: HINT_WAIT_QUERIES.readWaits.sql,
  writeWait: HINT_WAIT_QUERIES.writeWait.sql,
  deleteWait: HINT_WAIT_QUERIES.deleteWait.sql,
  deleteEveryWait: HINT_WAIT_QUERIES.deleteEveryWait.sql,
  holdsLease: HINT_WAIT_QUERIES.holdsLease.sql,
} as const;

export interface HintWait {
  readonly regionHint: string;
  readonly waitMs: number;
  // The start of the pass that set the wait, plus the wait.
  readonly dueAtMs: number;
}

const hintWaitRow = rowDecoder({
  region_hint: requireText,
  wait_ms: requireInteger,
  due_at_ms: requireInteger,
} satisfies QueryColumns<typeof HINT_WAIT_QUERIES.readWaits>);

export async function readHintWaits(db: SqlDatabase): Promise<HintWait[]> {
  const { results } = await prepareBound(
    db,
    HINT_WAIT_QUERIES.readWaits.bound({}),
  ).all();
  return results.map((raw) => {
    const row = hintWaitRow(raw);
    return {
      regionHint: row.region_hint,
      waitMs: row.wait_ms,
      dueAtMs: row.due_at_ms,
    };
  });
}

// Writes a region hint's wait while `holder` holds the pass lease; false when
// it does not, and nothing was written.
export async function writeHintWait(
  db: SqlDatabase,
  wait: HintWait,
  holder: string,
): Promise<boolean> {
  const { results } = await prepareBound(
    db,
    HINT_WAIT_QUERIES.writeWait.bound({
      regionHint: wait.regionHint,
      waitMs: wait.waitMs,
      dueAtMs: wait.dueAtMs,
      holder,
    }),
  ).all();
  return results.length > 0;
}

// Deletes a region hint's wait while `holder` holds the pass lease; false when
// it does not, and the wait is left to the pass that holds it. A wait already
// gone reads as deleted.
export async function deleteHintWait(
  db: SqlDatabase,
  regionHint: string,
  holder: string,
): Promise<boolean> {
  const results = await db.batch([
    prepareBound(
      db,
      HINT_WAIT_QUERIES.deleteWait.bound({ regionHint, holder }),
    ),
    prepareHintWaitLeaseCheck(db, holder),
  ]);
  return returnedRows(results[1], "hint wait delete's lease check").length > 0;
}

export function prepareDeleteAllHintWaits(
  db: SqlDatabase,
  holder: string,
): SqlStatement {
  return prepareBound(db, HINT_WAIT_QUERIES.deleteEveryWait.bound({ holder }));
}

// Check ownership in the delete's own batch so it answers for the same moment.
export function prepareHintWaitLeaseCheck(
  db: SqlDatabase,
  holder: string,
): SqlStatement {
  return prepareBound(db, HINT_WAIT_QUERIES.holdsLease.bound({ holder }));
}
