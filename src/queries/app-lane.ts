// Build-time reads of app lane holders and their ordered change log.
import {
  and,
  buildQuery,
  countParam,
  eqParam,
  gt,
  orderBy,
  project,
  select,
} from "@curlewlabs-com/d1-typed-query";
import { appTables } from "./app-schema";

const { follow_lane: lane, follow_lane_change: change } = appTables;

export const APP_LANE_QUERIES = {
  laneChangesAfter: buildQuery(
    select({
      from: change,
      columns: [
        project(change.lane),
        project(change.seq),
        project(change.from_holder),
        project(change.to_holder),
        project(change.changed_at_ms),
        project(change.changed_by),
      ],
      where: and([
        eqParam(change.lane, "laneCode"),
        gt(change.seq, "afterSeq"),
      ]),
      orderBy: [orderBy(change.seq)],
      limit: countParam("limit"),
    }),
  ),
  laneHolders: buildQuery(
    select({ from: lane, columns: [project(lane.holder)] }),
  ),
} as const;
