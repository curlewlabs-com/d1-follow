// The package's testing entry, @curlewlabs-com/d1-follow/testing: the
// creator's schema as text, and the writes a test makes to seed the creator's
// database with a registry, spares and pending releases (a mode is set with
// the main entry's setMode, as an operator sets one). An app's
// runtime, its creator Worker and its operator tooling import from the main
// entry (index.ts) instead; these writes are the creator pass's own, and
// nothing outside a test makes them.
import { RELEASE_SQL as releaseSql } from "./release-store";
import {
  promoteSpare as promoteWithStamp,
  stampSpareVerified as verifyWithStamp,
} from "./spare-store";

export { CREATOR_SCHEMA_SQL } from "./schema-text";
export { beginRelease, recordReleased } from "./release-store";
export { registerSlot } from "./registry-store";
export { registerSpare, unregisterSpare } from "./spare-store";

// A test seeding state only needs to know whether each write matched a row.
export async function promoteSpare(
  ...args: Parameters<typeof promoteWithStamp>
): Promise<boolean> {
  return (await promoteWithStamp(...args)) !== null;
}

export async function stampSpareVerified(
  ...args: Parameters<typeof verifyWithStamp>
): Promise<boolean> {
  return (await verifyWithStamp(...args)) !== null;
}

// The release statements are measured on the app's database engine because
// its row counters determine the cost of each creator pass.
export const CREATOR_SQL = {
  readReleaseDue: releaseSql.readReleaseDue,
  stampReleaseTried: releaseSql.stampReleaseTried,
} as const;
