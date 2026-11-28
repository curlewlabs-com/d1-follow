// Read-only standby discovery for a single request. The creator's spare table
// supplies the destination. A routing hint also needs a registered
// base, so a stale routing hint cannot authorize a retry after its slot is gone.
import type { Colo } from "./colo";
import { STANDBY_QUERIES } from "./queries/standby.generated";
import {
  requireInteger,
  requireText,
  rowDecoder,
  type QueryColumns,
} from "./row-decoder";
import { prepareBound, type SqlDatabase } from "./sql-database";
import { isTimeMs, trustedStamps, verificationWindowEndMs } from "./trust";

export interface StandbyLookup {
  readonly classCode: number;
  readonly primaryColo: Colo;
  readonly calledName: string;
  // The issuer loads this from its own configuration, independently of the edge.
  readonly configuredServingName: string;
  readonly nowMs: number;
  readonly verifiedMaxAgeMs: number;
  readonly releaseAfterMs: number;
}

export interface TrustedStandby {
  readonly name: string;
  // Exclusive on receipt and at use. The app applies its own clock-skew margin.
  readonly expiresAtMs: number;
}

// Standby discovery runs on the request path. The plan sweep checks both
// lookups to catch a change that adds a table walk on that path.
export const STANDBY_SQL = {
  fromConfig: STANDBY_QUERIES.fromConfig.sql,
  fromHint: STANDBY_QUERIES.fromHint.sql,
} as const;

const standbyColumns = {
  verified: requireInteger,
  spare_verified: requireInteger,
  name: requireText,
} satisfies QueryColumns<typeof STANDBY_QUERIES.fromConfig>;
const { name: standbyName, ...standbyStamps } =
  standbyColumns satisfies QueryColumns<
    typeof STANDBY_QUERIES.fromHint,
    typeof standbyColumns
  >;
const standbyStampRow = rowDecoder(standbyStamps);
const standbyNameRow = rowDecoder({ name: standbyName });

export async function readTrustedStandby(
  db: SqlDatabase,
  input: StandbyLookup,
): Promise<TrustedStandby | null> {
  const { nowMs, verifiedMaxAgeMs, releaseAfterMs, calledName } = input;
  if (![nowMs, verifiedMaxAgeMs, releaseAfterMs].every(isTimeMs)) {
    throw new RangeError("standby lookup requires nonnegative integer times");
  }
  if (!calledName || !verifiedMaxAgeMs || !releaseAfterMs) return null;

  const { afterMs: baseAfterMs } = trustedStamps(nowMs, verifiedMaxAgeMs);
  // An unregister can commit after this read with an earlier decision time.
  // Its release hold covers the spare's verification, never a later lookup.
  const spare = trustedStamps(
    nowMs,
    Math.min(verifiedMaxAgeMs, releaseAfterMs),
  );
  const slots = {
    classCode: input.classCode,
    primaryColo: input.primaryColo,
    calledName,
    spareAfterMs: spare.afterMs,
    atMostMs: spare.atMostMs,
  };
  const query =
    calledName === input.configuredServingName
      ? STANDBY_QUERIES.fromConfig.bound(slots)
      : STANDBY_QUERIES.fromHint.bound({
          baseAfterMs,
          ...slots,
        });
  const {
    results: [row],
  } = await prepareBound(db, query).all();
  if (row === undefined) return null;

  const { verified, spare_verified: spareVerified } = standbyStampRow(row);
  const expiresAtMs = Math.min(
    verificationWindowEndMs(verified, verifiedMaxAgeMs),
    spareVerified + releaseAfterMs,
  );
  if (!Number.isSafeInteger(expiresAtMs)) {
    throw new RangeError("standby expiry exceeds the integer time range");
  }
  return { name: standbyNameRow(row).name, expiresAtMs };
}
