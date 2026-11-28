// The ledger's identity constraints, lane copies, and indexed census lookup.
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import type { Colo } from "./colo";
import {
  creatorStoreFixture,
  AT_MS,
  idOf,
  ledgerRow,
  slot,
  STATELESS_CLASS,
} from "./sqlite-test-handle";
import type { SqlDatabase } from "./sql-database";
import { takeCensus } from "./census";
import { beginCreation } from "./intent-store";
import {
  LEDGER_SQL,
  lastCopiedLaneSeq,
  ledgerStatement,
  readLedgerKinds,
  recordLaneChange,
} from "./ledger-store";
import { registerSlot, unregisterSlot } from "./registry-store";
import { beginRelease } from "./release-store";

const ORD = "ORD" as Colo;

let db: SqlDatabase;
let ledger: () => Record<string, unknown>[];
let sqlite: Database;

beforeEach(async () => {
  ({ db, ledger, sqlite } = await creatorStoreFixture());
});

describe("lane changes", () => {
  const seeded = {
    laneCode: 1,
    seq: 1,
    fromHolder: null,
    toHolder: "lane-ord",
    changedAtMs: AT_MS,
    changedBy: "seeded",
  } as const;

  // A lane's copied history can grow for the life of the environment. The
  // watermark needs only its newest entry, even when a broader index walk
  // would return the same MAX and have the same EXPLAIN QUERY PLAN row.
  test("the lane copy watermark stops after the first index entry", () => {
    const program = sqlite
      .query<{ addr: number; opcode: string; p2: number }, [number]>(
        `EXPLAIN ${LEDGER_SQL.lastCopiedLaneSeq}`,
      )
      .all(seeded.laneCode);
    const aggregate = program.findIndex(({ opcode }) => opcode === "AggStep");
    expect(aggregate).toBeGreaterThanOrEqual(0);
    const next = program[aggregate + 1];
    const afterStep =
      next?.opcode === "Goto"
        ? program.find(({ addr }) => addr === next.p2)
        : next;
    expect(afterStep?.opcode).toBe("AggFinal");
  });

  test("a copied lane change reads back under its lane and sequence", async () => {
    expect(await lastCopiedLaneSeq(db, 1)).toBeNull();
    await recordLaneChange(db, { opId: "a", ...seeded });
    await recordLaneChange(db, {
      opId: "a",
      laneCode: 1,
      seq: 2,
      fromHolder: "lane-ord",
      toHolder: "lane-mia",
      changedAtMs: AT_MS + 1,
      changedBy: "handed_off",
    });
    expect(await lastCopiedLaneSeq(db, 1)).toBe(2);
    expect(await lastCopiedLaneSeq(db, 2)).toBeNull();
    expect(ledger()).toEqual([
      ledgerRow({
        op_id: "a",
        kind: 8,
        name: "lane-ord",
        lane_code: 1,
        lane_seq: 1,
        changed_by: 1,
      }),
      ledgerRow({
        op_id: "a",
        at_ms: AT_MS + 1,
        kind: 8,
        name: "lane-mia",
        lane_code: 1,
        lane_seq: 2,
        from_name: "lane-ord",
        changed_by: 2,
      }),
    ]);
  });

  // A copied sequence in another lane cannot advance this lane's checkpoint
  // and make it skip its own unrecorded changes.
  test("each lane reads its own watermark when another lane is ahead", async () => {
    await recordLaneChange(db, { opId: "first", ...seeded });
    await recordLaneChange(db, {
      opId: "other",
      laneCode: 2,
      seq: 8,
      fromHolder: "lane-mia",
      toHolder: "lane-ord",
      changedAtMs: AT_MS + 1,
      changedBy: "operator",
    });
    expect(await lastCopiedLaneSeq(db, seeded.laneCode)).toBe(seeded.seq);
    expect(await lastCopiedLaneSeq(db, 2)).toBe(8);
  });

  // A pass whose answer was lost copies again; the ledger must still hold one
  // row per change, or the account of moves would double-count them.
  test("copying a change twice records it once", async () => {
    await recordLaneChange(db, { opId: "a", ...seeded });
    await recordLaneChange(db, { opId: "b", ...seeded });
    expect(ledger().map((row) => row["op_id"])).toEqual(["a"]);
  });

  // The per-kind CHECK is what keeps a kind's identity out of free text: a row
  // without it is refused rather than written.
  test("a ledger row without its kind's identity is refused", async () => {
    await expect(
      ledgerStatement(db, {
        opId: "a",
        atMs: AT_MS,
        kind: "lane_changed",
        name: "lane-ord",
        detail: "lane=1 seq=1",
      }).run(),
    ).rejects.toThrow();
    expect(ledger()).toEqual([]);
  });
});

