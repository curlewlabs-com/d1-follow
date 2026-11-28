// The query plans of every statement the package runs that reads or writes a
// table, held by d1-query-plan-gate. Over each database's statements: no SCAN
// of a table a statement names except the listed operations with their bounds,
// no index range seek bounded only above, no automatic index, and
// no filter after an index seek except in the statements listed with what
// bounds their walk. Each plan is SQLite's own, read with the schema applied and
// no statistics, as the stores' own plan tests read theirs.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  explainAll,
  explainIndexWalks,
  qRangeSearchFindings,
  qScanFindings,
  type NamedQuery,
  type PlanDatabase,
  type PlanStatement,
  type ScanRuleContext,
} from "@curlewlabs-com/d1-query-plan-gate";
import { CREATOR_APP_SQL } from "./app-lane-reads";
import { AUDIT_SQL } from "./audit-reads";
import { CANDIDATE_SQL } from "./candidate-store";
import { CREATOR_SQL } from "./creator-store";
import { HINT_WAIT_SQL } from "./hint-wait-store";
import { LANE_TARGET_SQL } from "./lane-target-store";
import { PASS_LEASE_SQL } from "./pass-lease";
import { SLOT_IDENTITY_SQL } from "./slot-identity";
import { SPARE_SQL } from "./spare-store";
import { STANDBY_SQL } from "./verified-standby";

// The gate's database shape over bun:sqlite. A batch runs its statements in
// order outside a transaction: the gate's batches hold only EXPLAIN reads, and
// sqlite-test-handle.ts's transactional batch fails on them with SQLITE_BUSY.
function planHandle(sqlite: Database): PlanDatabase {
  const statement = (sql: string, values: unknown[]): PlanStatement => ({
    bind: (...next: unknown[]) => statement(sql, next),
    all: <T>() =>
      Promise.resolve({
        results: sqlite.query(sql).all(...(values as [])) as T[],
      }),
    run: () => Promise.resolve(sqlite.query(sql).run(...(values as []))),
  });
  return {
    prepare: (sql) => statement(sql, []),
    batch: async <T>(statements: PlanStatement[]) => {
      const results: { results: T[] }[] = [];
      for (const s of statements) results.push(await s.all<T>());
      return results;
    },
  };
}

interface Sweep {
  readonly schema: string;
  readonly registries: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  // Each statement and table a plan lets SCAN, with what bounds that table.
  readonly tableScans: Readonly<Record<string, string>>;
  // Each statement whose index walk filters entries after its seek, with
  // what bounds the entries it walks past.
  readonly walkedFilters: Readonly<Record<string, string>>;
}

const CREATOR_DATABASE: Sweep = {
  schema: "../schema/creator.sql",
  registries: {
    AUDIT_SQL,
    CREATOR_SQL,
    CANDIDATE_SQL,
    HINT_WAIT_SQL,
    LANE_TARGET_SQL,
    PASS_LEASE_SQL,
    SLOT_IDENTITY_SQL,
    SPARE_SQL,
    STANDBY_SQL,
  },
  tableScans: {
    "CREATOR_SQL.readSlots: follow_slot":
      "a row per class and colo it holds a slot in",
    "CREATOR_SQL.readModes: follow_mode": "a row per class and lane",
    "CREATOR_SQL.readOpenIntents: follow_open_intent":
      "a row per creation in flight; finishing one deletes it",
    "CREATOR_SQL.readReleasePending: follow_release_pending":
      "an operator's read of the whole release queue; no pass runs it",
    "CREATOR_SQL.readBackoff: follow_backoff": "a row per class",
    "CANDIDATE_SQL.readColos: follow_colo": "a row per candidate colo",
    "CANDIDATE_SQL.readRegionHints: follow_region_hint":
      "a row per region hint",
    "HINT_WAIT_SQL.readWaits: follow_hint_wait":
      "at most a row per region hint",
    "HINT_WAIT_SQL.deleteEveryWait: follow_hint_wait":
      "at most a row per region hint",
    "SPARE_SQL.readSpares: follow_spare":
      "the spares each class keeps in each colo",
  },
  walkedFilters: {
    "CREATOR_SQL.readReleaseDue":
      "walks past the class's releases not yet due and those it keeps (protected, or holding a lane); the first are the class's unregistrations within one release delay, the second the configured names and the lanes' holders",
    "STANDBY_SQL.fromConfig":
      "walks the class's spares in the primary's colo, which it keeps a fixed number of",
    "STANDBY_SQL.fromHint":
      "walks the class's spares in the primary's colo, which it keeps a fixed number of",
  },
};

