// The build-time query for the copied lane-change watermark.
import {
  aggregateMax,
  and,
  buildQuery,
  columnValue,
  eqParam,
  equalsConstant,
  project,
  select,
} from "@curlewlabs-com/d1-typed-query";
import { LEDGER_KIND } from "../ledger-kind";
import { creatorTables } from "./creator-schema";

const { follow_ledger: ledger } = creatorTables;

export const LEDGER_QUERIES = {
  lastCopiedLaneSeq: buildQuery(
    select({
      from: ledger,
      columns: [project(aggregateMax(columnValue(ledger.lane_seq)), "seq")],
      where: and([
        equalsConstant(ledger.kind, LEDGER_KIND.lane_changed),
        eqParam(ledger.lane_code, "laneCode"),
      ]),
    }),
  ),
} as const;
