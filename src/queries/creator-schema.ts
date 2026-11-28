// Typed declarations of the creator database columns used during query authoring.
import { defineTable, SqliteScalars } from "@curlewlabs-com/d1-typed-query";

const backoff = "follow_backoff";
const pass = "follow_pass";
const colo = "follow_colo";
const regionHint = "follow_region_hint";
const hintWait = "follow_hint_wait";

export const creatorTables = {
  [backoff]: defineTable(backoff, {
    class_code: SqliteScalars.integer,
    wait_ms: SqliteScalars.integer,
    next_attempt_at_ms: SqliteScalars.integer,
  }),
  [pass]: defineTable(pass, {
    id: SqliteScalars.integer,
    holder: SqliteScalars.text,
    claimed_until_ms: SqliteScalars.integer,
  }),
  [colo]: defineTable(colo, {
    colo: SqliteScalars.text,
    added_at_ms: SqliteScalars.integer,
  }),
  [regionHint]: defineTable(regionHint, {
    region_hint: SqliteScalars.text,
    added_at_ms: SqliteScalars.integer,
  }),
  [hintWait]: defineTable(hintWait, {
    region_hint: SqliteScalars.text,
    wait_ms: SqliteScalars.integer,
    due_at_ms: SqliteScalars.integer,
  }),
} as const;
