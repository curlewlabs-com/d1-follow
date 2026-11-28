// SQLite prepares queries with the physical columns but cannot validate the
// authoring model's storage types or nullability.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { appTables } from "./app-schema";
import { creatorTables } from "./creator-schema";

const tables = [
  ...Object.entries(creatorTables).map(
    ([name, table]) => [name, table, "creator.sql"] as const,
  ),
  ...Object.entries(appTables).map(
    ([name, table]) => [name, table, "lane.sql"] as const,
  ),
];

test.each(tables)(
  "%s declarations match SQLite",
  async (name, table, schema) => {
    using sqlite = new Database(":memory:");
    sqlite.run(
      await Bun.file(new URL("../../schema/" + schema, import.meta.url)).text(),
    );
    const columns = sqlite
      .query<{ name: string; storage: string; nullable: number }, [string]>(
        'SELECT name, lower(type) AS storage, NOT ("notnull" OR pk) AS nullable FROM pragma_table_info(?)',
      )
      .all(name);
    // Both schemas declare STRICT tables. SQLite reports PRIMARY KEY separately
    // from NOT NULL even though the stored primary key cannot be null.
    const authored = Object.fromEntries(
      Object.entries(table).map(([column, { domain }]) => [
        column,
        { storage: domain.storage, nullable: domain.nullable },
      ]),
    );
    const stored = Object.fromEntries(
      columns.map(({ name, storage, nullable }) => [
        name,
        { storage, nullable: nullable === 1 },
      ]),
    );
    expect(authored, name).toEqual(stored);
  },
);
