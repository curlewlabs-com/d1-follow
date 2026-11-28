// Build-time statements for putting slots on the release queue and keeping its holds.
import {
  and,
  buildQuery,
  columnValue,
  compare,
  deleteFrom,
  eqParam,
  insert,
  nullableParam,
  orderBy,
  param,
  project,
  scalarMax,
  select,
  setParam,
  setValue,
  update,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";

const { follow_release_pending: pending, follow_slot: slot } = creatorTables;

export const RELEASE_QUERIES = {
  holdForRelease: buildQuery(
    insert({
      table: pending,
      from: slot,
      values: [
        setValue(pending.name, columnValue(slot.name)),
        setValue(pending.class_code, columnValue(slot.class_code)),
        setValue(pending.object_id, columnValue(slot.object_id)),
        setParam(pending.unregistered_at_ms, "atMs"),
      ],
      where: and([
        eqParam(slot.name, "name"),
        compare(
          columnValue(slot.verified_at_ms),
          "IS",
          nullableParam(slot.verified_at_ms, "verifiedAtMs"),
        ),
      ]),
    }),
  ),
  readReleasePending: buildQuery(
    select({
      from: pending,
      columns: [
        project(pending.name),
        project(pending.class_code),
        project(pending.object_id),
        project(pending.unregistered_at_ms),
      ],
      orderBy: [orderBy(pending.unregistered_at_ms)],
    }),
  ),
  stampReleaseTried: buildQuery(
    update({
      table: pending,
      set: [setParam(pending.attempted_at_ms, "atMs")],
      where: eqParam(pending.name, "name"),
    }),
  ),
  dropReleasePending: buildQuery(
    deleteFrom({ table: pending, where: eqParam(pending.name, "name") }),
  ),
  restampReleasePending: buildQuery(
    update({
      table: pending,
      set: [
        setValue(
          pending.unregistered_at_ms,
          scalarMax(
            columnValue(pending.unregistered_at_ms),
            param(pending.unregistered_at_ms, "atMs"),
          ),
        ),
      ],
      where: eqParam(pending.name, "name"),
    }),
  ),
} as const;
