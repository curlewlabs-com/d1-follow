// A previous pass must leave the current holder's lease untouched when it
// attempts to renew or release its own.
import { expect, test } from "bun:test";
import { claimPass, releasePass, renewPass } from "./pass-lease";
import { AT_MS, creatorStoreFixture } from "./sqlite-test-handle";

test("an expired holder cannot change its replacement's lease", async () => {
  const { db } = await creatorStoreFixture();
  expect(
    await claimPass(db, { holder: "prior", nowMs: AT_MS, leaseMs: 100 }),
  ).toBe(true);
  expect(
    await claimPass(db, {
      holder: "current",
      nowMs: AT_MS + 100,
      leaseMs: 200,
    }),
  ).toBe(true);

  expect(await renewPass(db, { holder: "prior", untilMs: AT_MS + 500 })).toBe(
    false,
  );
  await releasePass(db, { holder: "prior", nowMs: AT_MS + 110 });

  expect(
    await claimPass(db, {
      holder: "contender",
      nowMs: AT_MS + 110,
      leaseMs: 100,
    }),
  ).toBe(false);
  expect(
    await claimPass(db, {
      holder: "contender",
      nowMs: AT_MS + 300,
      leaseMs: 100,
    }),
  ).toBe(true);
  expect(await renewPass(db, { holder: "current", untilMs: AT_MS + 500 })).toBe(
    false,
  );
});
