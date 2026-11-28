// Typed declarations for the lane tables applied to the app database.
import {
  defineTable,
  nullable,
  SqliteScalars,
} from "@curlewlabs-com/d1-typed-query";

const lane = "follow_lane";
const laneChange = "follow_lane_change";

export const appTables = {
  [lane]: defineTable(lane, {
    lane: SqliteScalars.integer,
    holder: SqliteScalars.text,
    seq: SqliteScalars.integer,
    run_colo: nullable(SqliteScalars.text),
    run_count: SqliteScalars.integer,
    run_last_at_ms: nullable(SqliteScalars.integer),
    changed_at_ms: SqliteScalars.integer,
    changed_by: SqliteScalars.integer,
  }),
  [laneChange]: defineTable(laneChange, {
    lane: SqliteScalars.integer,
    seq: SqliteScalars.integer,
    from_holder: nullable(SqliteScalars.text),
    to_holder: SqliteScalars.text,
    changed_at_ms: SqliteScalars.integer,
    changed_by: SqliteScalars.integer,
  }),
} as const;
