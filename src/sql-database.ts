// The SQL handle and row validation shared by the creator's stores.
// SQLite tests use the same contract as D1, including transactional batches.
import type { BoundQuery } from "@curlewlabs-com/d1-typed-query/contract";

export interface SqlStatement {
  bind(...values: unknown[]): SqlStatement;
  // D1's result carries a meta, which says where a primary-served result was
  // served (primary-colo.ts); a handle that has none leaves it out.
  all(): Promise<{ results: unknown[]; meta?: unknown }>;
  run(): Promise<unknown>;
}

export interface SqlDatabase {
  prepare(query: string): SqlStatement;
  // Runs the statements as one transaction, as D1's batch does.
  batch(statements: SqlStatement[]): Promise<unknown[]>;
}

export function prepareBound(db: SqlDatabase, query: BoundQuery): SqlStatement {
  return db.prepare(query.sql).bind(...query.params);
}

// A row this store cannot read as the schema promises: a schema drift or a
// hand edit, never a value to guess around.
export class CreatorStoreError extends Error {
  override readonly name = "CreatorStoreError";
}

export function field(row: unknown, key: string): unknown {
  if (typeof row !== "object" || row === null) {
    throw new CreatorStoreError(`row is not an object: ${String(row)}`);
  }
  return (row as Record<string, unknown>)[key];
}

export function integerField(row: unknown, key: string): number {
  const value = field(row, key);
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new CreatorStoreError(`${key} is not an integer: ${String(value)}`);
  }
  return value;
}

export function stringField(row: unknown, key: string): string {
  const value = field(row, key);
  if (typeof value !== "string") {
    throw new CreatorStoreError(`${key} is not a string: ${String(value)}`);
  }
  return value;
}

// The rows a batch statement returned, from D1's result shape.
export function returnedRows(result: unknown, statement: string): unknown[] {
  const rows = (result as { results?: unknown } | undefined)?.results;
  if (!Array.isArray(rows)) {
    throw new CreatorStoreError(`${statement} returned no result rows`);
  }
  return rows;
}
