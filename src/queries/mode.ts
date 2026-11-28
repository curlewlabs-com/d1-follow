// Build-time reads of current modes and the mode history recorded in the ledger.
import {
  and,
  buildQuery,
  countParam,
  eqParam,
  equalsConstant,
  orderBy,
  project,
  select,
} from "@curlewlabs-com/d1-typed-query";
import { LEDGER_KIND } from "../ledger-store";
import { creatorTables } from "./creator-schema";

const { follow_mode: mode, follow_ledger: ledger } = creatorTables;

export const MODE_QUERIES = {
  readModes: buildQuery(
    select({
      from: mode,
      columns: [
        project(mode.subject_kind),
        project(mode.subject_code),
        project(mode.mode),
      ],
    }),
  ),
  readLaneModeChanges: buildQuery(
    select({
      from: ledger,
      columns: [project(ledger.at_ms), project(ledger.mode)],
      where: and([
        equalsConstant(ledger.kind, LEDGER_KIND.mode_changed),
        eqParam(ledger.lane_code, "laneCode"),
      ]),
      orderBy: [orderBy(ledger.at_ms, "DESC")],
      limit: countParam("limit"),
    }),
  ),
} as const;
