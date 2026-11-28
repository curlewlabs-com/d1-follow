// What the creator has learned about where Cloudflare places its objects
// (schema/creator.sql's follow_colo and follow_region_hint): the colos it keeps
// a slot of each class in, and the region hints it probes through beyond the
// app's own. Nothing else in the creator database reads or writes either
// table; adding a colo also deletes every region hint's wait (hint-wait-store.ts), in
// the same batch.
import type { Colo } from "./colo";
import {
  nullableColumn,
  requireColo,
  requireInteger,
  requireText,
  rowDecoder,
  type QueryColumns,
} from "./row-decoder";
import { prepareBound, returnedRows, type SqlDatabase } from "./sql-database";
import {
  prepareDeleteAllHintWaits,
  prepareHintWaitLeaseCheck,
} from "./hint-wait-store";
import { CANDIDATE_QUERIES } from "./queries/candidates.generated";

// Each table holds a row per colo or region hint Cloudflare places objects
// in, so a full read stays bounded by the placement roster. The statements
// are checked in query-plans.test.ts.
export const CANDIDATE_SQL = {
  readColos: CANDIDATE_QUERIES.readColos.sql,
  newestColoAt: CANDIDATE_QUERIES.newestColoAt.sql,
  addColo: CANDIDATE_QUERIES.addColo.sql,
  readRegionHints: CANDIDATE_QUERIES.readRegionHints.sql,
  // The freezer emits a constant-row scan for this VALUES insert.
  addRegionHint:
    "INSERT INTO follow_region_hint (region_hint, added_at_ms) VALUES (?, ?) ON CONFLICT (region_hint) DO NOTHING",
} as const;

const candidateColoRow = rowDecoder({
  colo: requireColo,
} satisfies QueryColumns<typeof CANDIDATE_QUERIES.readColos>);

const newestColoRow = rowDecoder({
  added_at_ms: nullableColumn(requireInteger),
} satisfies QueryColumns<typeof CANDIDATE_QUERIES.newestColoAt>);

const regionHintRow = rowDecoder({
  region_hint: requireText,
} satisfies QueryColumns<typeof CANDIDATE_QUERIES.readRegionHints>);

// The candidate colos, in the order they joined.
export async function readCandidateColos(db: SqlDatabase): Promise<Colo[]> {
  const { results } = await prepareBound(
    db,
    CANDIDATE_QUERIES.readColos.bound({}),
  ).all();
  return results.map((row) => candidateColoRow(row).colo);
}

// Adds a candidate colo while `holder` holds the pass lease, and in the same
// batch deletes every region hint's wait: a colo nobody knew Cloudflare places objects
// in says the region hints have more to teach. Adding one already there changes
// nothing but the waits. False when `holder` does not hold the lease, and
// nothing was written: like every write of the region hints' waits, it acts only for
// the pass that holds the lease.
export async function addCandidateColo(
  db: SqlDatabase,
  colo: Colo,
  atMs: number,
  holder: string,
): Promise<boolean> {
  const results = await db.batch([
    prepareBound(db, CANDIDATE_QUERIES.addColo.bound({ colo, atMs, holder })),
    prepareDeleteAllHintWaits(db, holder),
    prepareHintWaitLeaseCheck(db, holder),
  ]);
  return returnedRows(results[2], "colo add's lease check").length > 0;
}

// When the newest candidate colo joined, or null with none: a region hint's wait set
// before then was set by a round that did not know of that colo.
export async function readNewestCandidateAtMs(
  db: SqlDatabase,
): Promise<number | null> {
  const { results } = await prepareBound(
    db,
    CANDIDATE_QUERIES.newestColoAt.bound({}),
  ).all();
  const [row] = results;
  return row === undefined ? null : newestColoRow(row).added_at_ms;
}

// The region hints added beyond the app's own, in the order they were added.
export async function readRegionHints(db: SqlDatabase): Promise<string[]> {
  const { results } = await prepareBound(
    db,
    CANDIDATE_QUERIES.readRegionHints.bound({}),
  ).all();
  return results.map((row) => regionHintRow(row).region_hint);
}

// Adds a region hint to probe through; as idempotent as addCandidateColo.
export async function addRegionHint(
  db: SqlDatabase,
  regionHint: string,
  atMs: number,
): Promise<void> {
  await db.prepare(CANDIDATE_SQL.addRegionHint).bind(regionHint, atMs).run();
}
