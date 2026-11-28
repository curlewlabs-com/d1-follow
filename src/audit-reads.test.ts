// The audit's reads of the creator's database, written as an app's test would
// be: it imports only the package's two entries, applies the testing entry's
// schema text, and seeds with the testing entry's writes. Each statement's
// plan is checked in audit-query-plans.test.ts.
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  ledgerStatement,
  readLedgerHistory,
  readRegistrySnapshot,
  type Colo,
  type LedgerKind,
  type Slot,
  type SqlDatabase,
} from "@curlewlabs-com/d1-follow";
import { sqliteHandle } from "./sqlite-test-handle";
import {
  beginRelease,
  CREATOR_SCHEMA_SQL,
  promoteSpare,
  recordReleased,
  registerSlot,
  registerSpare,
  stampSpareVerified,
  unregisterSpare,
} from "@curlewlabs-com/d1-follow/testing";

const ORD = "ORD" as Colo;
const MIA = "MIA" as Colo;
const AT_MS = Date.UTC(2026, 10, 27, 3, 0, 0);
const STATELESS_CLASS = 1;
const LANE_CLASS = 2;

function row(classCode: number, colo: Colo, name: string): Slot {
  return {
    classCode,
    colo,
    name,
    objectId: `id-${name}`,
    registeredAtMs: AT_MS,
    verifiedAtMs: null,
  };
}

let db: SqlDatabase;
let prepared: string[];

beforeEach(() => {
  const sqlite = new Database(":memory:");
  sqlite.run(CREATOR_SCHEMA_SQL);
  const handle = sqliteHandle(sqlite);
  prepared = [];
  db = {
    prepare: (query) => {
      prepared.push(query);
      return handle.prepare(query);
    },
    batch: (statements) => handle.batch(statements),
  };
});

async function verifiedSpare(spare: Slot, atMs: number): Promise<void> {
  await registerSpare(db, spare, {
    opId: `reg-${spare.name}`,
    kind: "created",
  });
  await stampSpareVerified(db, {
    name: spare.name,
    colo: spare.colo,
    opId: `ver-${spare.name}`,
    atMs,
  });
}

describe("the registry snapshot", () => {
  test("holds one class's slots, spares and pending releases", async () => {
    const base = { ...row(STATELESS_CLASS, ORD, "base"), verifiedAtMs: AT_MS };
    await registerSlot(db, base, { opId: "seed-base", kind: "seeded" });
    await registerSlot(db, row(LANE_CLASS, ORD, "other-class"), {
      opId: "seed-other",
      kind: "seeded",
    });
    const kept = row(STATELESS_CLASS, ORD, "spare-kept");
    await verifiedSpare(kept, AT_MS + 1);
    const gone = row(STATELESS_CLASS, ORD, "spare-gone");
    await registerSpare(db, gone, { opId: "reg-gone", kind: "created" });
    expect(
      await unregisterSpare(db, gone, {
        opId: "unreg-gone",
        atMs: AT_MS + 2,
        detail: "test",
      }),
    ).toBe(true);

    prepared = [];
    expect(await readRegistrySnapshot(db, STATELESS_CLASS)).toEqual({
      slots: [base],
      spares: [{ ...kept, verifiedAtMs: AT_MS + 1 }],
      pendingReleases: [
        {
          name: "spare-gone",
          classCode: STATELESS_CLASS,
          objectId: "id-spare-gone",
          unregisteredAtMs: AT_MS + 2,
        },
      ],
    });
    // The risk this guards: a snapshot read table by table lets a promotion
    // or an unregister that commits between the reads hide an object from
    // every table, and the audit would then call a kept object a stray.
    expect(prepared).toHaveLength(1);
  });

  test("shows a promoted spare as a slot, once", async () => {
    const spare = row(STATELESS_CLASS, MIA, "spare-promoted");
    await verifiedSpare(spare, AT_MS + 1);
    expect(
      await promoteSpare(db, spare.name, { opId: "promote", atMs: AT_MS + 2 }),
    ).toBe(true);
    expect(await readRegistrySnapshot(db, STATELESS_CLASS)).toEqual({
      slots: [{ ...spare, verifiedAtMs: AT_MS + 1 }],
      spares: [],
      pendingReleases: [],
    });
  });

  test.each([
    ["slot", registerSlot],
    ["spare", registerSpare],
  ] as const)(
    "rejects a %s with a pre-epoch verification stamp",
    async (_, register) => {
      const verified = {
        ...row(STATELESS_CLASS, ORD, "pre-epoch"),
        verifiedAtMs: -1,
      };
      await register(db, verified, { opId: "seed-pre-epoch", kind: "seeded" });
      await expect(readRegistrySnapshot(db, STATELESS_CLASS)).rejects.toThrow(
        "verified_at_ms is before the Unix epoch",
      );
    },
  );
});

