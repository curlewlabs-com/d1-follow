// Registration identity must disappear when the slot leaves the registry.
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
import { readPlacementClaim, registeredClassOf } from "./slot-identity";

const MIA = "MIA" as Colo;

let db: SqlDatabase;

beforeEach(async () => {
  ({ db } = await creatorStoreFixture());
});

describe("registration identity", () => {
  // The app's placement method refuses by this read, so a name that left the
  // registry has to stop reading as registered, or the creator could never
  // release it.
  test("a name reads as registered under its class until it is unregistered", async () => {
    const lane = slot(LANE_CLASS, MIA, "lane-slot-03");
    await registerSlot(db, lane, { opId: "a", kind: "created" });
    expect(await registeredClassOf(db, "lane-slot-03")).toBe(LANE_CLASS);
    expect(await registeredClassOf(db, "lane-slot-04")).toBeNull();
    expect(await readPlacementClaim(db, lane.name)).toEqual({
      kind: "registered",
      classCode: LANE_CLASS,
    });

    await unregisterSlot(db, lane, { opId: "b", atMs: AT_MS, detail: "gone" });
    expect(await registeredClassOf(db, "lane-slot-03")).toBeNull();
    expect(await readPlacementClaim(db, lane.name)).toEqual({
      kind: "pending_release",
      classCode: LANE_CLASS,
      unregisteredAtMs: AT_MS,
    });
    expect(await readPlacementClaim(db, "lane-slot-04")).toBeNull();
  });
});
