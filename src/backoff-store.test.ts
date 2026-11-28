// A class's stored wait for attempts beside the primary.
import { beforeEach, describe, expect, test } from "bun:test";
import {
  creatorStoreFixture,
  AT_MS,
  STATELESS_CLASS,
} from "./sqlite-test-handle";
import type { SqlDatabase } from "./sql-database";
import { clearBackoff, readBackoff, setBackoff } from "./backoff-store";

let db: SqlDatabase;

beforeEach(async () => {
  ({ db } = await creatorStoreFixture());
});

describe("backoff", () => {
  // A class with no row attempts every pass; a set wait reads back, a later
  // one replaces it, and clearing it returns the class to every pass.
  test("a class's wait reads back, is replaced, and clears", async () => {
    expect(await readBackoff(db)).toEqual(new Map());
    await setBackoff(db, STATELESS_CLASS, {
      waitMs: 3_600_000,
      nextAttemptAtMs: AT_MS + 3_600_000,
    });
    await setBackoff(db, STATELESS_CLASS, {
      waitMs: 7_200_000,
      nextAttemptAtMs: AT_MS + 7_200_000,
    });
    expect(await readBackoff(db)).toEqual(
      new Map([
        [
          STATELESS_CLASS,
          { waitMs: 7_200_000, nextAttemptAtMs: AT_MS + 7_200_000 },
        ],
      ]),
    );
    await clearBackoff(db, STATELESS_CLASS);
    expect(await readBackoff(db)).toEqual(new Map());
  });

  test("clears only the requested class's wait", async () => {
    const otherClass = STATELESS_CLASS + 1;
    const backoff = { waitMs: 3_600_000, nextAttemptAtMs: AT_MS + 3_600_000 };
    await setBackoff(db, STATELESS_CLASS, backoff);
    await setBackoff(db, otherClass, backoff);

    await clearBackoff(db, STATELESS_CLASS);

    expect(await readBackoff(db)).toEqual(new Map([[otherClass, backoff]]));
  });
});
