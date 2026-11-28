// Build-time definitions for the attempt backoff's frozen queries.
import {
  buildQuery,
  deleteFrom,
  eqParam,
  project,
  select,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";

const { follow_backoff: backoff } = creatorTables;

export const BACKOFF_QUERIES = {
  readBackoff: buildQuery(
    select({
      from: backoff,
      columns: [
        project(backoff.class_code),
        project(backoff.wait_ms),
        project(backoff.next_attempt_at_ms),
      ],
    }),
  ),
  clearBackoff: buildQuery(
    deleteFrom({
      table: backoff,
      where: eqParam(backoff.class_code, "classCode"),
    }),
  ),
} as const;
