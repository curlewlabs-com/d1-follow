// The registry's SQLite behavior, including what its atomic writes leave in the
// ledger and the release queue.
import { beforeEach, describe, expect, test } from "bun:test";
import type { Colo } from "./colo";
import { readSlotNamed } from "./lane-target-store";
import {
  creatorStoreFixture,
  AT_MS,
  LANE_CLASS,
  ledgerRow,
  slot,
  STATELESS_CLASS,
} from "./sqlite-test-handle";
import type { SqlDatabase } from "./sql-database";
import { readReleasePending } from "./release-store";
import {
  moveSlot,
  readSlots,
  registerSlot,
  stampVerified,
  unregisterSlot,
} from "./registry-store";

const ORD = "ORD" as Colo;
const MIA = "MIA" as Colo;
const IAD = "IAD" as Colo;

let db: SqlDatabase;
let ledger: () => Record<string, unknown>[];

beforeEach(async () => {
  ({ db, ledger } = await creatorStoreFixture());
});

describe("the registry", () => {
  test("a registered slot reads back with its record", async () => {
    await registerSlot(db, slot(STATELESS_CLASS, ORD, "slot-01"), {
      opId: "a",
      kind: "created",
    });
    expect(await readSlots(db)).toEqual([
      slot(STATELESS_CLASS, ORD, "slot-01"),
    ]);
    expect(ledger()).toEqual([
      ledgerRow({
        op_id: "a",
        kind: 2,
        class_code: STATELESS_CLASS,
        name: "slot-01",
        object_id: "id-slot-01",
        colo: "ORD",
      }),
    ]);
  });

  // At most one slot per class and colo. A second registration fails as a
  // whole, so no ledger row claims a slot the registry does not hold.
  test("a second slot for a class and colo is refused with no record", async () => {
    await registerSlot(db, slot(STATELESS_CLASS, ORD, "slot-01"), {
      opId: "a",
      kind: "created",
    });
    await expect(
      registerSlot(db, slot(STATELESS_CLASS, ORD, "slot-02"), {
        opId: "b",
        kind: "created",
      }),
    ).rejects.toThrow();
    expect(ledger().map((row) => row["op_id"])).toEqual(["a"]);
  });

  // Hourly stamps refresh the time; only the first is a change worth a row.
  test("only the first verification stamp is recorded", async () => {
    await registerSlot(db, slot(STATELESS_CLASS, ORD, "slot-01"), {
      opId: "a",
      kind: "seeded",
    });
    expect(
      await stampVerified(db, {
        name: "slot-01",
        colo: ORD,
        opId: "b",
        atMs: AT_MS + 1,
      }),
    ).toBe(AT_MS + 1);
    await stampVerified(db, {
      name: "slot-01",
      colo: ORD,
      opId: "c",
      atMs: AT_MS + 2,
    });
    expect((await readSlots(db))[0]?.verifiedAtMs).toBe(AT_MS + 2);
    const seeded = {
      class_code: STATELESS_CLASS,
      name: "slot-01",
      object_id: "id-slot-01",
      colo: "ORD",
    };
    expect(ledger()).toEqual([
      ledgerRow({ op_id: "a", kind: 9, ...seeded }),
      ledgerRow({ op_id: "b", at_ms: AT_MS + 1, kind: 4, ...seeded }),
    ]);
  });

  // A pass stamps without holding its lease, so a stamp from a pass that lost
  // it can land after a newer one. The slot keeps its latest answer: moved
  // back, it could age out of the verified window early and leave the
  // registry while still answering.
  test("a stamp older than the slot's latest answer leaves it alone", async () => {
    await registerSlot(db, slot(STATELESS_CLASS, ORD, "slot-01"), {
      opId: "a",
      kind: "seeded",
    });
    await stampVerified(db, {
      name: "slot-01",
      colo: ORD,
      opId: "b",
      atMs: AT_MS + 5,
    });
    expect(
      await stampVerified(db, {
        name: "slot-01",
        colo: ORD,
        opId: "c",
        atMs: AT_MS + 2,
      }),
    ).toBe(AT_MS + 5);
    expect((await readSlots(db))[0]?.verifiedAtMs).toBe(AT_MS + 5);
  });

  // A pass that lost its lease can stamp from an answer it got before another
  // pass moved the slot's row to a new colo. That answer says nothing about the
  // new colo, so the stamp must match nothing there, record nothing, and say so.
  test("a stamp from the colo a slot moved out of matches nothing", async () => {
    const read = slot(LANE_CLASS, MIA, "lane-slot-03");
    await registerSlot(db, read, { opId: "a", kind: "created" });
    expect(
      await moveSlot(db, read, { colo: ORD, atMs: AT_MS + 5, opId: "m" }),
    ).toBe(AT_MS + 5);
    expect(
      await stampVerified(db, {
        name: "lane-slot-03",
        colo: MIA,
        opId: "stale",
        atMs: AT_MS + 6,
      }),
    ).toBeNull();
    expect(await readSlotNamed(db, "lane-slot-03")).toMatchObject({
      colo: ORD,
      verifiedAtMs: AT_MS + 5,
    });
    expect(ledger().map((row) => row["op_id"])).not.toContain("stale");
    expect(
      await stampVerified(db, {
        name: "lane-slot-03",
        colo: ORD,
        opId: "fresh",
        atMs: AT_MS + 7,
      }),
    ).toBe(AT_MS + 7);
  });

  // A pass stamps without its lease, so a slot can be verified again after
  // the pass holding the lease read it and before it unregisters on that
  // older answer. The newer verification wins: no unregister, no record, and
  // nothing queued for release.
  test("an unregister leaves a slot verified since it was read alone", async () => {
    const read = slot(LANE_CLASS, MIA, "lane-slot-03");
    await registerSlot(db, read, { opId: "a", kind: "created" });
    await stampVerified(db, {
      name: "lane-slot-03",
      colo: MIA,
      opId: "b",
      atMs: AT_MS + 5,
    });

    expect(
      await unregisterSlot(db, read, {
        opId: "c",
        atMs: AT_MS + 6,
        detail: "gone",
      }),
    ).toBe(false);
    expect((await readSlots(db)).map((s) => s.name)).toEqual(["lane-slot-03"]);
    expect(ledger().map((row) => row["op_id"])).toEqual(["a", "b"]);
    expect(await readReleasePending(db)).toEqual([]);

    const [now] = await readSlots(db);
    expect(
      now === undefined
        ? null
        : await unregisterSlot(db, now, {
            opId: "d",
            atMs: AT_MS + 7,
            detail: "gone",
          }),
    ).toBe(true);
    expect(await readSlots(db)).toEqual([]);
  });

  // A move is a decision on the pass's reading, so it matches the
  // verification the pass read, as an unregister does; and a colo keeps a
  // single slot of a class, so a move into one that has it fails whole.
  test("a move goes ahead only on the verification read, into a free colo", async () => {
    const read = slot(LANE_CLASS, MIA, "lane-slot-03");
    await registerSlot(db, read, { opId: "a", kind: "created" });
    await registerSlot(db, slot(LANE_CLASS, ORD, "lane-slot-04"), {
      opId: "b",
      kind: "created",
    });
    await expect(
      moveSlot(db, read, { colo: ORD, atMs: AT_MS + 5, opId: "m1" }),
    ).rejects.toThrow();
    await stampVerified(db, {
      name: "lane-slot-03",
      colo: MIA,
      opId: "v",
      atMs: AT_MS + 6,
    });
    expect(
      await moveSlot(db, read, { colo: IAD, atMs: AT_MS + 7, opId: "m2" }),
    ).toBeNull();
    expect(ledger().map((row) => row["op_id"])).toEqual(["a", "b", "v"]);
    expect((await readSlotNamed(db, "lane-slot-03"))?.colo).toBe(MIA);
  });

  test("an unregistered slot leaves the registry with its reason", async () => {
    await registerSlot(db, slot(LANE_CLASS, MIA, "lane-slot-03"), {
      opId: "a",
      kind: "created",
    });
    await unregisterSlot(db, slot(LANE_CLASS, MIA, "lane-slot-03"), {
      opId: "b",
      atMs: AT_MS,
      detail: "answered from IAD",
    });
    expect(await readSlots(db)).toEqual([]);
    expect(ledger()[1]).toEqual(
      ledgerRow({
        op_id: "b",
        kind: 5,
        class_code: LANE_CLASS,
        name: "lane-slot-03",
        object_id: "id-lane-slot-03",
        colo: "MIA",
        detail: "answered from IAD",
      }),
    );
  });
});
