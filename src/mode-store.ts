// The current class and lane modes (schema/creator.sql's follow_mode).
// Mode changes go in the ledger in the same batch so a lane can read its history.
import { ledgerStatement } from "./ledger-store";
import { MODE_CODE, type Mode } from "./mode-code";
import { MODE_QUERIES } from "./queries/mode.generated";
import { requireInteger, rowDecoder, type QueryColumns } from "./row-decoder";
import {
  CreatorStoreError,
  prepareBound,
  type SqlDatabase,
} from "./sql-database";

export const MODE_SQL = {
  readModes: MODE_QUERIES.readModes.sql,
  readLaneModeChanges: MODE_QUERIES.readLaneModeChanges.sql,
  // The frozen INSERT SELECT adds a constant-row scan to the plan.
  setMode:
    "INSERT INTO follow_mode (subject_kind, subject_code, mode, changed_at_ms) VALUES (?, ?, ?, ?) ON CONFLICT (subject_kind, subject_code) DO UPDATE SET mode = excluded.mode, changed_at_ms = excluded.changed_at_ms",
} as const;

export type SubjectKind = "class" | "lane";

const SUBJECT_KIND_CODE: Readonly<Record<SubjectKind, number>> = {
  class: 1,
  lane: 2,
};

export interface ModeTable {
  // A class or lane with no row is in shadow: nothing acts until a mode
  // is set.
  modeOf(kind: SubjectKind, code: number): Mode;
}

const modeRow = rowDecoder({
  subject_kind: requireInteger,
  subject_code: requireInteger,
  mode: requireInteger,
} satisfies QueryColumns<typeof MODE_QUERIES.readModes>);

const modeChangeRow = rowDecoder({
  at_ms: requireInteger,
  mode: requireInteger,
} satisfies QueryColumns<typeof MODE_QUERIES.readLaneModeChanges>);

export async function readModes(db: SqlDatabase): Promise<ModeTable> {
  const { results } = await prepareBound(
    db,
    MODE_QUERIES.readModes.bound({}),
  ).all();
  const modes = new Map<string, Mode>();
  for (const raw of results) {
    const row = modeRow(raw);
    modes.set(
      `${row.subject_kind}:${row.subject_code}`,
      modeFromCode(row.mode),
    );
  }
  return {
    modeOf: (kind, code) =>
      modes.get(`${SUBJECT_KIND_CODE[kind]}:${code}`) ?? "shadow",
  };
}

function modeFromCode(code: number): Mode {
  if (code === MODE_CODE.act) return "act";
  if (code === MODE_CODE.shadow) return "shadow";
  throw new CreatorStoreError(`mode is not a mode code: ${code}`);
}

export interface ModeChange {
  readonly atMs: number;
  readonly mode: Mode;
}

// A lane's newest mode changes from the ledger, at most `limit`, oldest first:
// the mode table says what a lane's mode is, and only these say what it was.
// With no row, it never left shadow. The ledger keeps them for the life
// of the environment, so the caller says how far back it needs to reach; a
// caller asking what the mode was at an instant older than every row returned
// does not know, and must not read that as shadow having been proved.
export async function readLaneModeChanges(
  db: SqlDatabase,
  laneCode: number,
  limit: number,
): Promise<readonly ModeChange[]> {
  const { results } = await prepareBound(
    db,
    MODE_QUERIES.readLaneModeChanges.bound({ laneCode, limit }),
  ).all();
  return results
    .map((raw) => {
      const row = modeChangeRow(raw);
      return { atMs: row.at_ms, mode: modeFromCode(row.mode) };
    })
    .reverse();
}

// Sets a class's or lane's mode with its ledger row, in one batch.
export async function setMode(
  db: SqlDatabase,
  change: {
    readonly kind: SubjectKind;
    readonly code: number;
    readonly mode: Mode;
    readonly opId: string;
    readonly atMs: number;
    // Why, for whoever reads the ledger later.
    readonly detail?: string;
  },
): Promise<void> {
  await db.batch([
    db
      .prepare(MODE_SQL.setMode)
      .bind(
        SUBJECT_KIND_CODE[change.kind],
        change.code,
        MODE_CODE[change.mode],
        change.atMs,
      ),
    ledgerStatement(db, {
      opId: change.opId,
      atMs: change.atMs,
      kind: "mode_changed",
      ...(change.kind === "class"
        ? { classCode: change.code }
        : { laneCode: change.code }),
      mode: change.mode,
      ...(change.detail === undefined ? {} : { detail: change.detail }),
    }),
  ]);
}
