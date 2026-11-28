// SQLite plans for table-bearing statements in each database's registries.
// The gate uses the real schemas without invented statistics. Access that
// SQLite reports as a scan, bare search or post-seek filter requires a reviewed
// allowance.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  explainIndexWalks,
  parseSearchRow,
  qScanFindings,
  type NamedQuery,
  type PlanDatabase,
  type PlanRow,
  type PlanStatement,
  type ScanRuleContext,
} from "@curlewlabs-com/d1-query-plan-gate";
import { CREATOR_APP_SQL } from "./app-lane-reads";
import { AUDIT_SQL } from "./audit-reads";
import { CANDIDATE_SQL } from "./candidate-store";
import { REGISTRY_SQL } from "./registry-store";
import { LEDGER_SQL } from "./ledger-store";
import { MODE_SQL } from "./mode-store";
import { INTENT_SQL } from "./intent-store";
import { RELEASE_SQL } from "./release-store";
import { BACKOFF_SQL } from "./backoff-store";
import { NAME_COUNTER_SQL } from "./name-counter";
import { HINT_WAIT_SQL } from "./hint-wait-store";
import { LANE_TARGET_SQL } from "./lane-target-store";
import { PASS_LEASE_SQL } from "./pass-lease";
import { SLOT_IDENTITY_SQL } from "./slot-identity";
import { SPARE_SQL } from "./spare-store";
import { STANDBY_SQL } from "./trusted-standby";