describe("an object's ledger history", () => {
  async function releasedSpare(): Promise<Slot> {
    const spare = row(STATELESS_CLASS, ORD, "spare-released");
    await verifiedSpare(spare, AT_MS + 1);
    await unregisterSpare(
      db,
      { name: spare.name, verifiedAtMs: AT_MS + 1 },
      { opId: "unreg", atMs: AT_MS + 3, detail: "test" },
    );
    const pending = {
      name: spare.name,
      classCode: STATELESS_CLASS,
      objectId: spare.objectId,
      unregisteredAtMs: AT_MS + 3,
    };
    // A clock correction can put the release timestamp before the unregister
    // timestamp. The audit still needs to see the unregister first.
    await beginRelease(db, { ...pending, opId: "release", atMs: AT_MS + 2 });
    await recordReleased(db, { ...pending, opId: "release", atMs: AT_MS + 4 });
    return spare;
  }

  test("reads every row about the object in ledger insertion order", async () => {
    const spare = await releasedSpare();
    // Many objects share the ledger; the requested object's seek must not
    // return an unrelated registration.
    await registerSlot(db, row(STATELESS_CLASS, MIA, "other"), {
      opId: "seed-other-object",
      kind: "seeded",
    });
    const entry = (kind: LedgerKind, atMs: number, colo: Colo | null) => ({
      kind,
      atMs,
      classCode: STATELESS_CLASS,
      name: spare.name,
      colo,
    });
    expect(await readLedgerHistory(db, spare.objectId, 50)).toEqual([
      entry("created", AT_MS, ORD),
      entry("verified", AT_MS + 1, ORD),
      entry("unregistered", AT_MS + 3, ORD),
      entry("release_intent", AT_MS + 2, null),
      entry("released", AT_MS + 4, null),
    ]);
  });

  // Using time order here would push the unregister out of the bounded read
  // and hide the point from which the audit judges the release hold.
  test("stops at its limit", async () => {
    const spare = await releasedSpare();
    expect(
      (await readLedgerHistory(db, spare.objectId, 3)).map((e) => e.kind),
    ).toEqual(["created", "verified", "unregistered"]);
    expect(await readLedgerHistory(db, spare.objectId, 0)).toEqual([]);
  });

  test("rejects a negative limit instead of reading the whole history", async () => {
    const spare = await releasedSpare();
    await expect(readLedgerHistory(db, spare.objectId, -1)).rejects.toThrow(
      RangeError,
    );
  });

  test("is empty for an object the ledger never names", async () => {
    expect(await readLedgerHistory(db, "id-unknown", 50)).toEqual([]);
  });

  test("rejects a ledger timestamp before the Unix epoch", async () => {
    const slot = row(STATELESS_CLASS, ORD, "pre-epoch");
    await registerSlot(
      db,
      { ...slot, registeredAtMs: -1 },
      {
        opId: "seed-pre-epoch",
        kind: "seeded",
      },
    );
    await expect(readLedgerHistory(db, slot.objectId, 2)).rejects.toThrow(
      "at_ms is before the Unix epoch",
    );
  });

  test("counts lane and mode changes with different identities toward the limit", async () => {
    const objectId = "id-holder";
    await db.batch([
      ledgerStatement(db, {
        opId: "lane-change",
        atMs: AT_MS,
        kind: "lane_changed",
        laneCode: 1,
        laneSeq: 1,
        changedBy: "seeded",
        name: "holder",
        objectId,
      }),
      ledgerStatement(db, {
        opId: "mode-change",
        atMs: AT_MS + 1,
        kind: "mode_changed",
        classCode: LANE_CLASS,
        mode: "act",
        objectId,
      }),
      ledgerStatement(db, {
        opId: "registered-holder",
        atMs: AT_MS + 2,
        kind: "seeded",
        classCode: LANE_CLASS,
        name: "holder",
        objectId,
      }),
    ]);
    expect(await readLedgerHistory(db, objectId, 2)).toEqual([
      {
        kind: "lane_changed",
        atMs: AT_MS,
        classCode: null,
        name: "holder",
        colo: null,
      },
      {
        kind: "mode_changed",
        atMs: AT_MS + 1,
        classCode: LANE_CLASS,
        name: null,
        colo: null,
      },
    ]);
  });
});