const APP_DATABASE: Sweep = {
  schema: "../schema/lane.sql",
  registries: { CREATOR_APP_SQL },
  tableScans: {
    "CREATOR_APP_SQL.laneHolders: follow_lane": "a row per lane",
  },
  walkedFilters: {},
};

async function sweep(input: Sweep) {
  const sqlite = new Database(":memory:");
  sqlite.run(await Bun.file(new URL(input.schema, import.meta.url)).text());
  const db = planHandle(sqlite);
  const queries: NamedQuery[] = Object.entries(input.registries).flatMap(
    ([registry, statements]) =>
      Object.entries(statements).map(([key, sql]): NamedQuery => [
        `${registry}.${key}`,
        { sql, bindCount: sqlite.prepare(sql).paramsCount },
      ]),
  );
  const names = (type: string, where: string) =>
    new Set(
      (
        sqlite
          .query(
            `SELECT name FROM sqlite_master WHERE type = '${type}' AND name NOT GLOB 'sqlite_*' ${where}`,
          )
          .all() as { name: string }[]
      ).map((row) => row.name),
    );
  const context: ScanRuleContext = {
    userTableNames: names("table", ""),
    partialIndexNames: names("index", "AND sql GLOB '* WHERE *'"),
    modeledIndexRows: new Map(),
    parentRowCounts: new Map(),
  };
  return {
    queries,
    context,
    plans: await explainAll(db, queries),
    walks: await explainIndexWalks(db, queries),
  };
}

describe.each([
  ["creator database", CREATOR_DATABASE],
  ["app database", APP_DATABASE],
] as const)("%s query plans", (_, input) => {
  // Several tables grow for the life of the environment - the ledger, the
  // release queue, the lane change log - so a statement that walks one costs
  // more on every pass. A statement may SCAN only a table whose rows the
  // listed bound holds to a working set.
  test("scans only the tables listed with their bounds", async () => {
    const { queries, context, plans } = await sweep(input);
    const scanned = queries.flatMap(([name, { sql }]) =>
      qScanFindings(name, sql, plans.get(name) ?? [], context).map(
        (finding) => `${name}: ${finding.table}`,
      ),
    );
    expect(scanned.sort()).toEqual(Object.keys(input.tableScans).sort());
  });

  // A seek bounded only above walks to the oldest row the index holds.
  test("seeks no index range bounded only above", async () => {
    const { queries, context, plans } = await sweep(input);
    expect(
      queries.flatMap(([name, { sql }]) =>
        qRangeSearchFindings(name, sql, plans.get(name) ?? [], context).map(
          (finding) => finding.detail,
        ),
      ),
    ).toEqual([]);
  });

  // SQLite builds an automatic index by reading the whole table on every
  // run, and the plan reports it as a SEARCH, which the SCAN rule passes.
  test("builds no automatic index", async () => {
    const { queries, plans } = await sweep(input);
    expect(
      queries.flatMap(([name]) =>
        (plans.get(name) ?? [])
          .filter((row) => /\bAUTOMATIC\b/.test(row.detail))
          .map((row) => `${name}: ${row.detail}`),
      ),
    ).toEqual([]);
  });

  // A seek's key bounds where a walk starts; a filter after it can still
  // pass over every entry from there. Each statement whose walk filters is
  // listed with what bounds the entries it passes over.
  test("filters after a seek only where listed with a bound", async () => {
    const { queries, walks } = await sweep(input);
    const filtered = queries.flatMap(([name]) =>
      (walks.get(name) ?? []).some((row) => (row.residual ?? []).length > 0)
        ? [name]
        : [],
    );
    expect(filtered.sort()).toEqual(Object.keys(input.walkedFilters).sort());
  });
});
