// Build-time queries for learned candidate colos and region hints.
import {
  aggregateMax,
  buildQuery,
  columnValue,
  conflictDoNothing,
  insert,
  orderBy,
  project,
  select,
  setParam,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";
import { holdsPassLease } from "./pass-lease";

const { follow_colo: colos, follow_region_hint: hints } = creatorTables;

export const CANDIDATE_QUERIES = {
  readColos: buildQuery(
    select({
      from: colos,
      columns: [project(colos.colo)],
      orderBy: [orderBy(colos.added_at_ms), orderBy(colos.colo)],
    }),
  ),
  newestColoAt: buildQuery(
    select({
      from: colos,
      columns: [
        project(aggregateMax(columnValue(colos.added_at_ms)), "added_at_ms"),
      ],
    }),
  ),
  addColo: buildQuery(
    insert({
      table: colos,
      values: [
        setParam(colos.colo, "colo"),
        setParam(colos.added_at_ms, "atMs"),
      ],
      where: holdsPassLease,
      onConflict: conflictDoNothing({ target: [colos.colo] }),
    }),
  ),
  readRegionHints: buildQuery(
    select({
      from: hints,
      columns: [project(hints.region_hint)],
      orderBy: [orderBy(hints.added_at_ms), orderBy(hints.region_hint)],
    }),
  ),
} as const;
