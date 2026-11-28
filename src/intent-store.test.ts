// Creations and how their outcomes close the recorded intent in SQLite.
import { beforeEach, describe, expect, test } from "bun:test";
import type { Colo } from "./colo";
import {
  creatorStoreFixture,
  AT_MS,
  idOf,
  LANE_CLASS,
  ledgerRow,
  slot,
  STATELESS_CLASS,
} from "./sqlite-test-handle";
import type { SqlDatabase } from "./sql-database";
import {
  beginCreation,
  readOpenIntents,
  recordSpentName,
} from "./intent-store";
import { registerSlot } from "./registry-store";

const ORD = "ORD" as Colo;
const MIA = "MIA" as Colo;

let db: SqlDatabase;
let ledger: () => Record<string, unknown>[];

beforeEach(async () => {
  ({ db, ledger } = await creatorStoreFixture());
});

describe("beginCreation", () => {
  const nameOf = (number: number) => `slot-${String(number).padStart(2, "0")}`;

  // A name addressed once may still resolve where it was first placed, so a
  // reused number would hand a new slot an object that already exists. Each
  // class names its objects with its own prefix, as an adopter must.
  test("takes each class's numbers in turn and never reuses one", async () => {
    const take = (
      classCode: number,
      opId: string,
      named: (number: number) => string,
    ) =>
      beginCreation(db, {
        classCode,
        opId,
        atMs: AT_MS,
        nameOf: named,
        objectIdOf: idOf,
      });
    expect(await take(STATELESS_CLASS, "a", nameOf)).toEqual({
      number: 1,
      name: "slot-01",
    });
    expect(await take(STATELESS_CLASS, "b", nameOf)).toEqual({
      number: 2,
      name: "slot-02",
    });
    expect(await take(LANE_CLASS, "c", (n) => `lane-slot-${n}`)).toEqual({
      number: 1,
      name: "lane-slot-1",
    });
  });

  // Intent before act: the exact name is on record before anything addresses
  // it, so an answer lost on the way back can be resolved by observing that
  // name.
  // The intent carries the name's object id, which is what the census finds
  // the ledger's account of an object by: without it, an object an interrupted
  // creation left holding data reads as one nothing accounts for.
  test("records the creation's intent under the exact name it hands back, with its id", async () => {
    const { name } = await beginCreation(db, {
      classCode: STATELESS_CLASS,
      opId: "a",
      atMs: AT_MS,
      nameOf,
      objectIdOf: idOf,
    });
    expect(ledger()).toEqual([
      ledgerRow({
        op_id: "a",
        kind: 1,
        class_code: STATELESS_CLASS,
        name,
        object_id: idOf(name),
      }),
    ]);
  });
});

describe("open intents", () => {
  const nameOf = (number: number) => `slot-${number}`;
  const begin = (opId: string, atMs = AT_MS) =>
    beginCreation(db, {
      classCode: STATELESS_CLASS,
      opId,
      atMs,
      nameOf,
      objectIdOf: idOf,
    });

  // A pass that loses a creation's answer must still find it, without reading
  // the ledger, so the intent can be resolved by observing its name.
  test("an intent stays open until its outcome is recorded", async () => {
    await begin("a");
    await begin("b");
    await recordSpentName(db, {
      opId: "a",
      atMs: AT_MS,
      classCode: STATELESS_CLASS,
      name: "slot-1",
      objectId: "id-1",
      colo: ORD,
    });
    expect(
      (await readOpenIntents(db, AT_MS + 1)).map((intent) => intent.opId),
    ).toEqual(["b"]);
    await registerSlot(
      db,
      { ...slot(STATELESS_CLASS, MIA, "slot-2"), objectId: "id-2" },
      { opId: "b", kind: "created" },
    );
    expect(await readOpenIntents(db, AT_MS + 1)).toEqual([]);
  });

  // Seeding registers an object that was already serving; it is no creation's
  // outcome, so it must not close an intent, even under an op id a creation
  // used.
  test("a seeded registration leaves an open intent open", async () => {
    await begin("a");
    await registerSlot(db, slot(STATELESS_CLASS, MIA, "serving-1"), {
      opId: "a",
      kind: "seeded",
    });
    expect((await readOpenIntents(db, AT_MS + 1)).map((i) => i.opId)).toEqual([
      "a",
    ]);
  });

  // A pass resolves only intents from before it began, never its own.
  test("lists only earlier intents, oldest first even when they commit out of order", async () => {
    await begin("later", AT_MS + 5);
    await begin("oldest", AT_MS);
    await begin("this-pass", AT_MS + 10);
    expect(await readOpenIntents(db, AT_MS + 10)).toEqual([
      {
        opId: "oldest",
        classCode: STATELESS_CLASS,
        name: "slot-2",
        atMs: AT_MS,
      },
      {
        opId: "later",
        classCode: STATELESS_CLASS,
        name: "slot-1",
        atMs: AT_MS + 5,
      },
    ]);
  });

  // An outcome that cannot be written leaves the intent open, to be resolved
  // later, rather than closed with no record of what happened.
  test("an outcome that fails to write leaves its intent open", async () => {
    await begin("a");
    await expect(
      recordSpentName(db, {
        opId: "a",
        atMs: AT_MS,
        classCode: STATELESS_CLASS,
        name: "slot-1",
        objectId: "",
        colo: ORD,
      }),
    ).rejects.toThrow(/CHECK constraint failed/);
    expect((await readOpenIntents(db, AT_MS + 1)).map((i) => i.opId)).toEqual([
      "a",
    ]);
  });

  test("a spent name is recorded with where it landed", async () => {
    await recordSpentName(db, {
      opId: "a",
      atMs: AT_MS,
      classCode: STATELESS_CLASS,
      name: "slot-04",
      objectId: "id-4",
      colo: ORD,
    });
    expect(ledger()).toEqual([
      ledgerRow({
        op_id: "a",
        kind: 3,
        class_code: STATELESS_CLASS,
        name: "slot-04",
        object_id: "id-4",
        colo: "ORD",
      }),
    ]);
  });
});
