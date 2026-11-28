// The creator's unresolved creations (schema/creator.sql's follow_open_intent).
// The next pass can find a lost creation result without scanning the ledger.
import type { Colo } from "./colo";
import { ledgerStatement } from "./ledger-store";
import { SLOT_IDENTITY_SQL } from "./slot-identity";
import {
  CreatorStoreError,
  integerField,
  stringField,
  type SqlDatabase,
} from "./sql-database";

export const INTENT_SQL = {
  openIntent:
    "INSERT INTO follow_open_intent (op_id, class_code, name, at_ms) VALUES (?, ?, ?, ?)",
  closeIntent: "DELETE FROM follow_open_intent WHERE op_id = ?",
  readOpenIntents:
    "SELECT op_id, class_code, name, at_ms FROM follow_open_intent WHERE at_ms < ? ORDER BY at_ms",
} as const;

// Starts a creation, intent before act. It takes the class's next name
// number, then writes the creation's intent under the exact name `nameOf` makes
// of it - the name format is the app's - and only then hands the name back for
// the caller to address. A creation whose intent cannot be written does not
// run, and its number stays taken: a number is taken once whatever then happens
// to the name, so a name is never reused. `nameOf` must give names no other
// class's gives, since a name keys the registry and the open intents across
// classes. The intent records the name's object id too, from `objectIdOf`,
// because the census finds the ledger's account of an object by its id: an
// object an interrupted creation left holding data is then reported as that
// open intent, not as one nothing accounts for.
export async function beginCreation(
  db: SqlDatabase,
  creation: {
    readonly classCode: number;
    readonly opId: string;
    readonly atMs: number;
    readonly nameOf: (number: number) => string;
    readonly objectIdOf: (name: string) => string;
  },
): Promise<{ readonly number: number; readonly name: string }> {
  const { results } = await db
    .prepare(SLOT_IDENTITY_SQL.takeNameNumber)
    .bind(creation.classCode)
    .all();
  const [row] = results;
  if (row === undefined) {
    throw new CreatorStoreError(
      `no name number returned for class ${creation.classCode}`,
    );
  }
  const number = integerField(row, "last_number");
  const name = creation.nameOf(number);
  // The open-intent row goes with the intent, so a creation whose answer is
  // lost is found by a later pass without reading the ledger.
  await db.batch([
    ledgerStatement(db, {
      opId: creation.opId,
      atMs: creation.atMs,
      kind: "creation_intent",
      classCode: creation.classCode,
      name,
      objectId: creation.objectIdOf(name),
    }),
    db
      .prepare(INTENT_SQL.openIntent)
      .bind(creation.opId, creation.classCode, name, creation.atMs),
  ]);
  return { number, name };
}

// Records a creation's name as spent: the object landed where the
// creator did not keep it, holds no storage, and ceases on its own.
export async function recordSpentName(
  db: SqlDatabase,
  spent: {
    readonly opId: string;
    readonly atMs: number;
    readonly classCode: number;
    readonly name: string;
    readonly objectId: string;
    // Where the object answered from, or null when it could not say.
    readonly colo: Colo | null;
  },
): Promise<void> {
  await db.batch([
    ledgerStatement(db, {
      opId: spent.opId,
      atMs: spent.atMs,
      kind: "name_spent",
      classCode: spent.classCode,
      name: spent.name,
      objectId: spent.objectId,
      ...(spent.colo === null ? {} : { colo: spent.colo }),
    }),
    db.prepare(INTENT_SQL.closeIntent).bind(spent.opId),
  ]);
}

// A creation whose outcome is not recorded yet.
export interface OpenIntent {
  readonly opId: string;
  readonly classCode: number;
  readonly name: string;
  readonly atMs: number;
}

// Open intents from before `beforeMs`: a pass resolves them by observing the
// name and leaves its own creations alone.
export async function readOpenIntents(
  db: SqlDatabase,
  beforeMs: number,
): Promise<OpenIntent[]> {
  const { results } = await db
    .prepare(INTENT_SQL.readOpenIntents)
    .bind(beforeMs)
    .all();
  return results.map((row) => ({
    opId: stringField(row, "op_id"),
    classCode: integerField(row, "class_code"),
    name: stringField(row, "name"),
    atMs: integerField(row, "at_ms"),
  }));
}
