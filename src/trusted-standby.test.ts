import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Colo } from "./colo";
import { moveSlot, unregisterSlot } from "./registry-store";
import { readReleasePending } from "./release-store";
import { unregisterSpare, promoteSpare } from "./spare-store";
import { sqliteHandle } from "./sqlite-test-handle";
import { readTrustedStandby, type StandbyLookup } from "./trusted-standby";

const now = Date.UTC(2026, 0, 2, 1);
const lookup: StandbyLookup = {
  classCode: 1,
  primaryColo: "ORD" as Colo,
  configuredServingName: "configured",
  calledName: "configured",
  nowMs: now,
  verifiedMaxAgeMs: 3000,
  releaseAfterMs: 5000,
};
let sqlite: Database;

beforeEach(async () => {
  sqlite = new Database(":memory:");
  sqlite.run(
    await Bun.file(new URL("../schema/creator.sql", import.meta.url)).text(),
  );
});
afterEach(() => sqlite.close());

function add(
  table: "follow_slot" | "follow_spare",
  name: string,
  verified: number | null,
  classCode = 1,
  colo = "ORD",
) {
  sqlite
    .query(
      `INSERT INTO ${table} (class_code,colo,name,object_id,registered_at_ms,verified_at_ms)
     VALUES (?,?,?,?,?,?)`,
    )
    .run(classCode, colo, name, name + "-id", now - 10000, verified);
}

const read = (override: Partial<StandbyLookup> = {}) =>
  readTrustedStandby(sqliteHandle(sqlite), { ...lookup, ...override });

test("a configured name outlives its registration but cannot grant a hint that authority", async () => {
  add("follow_spare", "spare", now - 100);
  expect(await read()).toEqual({ name: "spare", expiresAtMs: now + 2900 });
  expect(await read({ calledName: "old-hint" })).toBeNull();
  // A valid base in another class cannot authorize this class's spare.
  add("follow_slot", "other-class-hint", now, 2, "MIA");
  expect(await read({ calledName: "other-class-hint" })).toBeNull();
  // A still-registered base can be apart after the primary moves.
  add("follow_slot", "old-hint", now - 1800, 1, "MIA");
  expect(await read({ calledName: "old-hint" })).toEqual({
    name: "spare",
    expiresAtMs: now + 1200,
  });
  expect(await read({ releaseAfterMs: 200 })).toEqual({
    name: "spare",
    expiresAtMs: now + 100,
  });
  expect(await read({ releaseAfterMs: 0 })).toBeNull();
});

test.each([null, now - 3000, now + 1])(
  "ignores a spare or hinted base with an ineligible stamp (%s)",
  async (stamp) => {
    add("follow_spare", "a", stamp);
    expect(await read()).toBeNull();
    add("follow_spare", "z", now);
    add("follow_slot", "hint", stamp);
    expect(await read({ calledName: "hint" })).toBeNull();
    expect((await read())?.name).toBe("z");
  },
);

test("the standby window rejects stamps before the Unix epoch", async () => {
  add("follow_spare", "before-epoch", -1);
  expect(await read({ nowMs: 1 })).toBeNull();
  add("follow_spare", "epoch", 0);
  add("follow_slot", "hint", -1, 1, "MIA");
  expect(await read({ nowMs: 1, calledName: "hint" })).toBeNull();
  expect(await read({ nowMs: 1 })).toEqual({
    name: "epoch",
    expiresAtMs: 3000,
  });
});

test("only a distinct spare of the requested class at the current primary can serve", async () => {
  add("follow_spare", "configured", now);
  add("follow_spare", "other-class", now, 2);
  add("follow_spare", "other-colo", now, 1, "MIA");
  // Promotion may leave a verified base and no replacement spare.
  add("follow_slot", "promoted", now);
  expect(await read()).toBeNull();
});

test("invalid timing cannot issue a name past its safe expiry", async () => {
  add("follow_spare", "spare", now);
  expect(await read({ verifiedMaxAgeMs: Number.MAX_SAFE_INTEGER })).toEqual({
    name: "spare",
    expiresAtMs: now + lookup.releaseAfterMs,
  });
  await expect(read({ verifiedMaxAgeMs: Infinity })).rejects.toThrow(
    RangeError,
  );
  await expect(
    read({
      nowMs: Number.MAX_SAFE_INTEGER,
      verifiedMaxAgeMs: Number.MAX_SAFE_INTEGER,
      releaseAfterMs: Number.MAX_SAFE_INTEGER,
    }),
  ).rejects.toThrow(RangeError);
});

test.each(["spare", "promoted"] as const)(
  "pending release of a %s outlasts every issued answer",
  async (kind) => {
    const db = sqliteHandle(sqlite);
    const verifiedAtMs = now - 100;
    const name = "spare";
    add("follow_spare", name, verifiedAtMs);
    add("follow_slot", "hint", now, 1, "MIA");
    const releaseAfterMs = 200;
    for (const calledName of ["configured", "hint"]) {
      expect(await read({ calledName, releaseAfterMs })).toEqual({
        name,
        expiresAtMs: verifiedAtMs + releaseAfterMs,
      });
      expect(
        await read({
          calledName,
          releaseAfterMs,
          nowMs: verifiedAtMs + releaseAfterMs,
        }),
      ).toBeNull();
    }
    // The creator can finish unregistering after the lookup using a timestamp
    // it took earlier. A clock correction can even put that before
    // verification.
    if (kind === "promoted") {
      await promoteSpare(db, name, { opId: "promote", atMs: now });
      expect(
        await moveSlot(
          db,
          { name, colo: lookup.primaryColo, verifiedAtMs },
          { opId: "move", colo: "IAD" as Colo, atMs: verifiedAtMs - 1 },
        ),
      ).toBe(verifiedAtMs);
    }
    const unregister = kind === "spare" ? unregisterSpare : unregisterSlot;
    expect(
      await unregister(
        db,
        { name, verifiedAtMs },
        { opId: "remove", atMs: verifiedAtMs - 1, detail: "moved" },
      ),
    ).toBe(true);
    const [pending] = await readReleasePending(db);
    expect(pending?.unregisteredAtMs).toBe(verifiedAtMs);
  },
);
