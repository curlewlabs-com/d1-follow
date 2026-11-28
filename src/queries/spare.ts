// Build-time statements for spare verification, release holds, and promotion.
import {
  and,
  buildQuery,
  coalesce,
  columnValue,
  compare,
  deleteFrom,
  eqParam,
  insert,
  isNull,
  isNotNull,
  nullableParam,
  orderBy,
  param,
  project,
  scalarLiteral,
  scalarMax,
  select,
  setParam,
  setValue,
  SqliteScalars,
  update,
} from "@curlewlabs-com/d1-typed-query";
import { creatorTables } from "./creator-schema";

const {
  follow_slot: slot,
  follow_spare: spare,
  follow_release_pending: release,
  follow_ledger: ledger,
} = creatorTables;

const ledgerColumns = [
  setParam(ledger.op_id, "opId"),
  setParam(ledger.at_ms, "atMs"),
  setParam(ledger.kind, "kind"),
  setValue(ledger.class_code, columnValue(spare.class_code)),
  setValue(ledger.name, columnValue(spare.name)),
  setValue(ledger.object_id, columnValue(spare.object_id)),
  setValue(ledger.colo, columnValue(spare.colo)),
] as const;
const byName = eqParam(spare.name, "name");
const atColo = eqParam(spare.colo, "colo");
const sameStamp = and([
  byName,
  compare(
    columnValue(spare.verified_at_ms),
    "IS",
    nullableParam(spare.verified_at_ms, "verifiedAtMs"),
  ),
]);
const verified = and([byName, isNotNull(spare.verified_at_ms)]);
export const SPARE_QUERIES = {
  readSpares: buildQuery(
    select({
      from: spare,
      columns: [
        project(spare.class_code),
        project(spare.colo),
        project(spare.name),
        project(spare.object_id),
        project(spare.registered_at_ms),
        project(spare.verified_at_ms),
      ],
      orderBy: [
        orderBy(spare.class_code),
        orderBy(spare.colo),
        orderBy(spare.registered_at_ms),
        orderBy(spare.name),
      ],
    }),
  ),
  recordFirstSpareVerification: buildQuery(
    insert({
      table: ledger,
      from: spare,
      values: ledgerColumns,
      where: and([byName, atColo, isNull(spare.verified_at_ms)]),
    }),
  ),
  stampSpareVerified: buildQuery(
    update({
      table: spare,
      set: [
        setValue(
          spare.verified_at_ms,
          scalarMax(
            coalesce(
              columnValue(spare.verified_at_ms),
              scalarLiteral(SqliteScalars.integer, 0),
            ),
            param(spare.verified_at_ms, "atMs"),
          ),
        ),
      ],
      where: and([byName, atColo]),
      returning: [spare.verified_at_ms],
    }),
  ),
  recordSpareUnregistered: buildQuery(
    insert({
      table: ledger,
      from: spare,
      values: [...ledgerColumns, setParam(ledger.detail, "detail")],
      where: sameStamp,
    }),
  ),
  holdSpareForRelease: buildQuery(
    insert({
      table: release,
      from: spare,
      values: [
        setValue(release.name, columnValue(spare.name)),
        setValue(release.class_code, columnValue(spare.class_code)),
        setValue(release.object_id, columnValue(spare.object_id)),
        setParam(release.unregistered_at_ms, "atMs"),
      ],
      where: sameStamp,
    }),
  ),
  deleteSpare: buildQuery(
    deleteFrom({ table: spare, where: sameStamp, returning: [spare.name] }),
  ),
  recordPromoted: buildQuery(
    insert({
      table: ledger,
      from: spare,
      values: [...ledgerColumns, setParam(ledger.detail, "detail")],
      where: verified,
    }),
  ),
  promoteSpare: buildQuery(
    insert({
      table: slot,
      from: spare,
      values: [
        setValue(slot.class_code, columnValue(spare.class_code)),
        setValue(slot.colo, columnValue(spare.colo)),
        setValue(slot.name, columnValue(spare.name)),
        setValue(slot.object_id, columnValue(spare.object_id)),
        setValue(slot.registered_at_ms, columnValue(spare.registered_at_ms)),
        setValue(slot.verified_at_ms, columnValue(spare.verified_at_ms)),
      ],
      where: verified,
      returning: [slot.verified_at_ms],
    }),
  ),
  deletePromotedSpare: buildQuery(
    deleteFrom({ table: spare, where: verified }),
  ),
} as const;
