// Build-time identity lookups and guards that release a name with its slot.
import {
  and,
  buildQuery,
  columnValue,
  compare,
  deleteFrom,
  derived,
  eqParam,
  exists,
  nullableParam,
  project,
  scalarLiteral,
  select,
  SqliteScalars,
  unionAll,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";

const {
  follow_slot: base,
  follow_spare: spare,
  follow_slot_name: identity,
} = creatorTables;

const registered = derived(
  "registered",
  unionAll(
    select({
      from: base,
      columns: [project(base.name), project(base.class_code)],
    }),
    select({
      from: spare,
      columns: [project(spare.name), project(spare.class_code)],
    }),
  ),
);

function releaseIdentity(table: typeof base) {
  return buildQuery(
    deleteFrom({
      table: identity,
      where: and([
        eqParam(identity.name, "name"),
        exists(
          select({
            from: table,
            outer: [identity],
            columns: [project(scalarLiteral(SqliteScalars.integer, 1))],
            where: and([
              compare(columnValue(table.name), "=", columnValue(identity.name)),
              compare(
                columnValue(table.verified_at_ms),
                "IS",
                nullableParam(table.verified_at_ms, "verifiedAtMs"),
              ),
            ]),
          }),
        ),
      ]),
    }),
  );
}

export const SLOT_IDENTITY_QUERIES = {
  readRegisteredClass: buildQuery(
    select({
      from: registered,
      columns: [project(registered.class_code)],
      where: eqParam(registered.name, "name"),
    }),
  ),
  releaseBaseIdentity: releaseIdentity(base),
  releaseSpareIdentity: releaseIdentity(spare),
} as const;
