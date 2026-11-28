// Build-time lookups for the request path's trusted standbys.
import {
  aliasTable,
  and,
  buildQuery,
  columnValue,
  compare,
  eqParam,
  gt,
  innerJoin,
  lte,
  orderBy,
  param,
  project,
  requiredColumnValue,
  scalarLiteral,
  scalarMin,
  select,
  SqliteScalars,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";

const base = aliasTable(creatorTables.follow_slot, "b");
const spare = aliasTable(creatorTables.follow_spare, "s");

const spareEligibility = [
  eqParam(spare.class_code, "classCode"),
  eqParam(spare.colo, "primaryColo"),
  compare(columnValue(spare.name), "<>", param(spare.name, "calledName")),
  gt(spare.verified_at_ms, "spareAfterMs"),
  lte(spare.verified_at_ms, "spareAtMostMs"),
] as const;
const firstSpare = {
  orderBy: [orderBy(spare.registered_at_ms), orderBy(spare.name)],
  limit: scalarLiteral(SqliteScalars.count, 1),
} as const;
// Both WHERE clauses reject null spare stamps before projecting them.
const projections = [
  project(spare.name),
  project(requiredColumnValue(spare.verified_at_ms), "spare_verified"),
] as const;
// Registration can change while a request is overdue. A routing hint and its
// spare must qualify in the same snapshot. A configured base can stay
// unreachable beyond unregistration, so its lookup needs only the spare index.
export const STANDBY_QUERIES = {
  fromConfig: buildQuery(
    select({
      from: spare,
      columns: [
        ...projections,
        project(requiredColumnValue(spare.verified_at_ms), "verified"),
      ],
      where: and(spareEligibility),
      ...firstSpare,
    }),
  ),
  fromHint: buildQuery(
    select({
      from: base,
      joins: [
        innerJoin(
          spare,
          compare(
            columnValue(base.class_code),
            "=",
            columnValue(spare.class_code),
          ),
        ),
      ],
      columns: [
        ...projections,
        project(
          scalarMin(
            requiredColumnValue(base.verified_at_ms),
            requiredColumnValue(spare.verified_at_ms),
          ),
          "verified",
        ),
      ],
      where: and([
        eqParam(base.name, "hintName"),
        gt(base.verified_at_ms, "baseAfterMs"),
        lte(base.verified_at_ms, "baseAtMostMs"),
        ...spareEligibility,
      ]),
      ...firstSpare,
    }),
  ),
} as const;
