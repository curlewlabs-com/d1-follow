// The audit's snapshot and history reads must seek by class or object.
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { AUDIT_SQL, readLedgerHistory } from "./audit-reads";
import type { SqlDatabase } from "./sql-database";
import { creatorStoreFixture } from "./sqlite-test-handle";

let db: SqlDatabase;
let sqlite: Database;

beforeEach(async () => {
  ({ db, sqlite } = await creatorStoreFixture());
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
