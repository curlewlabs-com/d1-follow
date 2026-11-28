// The lease read can correctly report a stale holder while an unfenced delete
// in the same batch still commits. The replacement's wait must survive.
import { expect, test } from "bun:test";
import {
  deleteHintWait,
  readHintWaits,
  writeHintWait,
} from "./hint-wait-store";
import { claimPass } from "./pass-lease";
import { AT_MS, creatorStoreFixture } from "./sqlite-test-handle";

test("a stale pass cannot delete the replacement holder's wait", async () => {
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
  const wait = {
    regionHint: "enam",
    waitMs: 60_000,
    dueAtMs: AT_MS + 60_100,
  };
  expect(await writeHintWait(db, wait, "current")).toBe(true);

  expect(await deleteHintWait(db, wait.regionHint, "prior")).toBe(false);
  expect(await readHintWaits(db)).toEqual([wait]);
});
