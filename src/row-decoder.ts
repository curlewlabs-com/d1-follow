// Validates SQL result columns before the stores use their projected row types.
import type { Query } from "@curlewlabs-com/d1-typed-query/contract";
import { parseColo, type Colo } from "./colo";
import { CreatorStoreError } from "./sql-database";

type ColumnCheck<T> = (value: unknown, column: string) => asserts value is T;
type RowChecks<Row extends object> = {
  readonly [Column in keyof Row]-?: ColumnCheck<Row[Column]>;
};

type QueryRow<Q> =
  Q extends Query<infer _Params, infer Row extends object> ? Row : never;

// A shared decoder also checks for columns that one of its projections dropped.
export type QueryColumns<Q, Checks = object> = RowChecks<QueryRow<Q>> & {
  readonly [Extra in Exclude<keyof Checks, keyof QueryRow<Q>>]: never;
};

export function requireInteger(
  value: unknown,
  column: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new CreatorStoreError(
      `${column} is not an integer: ${String(value)}`,
    );
  }
}

export function requireText(
  value: unknown,
  column: string,
): asserts value is string {
  if (typeof value !== "string") {
    throw new CreatorStoreError(`${column} is not a string: ${String(value)}`);
  }
}

export function requireColo(
  value: unknown,
  column: string,
): asserts value is Colo {
  if (parseColo(value) === null) {
    throw new CreatorStoreError(`${column} is not a colo: ${String(value)}`);
  }
}

export function nullableColumn<T>(
  check: ColumnCheck<T>,
): ColumnCheck<T | null> {
  return (value: unknown, column: string): asserts value is T | null => {
    if (value !== null) check(value, column);
  };
}

export function requireRowObject(
  row: unknown,
): asserts row is Record<string, unknown> {
  if (typeof row !== "object" || row === null) {
    throw new CreatorStoreError(`row is not an object: ${String(row)}`);
  }
}

export function rowDecoder<Row extends object>(
  columns: RowChecks<Row>,
): (row: unknown) => Row {
  const checks =
    Object.entries<(value: unknown, column: string) => void>(columns);
  function assertRow(row: unknown): asserts row is Row {
    requireRowObject(row);
    for (const [column, check] of checks) check(row[column], column);
  }
  return (row) => {
    assertRow(row);
    return row;
  };
}