describe("ledger identity", () => {
  // A ledger row's identity comes from the registry or the lane change log, and
  // a value either source would refuse is a writer's bug, not a record.
  const created = {
    opId: "a",
    atMs: AT_MS,
    kind: "created",
    classCode: STATELESS_CLASS,
    name: "slot-01",
    objectId: "id-slot-01",
    colo: ORD,
  } as const;
  const laneChanged = {
    opId: "a",
    atMs: AT_MS,
    kind: "lane_changed",
    name: "lane-mia",
    laneCode: 1,
    laneSeq: 2,
    fromName: "lane-ord",
    changedBy: "handed_off",
  } as const;
  test.each([
    ["a class code below one", { ...created, classCode: 0 }],
    ["an empty name", { ...created, name: "" }],
    ["an empty object id", { ...created, objectId: "" }],
    ["a lowercase colo", { ...created, colo: "ord" as Colo }],
    ["a colo of the wrong length", { ...created, colo: "ORDX" as Colo }],
    ["a colo that is not letters", { ...created, colo: "123" as Colo }],
    ["a lane code below one", { ...laneChanged, laneCode: 0 }],
    ["a lane sequence below one", { ...laneChanged, laneSeq: 0 }],
    ["an empty previous holder", { ...laneChanged, fromName: "" }],
  ] as const)("refuses %s", async (_, entry) => {
    await expect(ledgerStatement(db, entry).run()).rejects.toThrow(
      /CHECK constraint failed/,
    );
    expect(ledger()).toEqual([]);
  });

  test("accepts the same rows with valid identity", async () => {
    await ledgerStatement(db, created).run();
    await ledgerStatement(db, laneChanged).run();
    expect(ledger()).toHaveLength(2);
  });
});

describe("the ledger by object", () => {
  // The census asks what the ledger last said of each object holding data; a
  // later release must win over the creation before it, or a released object
  // that still holds data would read as alive.
  test("answers the latest kind for each object it names, and nothing for the rest", async () => {
    const out = slot(STATELESS_CLASS, ORD, "slot-01");
    await registerSlot(db, out, { opId: "a", kind: "created" });
    await unregisterSlot(db, out, { opId: "b", atMs: AT_MS, detail: "moved" });
    const kinds = await readLedgerKinds(db, ["id-slot-01", "id-unknown"]);
    expect(kinds).toEqual(new Map([["id-slot-01", "unregistered"]]));
  });
  // A creation interrupted after its object took data leaves only the intent.
  // The census must find that intent through the object's id and report the
  // object as unresolved; reported as unnamed, it would send an operator after
  // a foreign object when it is the creator's own unfinished creation.
  test("an interrupted creation's object reaches the census as unresolved", async () => {
    const { name } = await beginCreation(db, {
      classCode: STATELESS_CLASS,
      opId: "a",
      atMs: AT_MS,
      nameOf: (n) => `slot-${n}`,
      objectIdOf: idOf,
    });
    const report = takeCensus({
      objects: [{ classLabel: "Handler", id: idOf(name), hasStoredData: true }],
      slots: [],
      spares: [],
      pending: [],
      ledgerKinds: await readLedgerKinds(db, [idOf(name)]),
      names: new Map(),
      recognized: () => false,
    });
    expect(report.unresolved).toEqual([
      { classLabel: "Handler", id: idOf(name), name: null },
    ]);
    expect(report.unnamed).toEqual([]);
  });

  // A release that keeps failing appends an intent on every retry, for the
  // life of the environment. The read must cost one indexed seek per object it
  // asks about, not a walk of each object's history: the plan has to search
  // the object index from a per-object subquery, with no grouping or sort (a
  // grouped max(id) returns one row too, but reads every row behind it).
  test("seeks each object's latest row instead of reading its history", async () => {
    const out = slot(STATELESS_CLASS, ORD, "slot-01");
    await registerSlot(db, out, { opId: "a", kind: "created" });
    await unregisterSlot(db, out, { opId: "b", atMs: AT_MS, detail: "moved" });
    for (let retry = 0; retry < 20; retry++) {
      await beginRelease(db, {
        name: "slot-01",
        classCode: STATELESS_CLASS,
        objectId: "id-slot-01",
        unregisteredAtMs: AT_MS,
        opId: `r${retry}`,
        atMs: AT_MS + 1 + retry,
      });
    }
    const rows = sqlite
      .query(LEDGER_SQL.readLedgerByObjects)
      .all(JSON.stringify(["id-slot-01"]));
    expect(rows).toEqual([{ object_id: "id-slot-01", kind: 6 }]);
    const plan = (
      sqlite
        .query(`EXPLAIN QUERY PLAN ${LEDGER_SQL.readLedgerByObjects}`)
        .all() as { detail: string }[]
    ).map((step) => step.detail);
    expect(plan).toContain("CORRELATED SCALAR SUBQUERY 1");
    expect(plan).toContain(
      "SEARCH follow_ledger USING INDEX follow_ledger_by_object (object_id=?)",
    );
    expect(plan.filter((d) => /TEMP B-TREE|GROUP BY/.test(d))).toEqual([]);
  });
});