// The gate's batches contain only EXPLAIN reads. Run them in order outside a
// transaction because sqlite-test-handle.ts's transactional batch hits SQLITE_BUSY.
function planHandle(sqlite: Database): PlanDatabase {
  const statement = (
    sql: string,
    values: SQLQueryBindings[],
  ): PlanStatement => ({
    bind: (...next: unknown[]) => statement(sql, next as SQLQueryBindings[]),
    all: <T>() =>
      Promise.resolve({
        results: sqlite.query<T, SQLQueryBindings[]>(sql).all(...values),
      }),
    run: () => Promise.resolve(sqlite.query(sql).run(...values)),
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
  // Match the statement, classification and full access path. The values
  // identify the data or caller bound that makes each walk acceptable.
  readonly tableScans: Readonly<Record<string, string>>;
  readonly derivedScans: Readonly<
    Record<
      string,
      { readonly plan: readonly PlanStep[]; readonly reason: string }
    >
  >;
  readonly bareSearches: Readonly<Record<string, string>>;
  readonly walkedFilters: Readonly<Record<string, string>>;
  readonly indexOrdered: readonly string[];
}

type PlanStep = readonly [parent: number | null, detail: string];

const standbyWalk =
  "SEARCH s USING INDEX follow_spare_by_class_colo (class_code=? AND colo=?): name(Eq ?), verified_at_ms(Gt ?), verified_at_ms(Le ?)";

const CREATOR_DATABASE: Sweep = {
  schema: "../schema/creator.sql",
  registries: {
    AUDIT_SQL,
    REGISTRY_SQL,
    LEDGER_SQL,
    MODE_SQL,
    INTENT_SQL,
    RELEASE_SQL,
    BACKOFF_SQL,
    NAME_COUNTER_SQL,
    CANDIDATE_SQL,
    HINT_WAIT_SQL,
    LANE_TARGET_SQL,
    PASS_LEASE_SQL,
    SLOT_IDENTITY_SQL,
    SPARE_SQL,
    STANDBY_SQL,
  },
  tableScans: {
    "REGISTRY_SQL.readSlots: follow_slot: SCAN follow_slot USING INDEX sqlite_autoindex_follow_slot_3":
      "a row per class and colo it holds a slot in",
    "MODE_SQL.readModes: follow_mode: SCAN follow_mode":
      "a row per class and lane",
    "INTENT_SQL.readOpenIntents: follow_open_intent: SCAN follow_open_intent":
      "a class with unresolved attempts opens no more (creator.ts)",
    "RELEASE_SQL.readReleasePending: follow_release_pending: SCAN follow_release_pending":
      "intentional whole-queue read for the census and operator tooling, outside the creator pass",
    "BACKOFF_SQL.readBackoff: follow_backoff: SCAN follow_backoff":
      "a row per class",
    "CANDIDATE_SQL.readColos: follow_colo: SCAN follow_colo":
      "a row per candidate colo",
    "CANDIDATE_SQL.readRegionHints: follow_region_hint: SCAN follow_region_hint":
      "a row per region hint",
    "HINT_WAIT_SQL.readWaits: follow_hint_wait: SCAN follow_hint_wait USING INDEX sqlite_autoindex_follow_hint_wait_1":
      "at most a row per region hint",
    "HINT_WAIT_SQL.deleteEveryWait: follow_hint_wait: SCAN follow_hint_wait":
      "at most a row per region hint",
    "SPARE_SQL.readSpares: follow_spare: SCAN follow_spare USING INDEX follow_spare_by_class_colo":
      "the pass enforces per-class quotas and removes spares outside the known primary colo (creator-spares.ts)",
  },
  derivedScans: {
    "LEDGER_SQL.readLedgerByObjects": {
      reason: "each ID supplied by the census gets an indexed ledger seek",
      plan: [
        [null, "SCAN requested VIRTUAL TABLE INDEX 1:"],
        [null, "CORRELATED SCALAR SUBQUERY 1"],
        [
          1,
          "SEARCH follow_ledger USING INDEX follow_ledger_by_object (object_id=?)",
        ],
      ],
    },
    "RELEASE_SQL.readReleaseDue": {
      reason:
        "an independent list expands the configured protected names and lane holders",
      plan: [
        [
          null,
          "SEARCH follow_release_pending USING INDEX follow_release_pending_due (class_code=?)",
        ],
        [null, "LIST SUBQUERY 1"],
        [1, "SCAN json_each VIRTUAL TABLE INDEX 1:"],
        [1, "CREATE BLOOM FILTER"],
      ],
    },
    "LANE_TARGET_SQL.readSlotsIn": {
      reason: "the union's two input seeks both restrict class and colo",
      plan: [
        [null, "CO-ROUTINE (subquery-2)"],
        [0, "COMPOUND QUERY"],
        [1, "LEFT-MOST SUBQUERY"],
        [
          2,
          "SEARCH follow_slot USING INDEX sqlite_autoindex_follow_slot_3 (class_code=? AND colo=?)",
        ],
        [1, "UNION ALL"],
        [
          4,
          "SEARCH follow_spare USING INDEX follow_spare_by_class_colo (class_code=? AND colo=?)",
        ],
        [null, "SCAN (subquery-2)"],
        [null, "USE TEMP B-TREE FOR ORDER BY"],
      ],
    },
  },
  bareSearches: {
    "CANDIDATE_SQL.newestColoAt: SEARCH follow_colo":
      "MAX walks the candidate colos, a row per colo",
  },
  walkedFilters: {
    "RELEASE_SQL.readReleaseDue: SEARCH follow_release_pending USING INDEX follow_release_pending_due (class_code=?): <expr>(Found), unregistered_at_ms(Gt ?)":
      "LIMIT caps returned releases. Retry order can also walk kept rows and rows still waiting out the greater of the class delay and lane settle floor (creator.ts)",
    [`STANDBY_SQL.fromConfig: ${standbyWalk}`]:
      "the class keeps a configured number of spares in the primary's colo",
    [`STANDBY_SQL.fromHint: ${standbyWalk}`]:
      "the class keeps a configured number of spares in the primary's colo",
  },
  indexOrdered: [
    "MODE_SQL.readLaneModeChanges",
    "STANDBY_SQL.fromConfig",
    "STANDBY_SQL.fromHint",
  ],
};

const APP_DATABASE: Sweep = {
  schema: "../schema/lane.sql",
  registries: { CREATOR_APP_SQL },
  tableScans: {
    "CREATOR_APP_SQL.laneHolders: follow_lane: SCAN follow_lane":
      "a row per lane",
  },
  derivedScans: {},
  bareSearches: {},
  walkedFilters: {},
  indexOrdered: ["CREATOR_APP_SQL.laneChangesAfter"],
};

// The parent links carry the scope of an access. Compare positions so a
// harmless change in SQLite's temporary node IDs needs no new allowance.
function planShape(rows: readonly PlanRow[]): readonly PlanStep[] {
  const positions = new Map(rows.map(({ id }, index) => [id, index]));
  return rows.map(({ parent, detail }) => {
    if (parent === 0) return [null, detail];
    const position = positions.get(parent);
    if (position === undefined)
      throw new Error(`missing plan parent for ${detail}`);
    return [position, detail];
  });
}

async function sweep(input: Sweep) {
  using sqlite = new Database(":memory:");
  sqlite.run(await Bun.file(new URL(input.schema, import.meta.url)).text());
  const queries: NamedQuery[] = Object.entries(input.registries).flatMap(
    ([registry, statements]) =>
      Object.entries(statements).map(([key, sql]): NamedQuery => [
        `${registry}.${key}`,
        { sql, bindCount: sqlite.prepare(sql).paramsCount },
      ]),
  );
  const names = (sql: string) =>
    new Set(
      sqlite
        .query<{ name: string }, []>(sql)
        .all()
        .map((row) => row.name),
    );
  const context: ScanRuleContext = {
    userTableNames: names(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
    ),
    partialIndexNames: names(
      "SELECT il.name FROM sqlite_schema AS tbl JOIN pragma_index_list(tbl.name) AS il WHERE tbl.type = 'table' AND il.partial = 1",
    ),
    modeledIndexRows: new Map(),
    parentRowCounts: new Map(),
  };
  return {
    queries,
    context,
    plans: await explainIndexWalks(planHandle(sqlite), queries),
  };
}

describe.each([
  ["creator database", CREATOR_DATABASE],
  ["app database", APP_DATABASE],
] as const)("%s query plans", (_, input) => {
  test("scans only the access paths listed with their bounds", async () => {
    const { queries, context, plans } = await sweep(input);
    const scanned: string[] = [];
    const unattributed = new Set<string>();
    for (const [name, { sql }] of queries) {
      for (const row of plans.get(name) ?? []) {
        if (!row.detail.startsWith("SCAN ")) continue;
        const [finding] = qScanFindings(name, sql, [row], context);
        // SQL attribution can miss a schema-qualified table or alias. Every
        // unattributed SCAN therefore needs its reviewed plan, including the
        // work feeding a derived table and the scope of a virtual-table read.
        if (finding === undefined) {
          unattributed.add(name);
          continue;
        }
        const access =
          finding.rule === "no-scan-on-user-tables"
            ? finding.table
            : `${finding.rule} ${finding.table} using ${finding.index}`;
        scanned.push(`${name}: ${access}: ${row.detail}`);
      }
    }
    expect(scanned.sort()).toEqual(Object.keys(input.tableScans).sort());
    expect([...unattributed].sort()).toEqual(
      Object.keys(input.derivedScans).sort(),
    );
    for (const [name, { plan, reason }] of Object.entries(input.derivedScans)) {
      expect(planShape(plans.get(name) ?? []), `${name}: ${reason}`).toEqual(
        plan,
      );
    }
  });

  test("seeks bounded index ranges and rejects unlisted bare searches", async () => {
    const { plans } = await sweep(input);
    const unbounded: string[] = [];
    const bare: string[] = [];
    for (const [name, rows] of plans) {
      for (const { detail } of rows) {
        // Read compiled plans for writes too, since a write can hide a read
        // subquery seeking to the old end of an index.
        const search = parseSearchRow(detail);
        if (search === undefined) continue;
        if (search.method === undefined) bare.push(`${name}: ${detail}`);
        const terms = search.terms ?? [];
        if (
          terms.some(({ op }) => op === "<" || op === "<=") &&
          !terms.some(({ op }) => op === ">" || op === ">=")
        ) {
          unbounded.push(`${name}: ${detail}`);
        }
      }
    }
    expect(unbounded).toEqual([]);
    expect(bare.sort()).toEqual(Object.keys(input.bareSearches).sort());
  });

  // Sorting can consume the matching range before the LIMIT takes effect,
  // even if SQLite uses the same index seek.
  test("keeps bounded reads in index order", async () => {
    const { plans } = await sweep(input);
    for (const name of input.indexOrdered) {
      const sorts = plans
        .get(name)
        ?.filter(({ detail }) => detail.includes("TEMP B-TREE"));
      expect(sorts, name).toEqual([]);
    }
  });

  // An automatic index reads the table to build the index on every run, even
  // when the plan labels the eventual access as a SEARCH.
  test("builds no automatic index", async () => {
    const { plans } = await sweep(input);
    expect(
      [...plans].flatMap(([name, rows]) =>
        rows
          .filter(({ detail }) => /\bAUTOMATIC\b/.test(detail))
          .map(({ detail }) => `${name}: ${detail}`),
      ),
    ).toEqual([]);
  });

  test("filters after a seek only where listed with a bound", async () => {
    const { plans } = await sweep(input);
    const filtered = [...plans].flatMap(([name, rows]) =>
      rows.flatMap(({ detail, residual }) =>
        residual?.length ? [`${name}: ${detail}: ${residual.join(", ")}`] : [],
      ),
    );
    expect(filtered.sort()).toEqual(Object.keys(input.walkedFilters).sort());
  });
});
