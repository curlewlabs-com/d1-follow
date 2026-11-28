// Build-time reads and lease-guarded writes for the region-hint waits.
import {
  and,
  buildQuery,
  columnValue,
  conflictDoUpdate,
  count,
  deleteFrom,
  eqParam,
  excludedTable,
  insert,
  orderBy,
  project,
  select,
  setParam,
  setValue,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";
import { holdsPassLease } from "./pass-lease";

const { follow_hint_wait: wait } = creatorTables;
const excluded = excludedTable(wait);

export const HINT_WAIT_QUERIES = {
  readWaits: buildQuery(
    select({
      from: wait,
      columns: [
        project(wait.region_hint),
        project(wait.wait_ms),
        project(wait.due_at_ms),
      ],
      orderBy: [orderBy(wait.region_hint)],
    }),
  ),
  writeWait: buildQuery(
    insert({
      table: wait,
      values: [
        setParam(wait.region_hint, "regionHint"),
        setParam(wait.wait_ms, "waitMs"),
        setParam(wait.due_at_ms, "dueAtMs"),
      ],
      where: holdsPassLease,
      onConflict: conflictDoUpdate({
        target: [wait.region_hint],
        excluded,
        set: [
          setValue(wait.wait_ms, columnValue(excluded.wait_ms)),
          setValue(wait.due_at_ms, columnValue(excluded.due_at_ms)),
        ],
      }),
      returning: [wait.region_hint],
    }),
  ),
  deleteWait: buildQuery(
    deleteFrom({
      table: wait,
      where: and([eqParam(wait.region_hint, "regionHint"), holdsPassLease]),
    }),
  ),
  deleteEveryWait: buildQuery(
    deleteFrom({ table: wait, where: holdsPassLease }),
  ),
  holdsLease: buildQuery(
    select({ columns: [project(count(1), "held")], where: holdsPassLease }),
  ),
} as const;
