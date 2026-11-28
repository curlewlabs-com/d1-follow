// Build-time updates that extend or release a pass's lease.
import {
  and,
  buildQuery,
  equalsConstant,
  eqParam,
  setParam,
  update,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";

const { follow_pass: pass } = creatorTables;
const heldBy = and([
  equalsConstant(pass.id, 1),
  eqParam(pass.holder, "holder"),
]);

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
