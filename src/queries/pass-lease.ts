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

// Cross-table writes use the same holder check inside their statement, so a
// stale pass cannot act between checking ownership and taking the write.
export const holdsPassLease = exists(
  select({ from: pass, columns: [project(count(1))], where: heldBy }),
);

export const PASS_LEASE_QUERIES = {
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
