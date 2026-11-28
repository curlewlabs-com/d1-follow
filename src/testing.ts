// The package's testing entry, @curlewlabs-com/d1-follow/testing: the
// creator's schema as text, and the writes a test makes to seed the creator's
// database with a registry, spares and pending releases (a mode is set with
// the main entry's setMode, as an operator sets one). An app's
// runtime, its creator Worker and its operator tooling import from the main
// entry (index.ts) instead; these writes are the creator pass's own, and
// nothing outside a test makes them.
import { CREATOR_SQL as creatorSql } from "./creator-store";

export { CREATOR_SCHEMA_SQL } from "./schema-text";
export { beginRelease, recordReleased, registerSlot } from "./creator-store";
export {
  promoteSpare,
  registerSpare,
  stampSpareVerified,
  unregisterSpare,
} from "./spare-store";

// The release statements are measured on the app's database engine because
// its row counters determine the cost of each creator pass.
export const CREATOR_SQL = {
  readReleaseDue: creatorSql.readReleaseDue,
  stampReleaseAttempt: creatorSql.stampReleaseAttempt,
} as const;
