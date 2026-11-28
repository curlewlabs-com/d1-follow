// Build-time queries and predicates for the pass lease.
import {
  and,
  buildQuery,
  count,
  equalsConstant,
  eqParam,
  exists,
  project,
  select,
  setParam,
  update,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";

const { follow_pass: pass } = creatorTables;
const heldBy = and([
  equalsConstant(pass.id, 1),
  eqParam(pass.holder, "holder"),
]);

// Cross-table writes embed the holder lookup so a stale pass cannot write
// after checking ownership. Both frozen queries and the SQL fragment use it.
const leaseHolder = select({
  from: pass,
  columns: [project(count(1))],
  where: heldBy,
});

export const holdsPassLease = exists(leaseHolder);

export const PASS_LEASE_QUERIES = {
  leaseHolder: buildQuery(leaseHolder),
  renewPass: buildQuery(
    update({
      table: pass,
      set: [setParam(pass.claimed_until_ms, "untilMs")],
      where: heldBy,
      returning: [pass.holder],
    }),
  ),
  releasePass: buildQuery(
    update({
      table: pass,
      set: [setParam(pass.claimed_until_ms, "nowMs")],
      where: heldBy,
    }),
  ),
} as const;
