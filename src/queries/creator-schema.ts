// Typed declarations of the creator database columns used during query authoring.
import {
  defineTable,
  nullable,
  SqliteScalars,
} from "@curlewlabs-com/d1-typed-query";

const backoff = "follow_backoff";
const pass = "follow_pass";
const colo = "follow_colo";
const regionHint = "follow_region_hint";
const hintWait = "follow_hint_wait";
const mode = "follow_mode";
const ledger = "follow_ledger";
const openIntent = "follow_open_intent";
const releasePending = "follow_release_pending";
const slot = "follow_slot";
const spare = "follow_spare";
const slotName = "follow_slot_name";

const slotColumns = {
  class_code: SqliteScalars.integer,
  colo: SqliteScalars.text,
  name: SqliteScalars.text,
  object_id: SqliteScalars.text,
  registered_at_ms: SqliteScalars.integer,
  verified_at_ms: nullable(SqliteScalars.integer),
};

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
  [mode]: defineTable(mode, {
    subject_kind: SqliteScalars.integer,
    subject_code: SqliteScalars.integer,
    mode: SqliteScalars.integer,
    changed_at_ms: SqliteScalars.integer,
  }),
  [ledger]: defineTable(ledger, {
    id: SqliteScalars.integer,
    op_id: SqliteScalars.text,
    at_ms: SqliteScalars.integer,
    kind: SqliteScalars.integer,
    class_code: nullable(SqliteScalars.integer),
    name: nullable(SqliteScalars.text),
    object_id: nullable(SqliteScalars.text),
    colo: nullable(SqliteScalars.text),
    lane_code: nullable(SqliteScalars.integer),
    lane_seq: nullable(SqliteScalars.integer),
    from_name: nullable(SqliteScalars.text),
    changed_by: nullable(SqliteScalars.integer),
    mode: nullable(SqliteScalars.integer),
    detail: nullable(SqliteScalars.text),
  }),
  [openIntent]: defineTable(openIntent, {
    op_id: SqliteScalars.text,
    class_code: SqliteScalars.integer,
    name: SqliteScalars.text,
    at_ms: SqliteScalars.integer,
  }),
  [releasePending]: defineTable(releasePending, {
    name: SqliteScalars.text,
    class_code: SqliteScalars.integer,
    object_id: SqliteScalars.text,
    unregistered_at_ms: SqliteScalars.integer,
    attempted_at_ms: nullable(SqliteScalars.integer),
  }),
  [slot]: defineTable(slot, slotColumns),
  [spare]: defineTable(spare, slotColumns),
  [slotName]: defineTable(slotName, {
    name: SqliteScalars.text,
    object_id: SqliteScalars.text,
  }),
} as const;
