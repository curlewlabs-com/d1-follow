// Handoff targets read across the base slots and spares in SQLite.
import { beforeEach, describe, expect, test } from "bun:test";
import type { Colo } from "./colo";
import {
  creatorStoreFixture,
  AT_MS,
  LANE_CLASS,
  slot,
  STATELESS_CLASS,
} from "./sqlite-test-handle";
import type { SqlDatabase } from "./sql-database";
import { readSlotNamed, readSlotsIn } from "./lane-target-store";
import { registerSlot, unregisterSlot } from "./registry-store";
import { registerSpare } from "./spare-store";

const ORD = "ORD" as Colo;
const MIA = "MIA" as Colo;

let db: SqlDatabase;

beforeEach(async () => {
  ({ db } = await creatorStoreFixture());
});

describe("lane targets", () => {
  // A lane hands off to its class's slot in the colo its run points at; a
  // slot of another class there, or of its class elsewhere, is no target.
  test("a slot is found by its class and colo, and by nothing else", async () => {
    await registerSlot(db, slot(LANE_CLASS, MIA, "lane-slot-03"), {
      opId: "a",
      kind: "created",
    });
    expect(await readSlotsIn(db, LANE_CLASS, MIA)).toEqual([
      slot(LANE_CLASS, MIA, "lane-slot-03"),
    ]);
    expect(await readSlotsIn(db, STATELESS_CLASS, MIA)).toEqual([]);
    expect(await readSlotsIn(db, LANE_CLASS, ORD)).toEqual([]);
  });

  // The base row can name the lane's own holder, an object that moved, until
  // the creator's next pass. A spare is then the only target, and one earlier
  // than the base slot must still come after it.
  test("a colo's spares follow its base slot, and a spare is found by name", async () => {
    const spare = {
      ...slot(LANE_CLASS, MIA, "lane-spare-01"),
      registeredAtMs: 0,
      verifiedAtMs: AT_MS,
    };
    await registerSlot(db, slot(LANE_CLASS, MIA, "lane-slot-03"), {
      opId: "a",
      kind: "created",
    });
    await registerSpare(db, spare, { opId: "b", kind: "created" });
    expect(
      (await readSlotsIn(db, LANE_CLASS, MIA)).map((found) => found.name),
    ).toEqual(["lane-slot-03", "lane-spare-01"]);
    expect(await readSlotNamed(db, "lane-spare-01")).toEqual(spare);
  });

  // An operator names the slot to hand a lane to, and the handoff goes ahead
  // only while that name is a registered slot: one that left the registry
  // must read as no slot, whatever it held before.
  test("a slot is found by its name until it leaves the registry", async () => {
    const lane = slot(LANE_CLASS, MIA, "lane-slot-03");
    await registerSlot(db, lane, { opId: "a", kind: "created" });
    expect(await readSlotNamed(db, "lane-slot-03")).toEqual(lane);
    expect(await readSlotNamed(db, "lane-slot-04")).toBeNull();

    await unregisterSlot(db, lane, {
      opId: "b",
      atMs: AT_MS + 1,
      detail: "moved",
    });
    expect(await readSlotNamed(db, "lane-slot-03")).toBeNull();
  });
});
