// Reapplying the creator schema must preserve its existing state.
import type { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import {
  creatorStoreFixture,
  AT_MS,
  idOf,
  STATELESS_CLASS,
} from "./sqlite-test-handle";
import type { SqlDatabase } from "./sql-database";
import { beginCreation } from "./intent-store";

let db: SqlDatabase;
let ledger: () => Record<string, unknown>[];
let sqlite: Database;

beforeEach(async () => {
  ({ db, ledger, sqlite } = await creatorStoreFixture());
});

// The creator's deploy applies the whole schema to a database that already
// holds it, every time. A statement that is not IF NOT EXISTS fails that
// deploy; one that rebuilt a table would lose the registry and the ledger.
test("the schema applies again over itself, keeping every row", async () => {
  const taken = await beginCreation(db, {
    classCode: STATELESS_CLASS,
    opId: "before",
    atMs: AT_MS,
    nameOf: (n) => `slot-${n}`,
    objectIdOf: idOf,
  });
  sqlite.run(
    await Bun.file(new URL("../schema/creator.sql", import.meta.url)).text(),
  );
  expect(ledger()).toHaveLength(1);
  expect(
    await beginCreation(db, {
      classCode: STATELESS_CLASS,
      opId: "after",
      atMs: AT_MS,
      nameOf: (n) => `slot-${n}`,
      objectIdOf: idOf,
    }),
  ).toEqual({ number: taken.number + 1, name: `slot-${taken.number + 1}` });
});
