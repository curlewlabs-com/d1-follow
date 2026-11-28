// In-memory SQLite fixtures for the stores. The handle preserves D1's SQL,
// constraints and batch atomicity.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { Colo } from "./colo";
import type { SqlDatabase, SqlStatement } from "./sql-database";

// D1's handle over bun:sqlite. A batch runs in one transaction and returns
// each statement's rows, as D1's does. Each method builds its promise in an
// executor so a SQL error rejects it, as it does on D1, rather than throwing
// where the call is made.
export function sqliteHandle(sqlite: Database): SqlDatabase {
  const statement = (
    query: string,
    values: unknown[],
  ): SqlStatement & {
    rows(): unknown[];
  } => ({
    bind: (...next: unknown[]) => statement(query, next),
    all: () =>
      new Promise((resolve) => {
        resolve({ results: statement(query, values).rows() });
      }),
    run: () =>
      new Promise((resolve) => {
        resolve(statement(query, values).rows());
      }),
    rows: () => sqlite.query(query).all(...(values as SQLQueryBindings[])),
  });
  return {
    prepare: (query) => statement(query, []),
    batch: (statements) =>
      new Promise((resolve) => {
        resolve(
          sqlite.transaction(() =>
            statements.map((s) => ({
              results: (s as ReturnType<typeof statement>).rows(),
            })),
          )(),
        );
      }),
  };
}

export const AT_MS = Date.UTC(2026, 9, 5, 23, 0, 0);
// The id a test's namespace computes from a name, as the slot helper's.
export const idOf = (name: string): string => `id-${name}`;
export const STATELESS_CLASS = 1;
export const LANE_CLASS = 2;

export async function creatorStoreFixture() {
  const sqlite = new Database(":memory:");
  sqlite.run(
    await Bun.file(new URL("../schema/creator.sql", import.meta.url)).text(),
  );
  return { sqlite, db: sqliteHandle(sqlite), ledger: () => ledger(sqlite) };
}

function ledger(sqlite: Database): Record<string, unknown>[] {
  return sqlite
    .query(
      "SELECT op_id, at_ms, kind, class_code, name, object_id, colo, lane_code, lane_seq, from_name, changed_by, mode, detail FROM follow_ledger ORDER BY id",
    )
    .all() as Record<string, unknown>[];
}

// A full ledger row as read back, so every column is asserted: a writer that
// stopped filling one fails rather than passing on the columns a test named.
export function ledgerRow(
  fields: Record<string, unknown>,
): Record<string, unknown> {
  return {
    op_id: null,
    at_ms: AT_MS,
    kind: null,
    class_code: null,
    name: null,
    object_id: null,
    colo: null,
    lane_code: null,
    lane_seq: null,
    from_name: null,
    changed_by: null,
    mode: null,
    detail: null,
    ...fields,
  };
}

export function slot(classCode: number, colo: Colo, name: string) {
  return {
    classCode,
    colo,
    name,
    objectId: `id-${name}`,
    registeredAtMs: AT_MS,
    verifiedAtMs: null,
  };
}
