// The creator's per-class name sequence (schema/creator.sql's follow_name_counter).
// A number stays issued even when its slot leaves or its creation never starts.
import { requireInteger, rowDecoder } from "./row-decoder";
import { CreatorStoreError, type SqlDatabase } from "./sql-database";

export const NAME_COUNTER_SQL = {
  takeNameNumber:
    "INSERT INTO follow_name_counter (class_code, last_number) VALUES (?, 1) ON CONFLICT (class_code) DO UPDATE SET last_number = last_number + 1 RETURNING last_number",
} as const;

const nameNumberRow = rowDecoder<{ last_number: number }>({
  last_number: requireInteger,
});

export async function takeNameNumber(
  db: SqlDatabase,
  classCode: number,
): Promise<number> {
  const { results } = await db
    .prepare(NAME_COUNTER_SQL.takeNameNumber)
    .bind(classCode)
    .all();
  const [row] = results;
  if (row === undefined) {
    throw new CreatorStoreError(
      `no name number returned for class ${classCode}`,
    );
  }
  return nameNumberRow(row).last_number;
}
