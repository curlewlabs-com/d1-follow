// The release hold in SQLite, from unregistering a slot through the final record.
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import type { Colo } from "./colo";
import {
  creatorStoreFixture,
  AT_MS,
  LANE_CLASS,
  slot,
} from "./sqlite-test-handle";
import type { SqlDatabase } from "./sql-database";
import { registerSlot, unregisterSlot } from "./registry-store";
import {
  RELEASE_SQL,
  beginRelease,
  readReleasePending,
  recordReleased,
  restampReleasePending,
} from "./release-store";

const MIA = "MIA" as Colo;

let db: SqlDatabase;
let ledger: () => Record<string, unknown>[];
let sqlite: Database;

beforeEach(async () => {
  ({ db, ledger, sqlite } = await creatorStoreFixture());
});

describe("release", () => {
  const out = slot(LANE_CLASS, MIA, "lane-slot-03");

  // Leaving the registry is not a release: the object stays until the release
  // rule allows it, and the creator has to know it is there.
  test("an unregistered slot waits for release, and leaves with its record", async () => {
    await registerSlot(db, out, { opId: "a", kind: "created" });
    await unregisterSlot(db, out, {
      opId: "b",
      atMs: AT_MS + 5,
      detail: "answered from IAD",
    });
    const [pending] = await readReleasePending(db);
    expect(pending).toEqual({
      name: "lane-slot-03",
      classCode: LANE_CLASS,
      objectId: "id-lane-slot-03",
      unregisteredAtMs: AT_MS + 5,
    });
    if (pending === undefined) throw new Error("no pending release");

    // An older post-commit observation must not shorten the release hold.
    await restampReleasePending(db, out.name, AT_MS + 8);
    await restampReleasePending(db, out.name, AT_MS + 7);
    expect(await readReleasePending(db)).toEqual([
      { ...pending, unregisteredAtMs: AT_MS + 8 },
    ]);

    await beginRelease(db, { ...pending, opId: "c", atMs: AT_MS + 9 });
    await recordReleased(db, { ...pending, opId: "c", atMs: AT_MS + 10 });

    expect(await readReleasePending(db)).toEqual([]);
    expect(
      ledger()
        .slice(-2)
        .map((row) => [row["op_id"], row["kind"], row["object_id"]]),
    ).toEqual([
      ["c", 6, "id-lane-slot-03"],
      ["c", 7, "id-lane-slot-03"],
    ]);
  });
});

describe("the release read's plan", () => {
  // The pending set has no bound of its own, so the pass's read of it must walk
  // the due index in its order and stop at its LIMIT: a sort would read every
  // pending row of the class first.
  test("walks follow_release_pending_due without sorting", () => {
    const plan = sqlite
      .query(`EXPLAIN QUERY PLAN ${RELEASE_SQL.readReleaseDue}`)
      .all() as { detail: string }[];
    const details = plan.map((step) => step.detail);
    expect(
      details.filter((detail) => /\bfollow_release_pending\b/.test(detail)),
    ).toEqual([
      "SEARCH follow_release_pending USING INDEX follow_release_pending_due (class_code=?)",
    ]);
    expect(details.filter((detail) => /TEMP B-TREE/.test(detail))).toEqual([]);
  });
});
