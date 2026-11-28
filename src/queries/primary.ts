// Build-time constant read for the primary placement's result metadata.
import {
  buildQuery,
  project,
  scalarLiteral,
  select,
  SqliteScalars,
} from "@curlewlabs-com/d1-typed-query";

export const PRIMARY_QUERIES = {
  readPrimary: buildQuery(
    select({ columns: [project(scalarLiteral(SqliteScalars.integer, 1))] }),
  ),
} as const;
