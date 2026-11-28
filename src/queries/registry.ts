// Build-time statements for reading, verifying, moving and unregistering base slots.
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

const { follow_slot: slot, follow_ledger: ledger } = creatorTables;

const ledgerColumns = [
  setParam(ledger.op_id, "opId"),
  setParam(ledger.at_ms, "atMs"),
  setParam(ledger.kind, "kind"),
  setValue(ledger.class_code, columnValue(slot.class_code)),
  setValue(ledger.name, columnValue(slot.name)),
  setValue(ledger.object_id, columnValue(slot.object_id)),
  setValue(ledger.colo, columnValue(slot.colo)),
] as const;
const byName = eqParam(slot.name, "name");
const atColo = eqParam(slot.colo, "colo");
const sameStamp = and([
  byName,
  compare(
    columnValue(slot.verified_at_ms),
    "IS",
    nullableParam(slot.verified_at_ms, "verifiedAtMs"),
  ),
]);
export const REGISTRY_QUERIES = {
  readSlots: buildQuery(
    select({
      from: slot,
      columns: [
        project(slot.class_code),
        project(slot.colo),
        project(slot.name),
        project(slot.object_id),
        project(slot.registered_at_ms),
        project(slot.verified_at_ms),
      ],
      orderBy: [orderBy(slot.class_code), orderBy(slot.colo)],
    }),
  ),
  recordFirstVerification: buildQuery(
    insert({
      table: ledger,
      from: slot,
      values: ledgerColumns,
      where: and([byName, atColo, isNull(slot.verified_at_ms)]),
    }),
  ),
  stampVerified: buildQuery(
    update({
      table: slot,
      set: [
        setValue(
          slot.verified_at_ms,
          scalarMax(
            coalesce(
              columnValue(slot.verified_at_ms),
              scalarLiteral(SqliteScalars.integer, 0),
            ),
            param(slot.verified_at_ms, "atMs"),
          ),
        ),
      ],
      where: and([byName, atColo]),
      returning: [slot.verified_at_ms],
    }),
  ),
  recordUnregistered: buildQuery(
    insert({
      table: ledger,
      from: slot,
      values: [...ledgerColumns, setParam(ledger.detail, "detail")],
      where: sameStamp,
    }),
  ),
  deleteSlot: buildQuery(
    deleteFrom({ table: slot, where: sameStamp, returning: [slot.name] }),
  ),
  moveSlot: buildQuery(
    update({
      table: slot,
      set: [
        setParam(slot.colo, "colo"),
        setParam(slot.verified_at_ms, "movedAtMs"),
      ],
      where: sameStamp,
      returning: [slot.verified_at_ms],
    }),
  ),
  recordMovedIn: buildQuery(
    insert({
      table: ledger,
      from: slot,
      values: [...ledgerColumns, setParam(ledger.detail, "detail")],
      where: and([
        byName,
        atColo,
        eqParam(slot.verified_at_ms, "verifiedAtMs"),
      ]),
    }),
  ),
} as const;
