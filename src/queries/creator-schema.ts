// Typed declarations of the creator database columns used during query authoring.
import { defineTable, SqliteScalars } from "@curlewlabs-com/d1-typed-query";

const backoff = "follow_backoff";
const pass = "follow_pass";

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
} as const;
