// The creator pass's lease (schema/creator.sql's follow_pass): one row naming
// the pass that holds it and until when, so invocations that overlap never fill
// the same gap twice. It owns that table alone, the condition other writes
// guard on included, and the error a pass raises on finding the lease taken,
// and runs over the shared statement handle (sql-database.ts).
import { PASS_LEASE_QUERIES } from "./queries/pass-lease.generated";
import { prepareBound, type SqlDatabase } from "./sql-database";

// True while the pass bound to its one parameter, the lease's holder, still
// holds the lease. A write that a pass which lost its lease must not make
// carries it in its own statement, so a pass that stalled cannot put back
// state the pass now holding the lease changed.
export const HOLDS_PASS_LEASE =
  "EXISTS (SELECT 1 FROM follow_pass WHERE id = 1 AND holder = ?)";

// Raised when a pass finds another pass holding its lease, so it stops before
// its next step.
export class LeaseLost extends Error {}

// Every statement this module runs, so the query-plan test
// (query-plans.test.ts) checks each one's plan beside the stores'.
export const PASS_LEASE_SQL = {
  // RETURNING is empty while a claim stands. The freezer renders this INSERT
  // with SELECT, adding a constant-row scan to its plan.
  claimPass:
    "INSERT INTO follow_pass (id, holder, claimed_until_ms) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, claimed_until_ms = excluded.claimed_until_ms WHERE follow_pass.claimed_until_ms <= ? RETURNING holder",
  // Extends the lease only for the pass that still holds it.
  renewPass: PASS_LEASE_QUERIES.renewPass.sql,
  releasePass: PASS_LEASE_QUERIES.releasePass.sql,
} as const;

// Claims the creator's pass lease for `holder` until `nowMs + leaseMs`, unless
// another claim stands; true when this pass holds it.
export async function claimPass(
  db: SqlDatabase,
  claim: {
    readonly holder: string;
    readonly nowMs: number;
    readonly leaseMs: number;
  },
): Promise<boolean> {
  const { results } = await db
    .prepare(PASS_LEASE_SQL.claimPass)
    .bind(claim.holder, claim.nowMs + claim.leaseMs, claim.nowMs)
    .all();
  return results.length > 0;
}

// Extends `holder`'s lease to `untilMs`; false when another pass has taken it.
export async function renewPass(
  db: SqlDatabase,
  renewal: { readonly holder: string; readonly untilMs: number },
): Promise<boolean> {
  const { results } = await prepareBound(
    db,
    PASS_LEASE_QUERIES.renewPass.bound({
      holder: renewal.holder,
      untilMs: renewal.untilMs,
    }),
  ).all();
  return results.length > 0;
}

// Gives the lease up at `nowMs`, if `holder` still holds it.
export async function releasePass(
  db: SqlDatabase,
  release: { readonly holder: string; readonly nowMs: number },
): Promise<void> {
  await prepareBound(
    db,
    PASS_LEASE_QUERIES.releasePass.bound({
      holder: release.holder,
      nowMs: release.nowMs,
    }),
  ).run();
}
