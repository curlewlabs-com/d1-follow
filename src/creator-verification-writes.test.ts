// A successful write can preserve a stamp from a clock ahead of the pass.
// Coverage must follow that persisted value through moves and registrations.
import { readSlots, readSpares } from "@curlewlabs-com/d1-follow";
import { expect, test } from "bun:test";
import { stampVerified } from "./registry-store";
import {
  CreatorWorld,
  IAD,
  ORD,
  SCHEDULER,
  T0_MS,
  scriptedClass,
} from "./creator-test-harness";
import { stampSpareVerified } from "./spare-store";

test("a moved base with a retained future stamp leaves a gap in its new colo", async () => {
  const world = await CreatorWorld.open();
  const futureStamp = T0_MS + 1;
  await world.seed("scheduler-base", ORD, futureStamp);
  world.candidate(IAD, T0_MS);
  world.primary = { colo: IAD, region: "ENAM" };
  await world.act();
  const cls = scriptedClass([IAD]);
  cls.where.set("scheduler-base", IAD);

  const report = await world.pass(cls);
  const moved = { classCode: SCHEDULER, name: "scheduler-base", colo: IAD };
  expect(report.moved).toEqual([moved]);
  expect(await readSlots(world.handle())).toMatchObject([
    { ...moved, verifiedAtMs: futureStamp },
  ]);
  expect(report.gaps).toContainEqual({ classCode: SCHEDULER, colo: IAD });
});

test.each(["base", "spare"] as const)(
  "a new %s with a newer persisted stamp leaves a gap",
  async (role) => {
    const world = await CreatorWorld.open();
    const futureStamp = T0_MS + 1;
    const colo = role === "base" ? IAD : ORD;
    const stamp = role === "base" ? stampVerified : stampSpareVerified;
    world.primary = { colo: ORD, region: "ENAM" };
    await world.seed("scheduler-base", ORD, T0_MS);
    await world.act();
    const cls = { ...scriptedClass([colo]), spares: role === "spare" ? 1 : 0 };
    cls.where.set("scheduler-base", ORD);
    const db = world.handle();

    let placedName: string | undefined;
    let concurrentStamp: Promise<number | null> | undefined;
    world.afterBatch = () => {
      if (placedName === undefined) return;
      const name = placedName;
      placedName = undefined;
      // The register batch has committed. This SQLite handle applies the
      // other stamp before the creator can start its verification batch.
      concurrentStamp = stamp(db, {
        name,
        colo,
        atMs: futureStamp,
        opId: "concurrent-verification",
      });
    };
    const report = await world.pass({
      ...cls,
      place: async (name, target, deadlineMs) => {
        await cls.place(name, target, deadlineMs);
        placedName = name;
      },
    });

    expect(await concurrentStamp).toBe(futureStamp);
    const created = role === "base" ? report.created : report.sparesCreated;
    expect(created).toHaveLength(1);
    const read = role === "base" ? readSlots : readSpares;
    expect(
      (await read(db)).find((row) => row.name === created[0]?.name),
    ).toMatchObject({ classCode: SCHEDULER, colo, verifiedAtMs: futureStamp });
    const gaps = role === "base" ? report.gaps : report.spareGaps;
    expect(gaps).toContainEqual({ classCode: SCHEDULER, colo });
  },
);
