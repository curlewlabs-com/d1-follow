// Build-time lookup for a lane's handoff target by its registered name.
import {
  buildQuery,
  derived,
  eqParam,
  project,
  select,
  unionAll,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";

const { follow_slot: base, follow_spare: spare } = creatorTables;

function slotColumns(table: typeof base) {
  return [
    project(table.class_code),
    project(table.colo),
    project(table.name),
    project(table.object_id),
    project(table.registered_at_ms),
    project(table.verified_at_ms),
  ] as const;
}

const registered = derived(
  "registered",
  unionAll(
    select({ from: base, columns: slotColumns(base) }),
    select({ from: spare, columns: slotColumns(spare) }),
  ),
);

export const LANE_TARGET_QUERIES = {
  readSlotNamed: buildQuery(
    select({
      from: registered,
      columns: slotColumns(registered),
      where: eqParam(registered.name, "name"),
    }),
  ),
} as const;
