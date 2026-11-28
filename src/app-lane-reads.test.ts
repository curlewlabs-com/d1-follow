import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readLaneChangesAfter, readLaneHolders } from "./app-lane-reads";
import { LANE_CHANGED_BY } from "./lane";
import { AT_MS, sqliteHandle } from "./sqlite-test-handle";

// The creator must copy only new rows of the requested lane in sequence order
// before applying the limit and keep each current holder out of the release set.
test("reads ordered changes and current holders from the app database", async () => {
  using sqlite = new Database(":memory:");
  sqlite.run(
    await Bun.file(new URL("../schema/lane.sql", import.meta.url)).text(),
  );
  const appDb = sqliteHandle(sqlite);
  const recordChange = sqlite.prepare(
    "INSERT INTO follow_lane_change (lane, seq, from_holder, to_holder, changed_at_ms, changed_by) VALUES (?, ?, ?, ?, ?, ?)",
  );
  recordChange.run(
    1,
    3,
    "second",
    "current",
    AT_MS + 3,
    LANE_CHANGED_BY.operator,
  );
  recordChange.run(1, 1, null, "initial", AT_MS, LANE_CHANGED_BY.seeded);
  recordChange.run(
    2,
    2,
    "other-initial",
    "other-current",
    AT_MS + 1,
    LANE_CHANGED_BY.handed_off,
  );
  recordChange.run(
    1,
    2,
    "initial",
    "second",
    AT_MS + 2,
    LANE_CHANGED_BY.handed_off,
  );
  const recordLane = sqlite.prepare(
    "INSERT INTO follow_lane (lane, holder, seq, changed_at_ms, changed_by) VALUES (?, ?, ?, ?, ?)",
  );
  recordLane.run(1, "current", 3, AT_MS + 3, LANE_CHANGED_BY.operator);
  recordLane.run(2, "other-current", 2, AT_MS + 1, LANE_CHANGED_BY.handed_off);

  // The lane index can appear ordered even if the query drops ORDER BY.
  sqlite.run("PRAGMA reverse_unordered_selects = ON");
  expect(await readLaneChangesAfter(appDb, 1, 1, 1)).toEqual([
    {
      laneCode: 1,
      seq: 2,
      fromHolder: "initial",
      toHolder: "second",
      changedAtMs: AT_MS + 2,
      changedBy: "handed_off",
    },
  ]);
  expect(await readLaneChangesAfter(appDb, 1, 0, 1)).toEqual([
    {
      laneCode: 1,
      seq: 1,
      fromHolder: null,
      toHolder: "initial",
      changedAtMs: AT_MS,
      changedBy: "seeded",
    },
  ]);
  expect((await readLaneHolders(appDb)).sort()).toEqual([
    "current",
    "other-current",
  ]);
});
