// Build-time queries for listing unresolved creations and closing their intents.
import {
  buildQuery,
  columnValue,
  compare,
  deleteFrom,
  eqParam,
  orderBy,
  param,
  project,
  select,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";

const { follow_open_intent: intent } = creatorTables;

export const INTENT_QUERIES = {
  closeIntent: buildQuery(
    deleteFrom({ table: intent, where: eqParam(intent.op_id, "opId") }),
  ),
  readOpenIntents: buildQuery(
    select({
      from: intent,
      columns: [
        project(intent.op_id),
        project(intent.class_code),
        project(intent.name),
        project(intent.at_ms),
      ],
      where: compare(
        columnValue(intent.at_ms),
        "<",
        param(intent.at_ms, "beforeMs"),
      ),
      orderBy: [orderBy(intent.at_ms)],
    }),
  ),
} as const;
