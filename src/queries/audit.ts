// Build-time lookup of an object's ordered ledger history for the audit.
import {
  buildQuery,
  countParam,
  eqParam,
  indexedBy,
  orderBy,
  project,
  select,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";

const ledger = indexedBy(
  creatorTables.follow_ledger,
  "follow_ledger_by_object",
);

export const AUDIT_QUERIES = {
  readLedgerHistory: buildQuery(
    select({
      from: ledger,
      columns: [
        project(ledger.kind),
        project(ledger.at_ms),
        project(ledger.class_code),
        project(ledger.name),
        project(ledger.colo),
      ],
      where: eqParam(ledger.object_id, "objectId"),
      orderBy: [orderBy(ledger.id)],
      limit: countParam("limit"),
    }),
  ),
} as const;
