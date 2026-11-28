// The creator's leased-pass snapshot and the report its steps build. The
// steps share the pass's copy of registrations and their verification stamps,
// so they can apply their own writes without rereading the registry mid-pass.
import type { Colo } from "./colo";
import type { CreatorClass, CreatorPassDeps, ReportedObject } from "./creator";
import type { PassCandidates } from "./creator-candidates";
import type { ModeTable } from "./mode-store";
import type { PrimaryPlacement } from "./primary-colo";
import type { Slot } from "./registry-store";

export interface PassFence {
  // Guarded writes name this lease holder.
  readonly holder: string;
  // Each call that acts on an object carries this deadline (CreatorClass.place).
  readonly deadline: () => number;
  // A call failed and may still land, so nothing may empty its object this pass.
  readonly settling: (name: string) => boolean;
  readonly unsettle: (name: string) => void;
}

export type MutableCreatorPassReport = ReturnType<typeof emptyReport>;

export interface CreatorPassState {
  readonly deps: CreatorPassDeps;
  readonly report: MutableCreatorPassReport;
  readonly fence: PassFence;
  readonly hold: () => Promise<void>;
  readonly call: <T>(act: () => Promise<T>) => Promise<T>;
  readonly fail: (operation: string, error: unknown) => void;
  readonly passStartMs: number;
  readonly modes: ModeTable;
  readonly primary: PrimaryPlacement | null;
  readonly regionHints: readonly string[];
  readonly classOf: ReadonlyMap<number, CreatorClass>;
  readonly registry: Map<string, Slot>;
  readonly unconfirmedStamps: Set<string>;
  readonly candidates: PassCandidates;
  readonly changed: Set<number>;
  readonly held: Map<number, Set<Colo>>;
  readonly occupied: Map<number, number>;
  readonly primarySpares: Slot[];
  readonly budget: Map<number, number>;
  readonly unresolved: Set<number>;
  // Cache a failed read too, so every release path sees the same outcome.
  keepRead: Promise<ReadonlySet<string>> | null;
}

export function emptyReport() {
  return {
    primary: null as PrimaryPlacement | null,
    regionHints: [] as string[],
    regionHintsAdded: [] as string[],
    regionHintsProbed: [] as string[],
    candidateColos: [] as Colo[],
    learnedColos: [] as Colo[],
    verified: [] as string[],
    unregistered: [] as ReportedObject[],
    moved: [] as ReportedObject[],
    sparesVerified: [] as string[],
    sparesRemarked: [] as string[],
    sparesUnregistered: [] as ReportedObject[],
    sparesCreated: [] as ReportedObject[],
    sparesPromoted: [] as ReportedObject[],
    spareGaps: [] as { classCode: number; colo: Colo }[],
    gaps: [] as { classCode: number; colo: Colo }[],
    created: [] as ReportedObject[],
    spent: [] as ReportedObject[],
    released: [] as ReportedObject[],
    laneChangesCopied: 0,
    wouldCreate: [] as number[],
    wouldRelease: [] as string[],
    failures: [] as string[],
    skipped: false,
    leaseLost: false,
  };
}
