// Explain the stores' statements together so a new pass operation cannot
// accidentally make the permanent ledger or lane history a growing cost.
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { creatorStoreFixture } from "./sqlite-test-handle";
import type { SqlDatabase } from "./sql-database";
import { CREATOR_APP_SQL } from "./app-lane-reads";
import { AUDIT_SQL, readLedgerHistory } from "./audit-reads";
import { BACKOFF_SQL } from "./backoff-store";
import { CANDIDATE_SQL } from "./candidate-store";
import { HINT_WAIT_SQL } from "./hint-wait-store";
import { INTENT_SQL } from "./intent-store";
import { LANE_TARGET_SQL } from "./lane-target-store";
import { LEDGER_SQL } from "./ledger-store";
import { MODE_SQL } from "./mode-store";
import { NAME_COUNTER_SQL } from "./name-counter";
import { REGISTRY_SQL } from "./registry-store";
import { RELEASE_SQL } from "./release-store";
import { SLOT_IDENTITY_SQL } from "./slot-identity";
import { SPARE_SQL } from "./spare-store";

let db: SqlDatabase;
let sqlite: Database;

beforeEach(async () => {
  ({ db, sqlite } = await creatorStoreFixture());
});

describe("query plans", () => {
  // follow_ledger keeps every record for the life of the environment, so a
  // statement that walks it costs more on every pass. Each plan is SQLite's
  // own, read with the schema applied. A step on the ledger must name the index
  // it searches: SQLite reports a lookup no index serves as a bare
  // "SEARCH follow_ledger", not as SCAN, so looking for SCAN alone misses it.
  test.each(
    [
      REGISTRY_SQL,
      LEDGER_SQL,
      MODE_SQL,
      INTENT_SQL,
      RELEASE_SQL,
      BACKOFF_SQL,
      AUDIT_SQL,
      CANDIDATE_SQL,
      HINT_WAIT_SQL,
      LANE_TARGET_SQL,
      SPARE_SQL,
      SLOT_IDENTITY_SQL,
      NAME_COUNTER_SQL,
    ].flatMap((group) => Object.entries(group)),
  )("%s searches follow_ledger only through an index", (_, sql) => {
    const plan = sqlite.query(`EXPLAIN QUERY PLAN ${sql}`).all() as {
      detail: string;
    }[];
    expect(
      plan
        .map((step) => step.detail)
        .filter(
          (detail) =>
            /\bfollow_ledger\b/.test(detail) &&
            !/^SEARCH follow_ledger USING (?!AUTOMATIC)/.test(detail),
        ),
    ).toEqual([]);
  });
});

describe("the registry snapshot's plan", () => {
  // The audit reads a class's registry on every run, so each of its tables is
  // searched by the class, never walked.
  test("searches each table by its class", () => {
    const plan = sqlite
      .query(`EXPLAIN QUERY PLAN ${AUDIT_SQL.readRegistrySnapshot}`)
      .all() as { detail: string }[];
    const details = plan.map((step) => step.detail);
    expect(details.filter((detail) => /^SCAN /.test(detail))).toEqual([]);
    for (const table of [
      "follow_slot",
      "follow_spare",
      "follow_release_pending",
    ]) {
      expect(
        details.filter((detail) =>
          new RegExp(`^SEARCH ${table} USING .*\\(class_code=\\?\\)`).test(
            detail,
          ),
        ),
      ).toHaveLength(1);
    }
  });
});

describe("the ledger history's plan", () => {
  // Sorting would visit every ledger row for the object before applying LIMIT.
  test("reads the object's index range in order", () => {
    const plan = sqlite
      .query(`EXPLAIN QUERY PLAN ${AUDIT_SQL.readLedgerHistory}`)
      .all() as { detail: string }[];
    const details = plan.map((step) => step.detail);
    expect(details).toContain(
      "SEARCH follow_ledger USING INDEX follow_ledger_by_object (object_id=?)",
    );
    expect(details.filter((detail) => /TEMP B-TREE/.test(detail))).toEqual([]);
  });

  test("rejects a history read on a schema that would scan the ledger", async () => {
    sqlite.run("DROP INDEX follow_ledger_by_object");
    await expect(readLedgerHistory(db, "id-slot-01", 2)).rejects.toThrow(
      "no such index",
    );
  });
});

describe("app-database query plans", () => {
  // The change log is kept for the life of the environment, so the creator's
  // read of it must search its key, the lane then the sequence number; the
  // lane record is a row per lane. Each plan is SQLite's, read with lane.sql.
  test.each(Object.entries(CREATOR_APP_SQL))(
    "%s searches follow_lane_change only through its key",
    async (_, sql) => {
      const app = new Database(":memory:");
      app.run(
        await Bun.file(new URL("../schema/lane.sql", import.meta.url)).text(),
      );
      const plan = app.query(`EXPLAIN QUERY PLAN ${sql}`).all() as {
        detail: string;
      }[];
      expect(
        plan
          .map((step) => step.detail)
          .filter(
            (detail) =>
              /\bfollow_lane_change\b/.test(detail) &&
              !/^SEARCH follow_lane_change USING (?!AUTOMATIC)/.test(detail),
          ),
      ).toEqual([]);
    },
  );
});
