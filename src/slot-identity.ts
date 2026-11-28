// A registered slot's identity, across the base slots and the spares
// (schema/creator.sql's follow_slot_name): its name and its object id, each
// held by one registered slot at a time. A registration's batch writes the
// identity first, so a name or id already held fails the batch whole; an
// unregistration's batch removes it under the same condition its slot row is
// removed by.
import { SLOT_IDENTITY_QUERIES } from "./queries/slot-identity.generated";
import {
  nullableColumn,
  requireInteger,
  rowDecoder,
  type QueryColumns,
} from "./row-decoder";
import {
  CreatorStoreError,
  prepareBound,
  type SqlDatabase,
  type SqlStatement,
} from "./sql-database";

const registeredByName = SLOT_IDENTITY_QUERIES.readRegisteredClass.sql;

// Every statement this module runs, so the query-plan test
// (query-plans.test.ts) checks each one's plan beside the rest.
export const SLOT_IDENTITY_SQL = {
  // Each arm searches its table's name index: SQLite pushes the outer
  // predicate into a UNION ALL subquery.
  readRegisteredClass: registeredByName,
  // Unregistration moves the name to the release queue in a transaction.
  // Read either side in the same snapshot so an outstanding hold stays visible.
  // SQLite assigns the anonymous placeholder in registeredByName position one.
  // The pending arm reuses it, which the freezer's positional binds cannot do.
  readPlacementClaim: `SELECT class_code, NULL AS unregistered_at_ms FROM (${registeredByName})
    UNION ALL SELECT class_code, unregistered_at_ms FROM follow_release_pending WHERE name = ?1`,
  // The frozen INSERT SELECT adds a constant-row scan to the plan.
  holdIdentity: "INSERT INTO follow_slot_name (name, object_id) VALUES (?, ?)",
  releaseBaseIdentity: SLOT_IDENTITY_QUERIES.releaseBaseIdentity.sql,
  releaseSpareIdentity: SLOT_IDENTITY_QUERIES.releaseSpareIdentity.sql,
} as const;

export function holdIdentity(
  db: SqlDatabase,
  slot: { readonly name: string; readonly objectId: string },
): SqlStatement {
  return db
    .prepare(SLOT_IDENTITY_SQL.holdIdentity)
    .bind(slot.name, slot.objectId);
}

// Placed ahead of the delete it pairs with, while the slot row it checks is
// still there.
export function releaseIdentity(
  db: SqlDatabase,
  table: "base" | "spare",
  slot: { readonly name: string; readonly verifiedAtMs: number | null },
): SqlStatement {
  const query =
    table === "base"
      ? SLOT_IDENTITY_QUERIES.releaseBaseIdentity
      : SLOT_IDENTITY_QUERIES.releaseSpareIdentity;
  return prepareBound(
    db,
    query.bound({ name: slot.name, verifiedAtMs: slot.verifiedAtMs }),
  );
}

const registeredClassRow = rowDecoder({
  class_code: requireInteger,
} satisfies QueryColumns<typeof SLOT_IDENTITY_QUERIES.readRegisteredClass>);

const placementRow = rowDecoder<{
  class_code: number;
  unregistered_at_ms: number | null;
}>({
  class_code: requireInteger,
  unregistered_at_ms: nullableColumn(requireInteger),
});

// Reports current registration only. A removed registration can still have a
// release hold; a mutation receiver needs readPlacementClaim.
export async function registeredClassOf(
  db: SqlDatabase,
  name: string,
): Promise<number | null> {
  const { results } = await prepareBound(
    db,
    SLOT_IDENTITY_QUERIES.readRegisteredClass.bound({ name }),
  ).all();
  const [row] = results;
  return row === undefined ? null : registeredClassRow(row).class_code;
}

export type PlacementClaim =
  | { readonly kind: "registered"; readonly classCode: number }
  | {
      readonly kind: "pending_release";
      readonly classCode: number;
      readonly unregisteredAtMs: number;
    };

// A pending name is still owned by the releaser. The timestamp lets cleanup
// honor the scheduled hold. A missing row is a snapshot, not a reservation.
export async function readPlacementClaim(
  db: SqlDatabase,
  name: string,
): Promise<PlacementClaim | null> {
  const { results } = await db
    .prepare(SLOT_IDENTITY_SQL.readPlacementClaim)
    .bind(name)
    .all();
  const [row] = results;
  if (row === undefined) return null;
  if (results.length !== 1)
    throw new CreatorStoreError("conflicting placement claims for " + name);
  const { class_code: classCode, unregistered_at_ms: unregisteredAtMs } =
    placementRow(row);
  return unregisteredAtMs === null
    ? { kind: "registered", classCode }
    : { kind: "pending_release", classCode, unregisteredAtMs };
}
