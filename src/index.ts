// The package's main entry, @curlewlabs-com/d1-follow: what an app's runtime,
// its creator Worker and its operator tooling call. What a test needs to seed
// the creator's database is the testing entry (testing.ts); nothing else is
// exported.
export { parseColo, type Colo } from "./colo";
export {
  currentObservation,
  placementOf,
  type Observation,
  type Placement,
} from "./observation";
export {
  D1_REGION_HINTS,
  PrimaryObserver,
  primaryColoOf,
  readPrimary,
  type PrimaryPlacement,
  type PrimarySighting,
} from "./primary-colo";
export {
  readTraceColo,
  SelfColoCache,
  type TraceFetch,
  type TraceReading,
  type TraceResponse,
} from "./self-colo";
export { readSlotNamed, readSlotsIn } from "./lane-target-store";
export {
  LEDGER_KIND,
  ledgerStatement,
  readLedgerKinds,
  type LedgerEntry,
  type LedgerKind,
} from "./ledger-store";
export {
  readLaneModeChanges,
  readModes,
  setMode,
  type ModeChange,
  type ModeTable,
  type SubjectKind,
} from "./mode-store";
export { readReleasePending, type PendingRelease } from "./release-store";
export { readSlots, type Slot } from "./registry-store";
export type { Mode } from "./mode-code";
export type { SqlDatabase, SqlStatement } from "./sql-database";
export { readSpares } from "./spare-store";
export { trustedAt, trustedUntilMs } from "./trust";
export {
  readLedgerHistory,
  readRegistrySnapshot,
  type LedgerHistoryEntry,
  type RegistrySnapshot,
} from "./audit-reads";
export {
  readTrustedStandby,
  type StandbyLookup,
  type TrustedStandby,
} from "./trusted-standby";
export { readPlacementClaim, type PlacementClaim } from "./slot-identity";
export {
  forwardCoolingDown,
  hintAfter,
  registryReadDue,
  ROUTE_FORWARD_COOLDOWN_MS,
  routeRequest,
  type RouteDecision,
  type RouteInput,
  type RouteSlot,
} from "./route";
export {
  runCreatorPass,
  type CreatorClass,
  type CreatorConfig,
  type CreatorPassDeps,
  type CreatorPassReport,
  type ObserveResult,
  type ReportedObject,
} from "./creator";
export {
  admit,
  handoffColo,
  LANE_CHANGED_BY,
  LANE_HANDOFF_THRESHOLD,
  nextLaneRun,
  NO_RUN,
  type Admission,
  type LaneRecord,
  type LaneRun,
} from "./lane";
export {
  takeCensus,
  type CensusInput,
  type CensusReport,
  type ListedObject,
} from "./census";
