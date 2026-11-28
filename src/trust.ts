// Whether a reader may use a registered slot or spare now: the one rule the
// creator's pass, the standby lookup and an app's routing and lane handoffs
// judge a row by. A row is trusted while its last verification is inside the
// verified window, which is the app's configuration
// (CreatorConfig.verifiedMaxAgeMs).

export function isTimeMs(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

// The stamps a row may carry and be trusted at `nowMs`: later than `afterMs`,
// and no later than `atMostMs`, which is `nowMs`. A stamp ahead of the
// reader's clock is outside the window, so a pass whose clock runs ahead
// cannot vouch for a row past `nowMs` plus the window. For a reader that
// filters in SQL.
export function trustedStamps(
  nowMs: number,
  verifiedMaxAgeMs: number,
): { readonly afterMs: number; readonly atMostMs: number } {
  // Verification times come from the pass's Unix millisecond clock. Keep the
  // epoch as the earliest eligible stamp even if the window reaches past it.
  return { afterMs: Math.max(-1, nowMs - verifiedMaxAgeMs), atMostMs: nowMs };
}

// Whether the row is trusted at `nowMs`. A row never verified is not.
export function trustedAt(
  row: { readonly verifiedAtMs: number | null },
  nowMs: number,
  verifiedMaxAgeMs: number,
): boolean {
  if (
    row.verifiedAtMs === null ||
    !isTimeMs(row.verifiedAtMs) ||
    !isTimeMs(nowMs) ||
    !isTimeMs(verifiedMaxAgeMs)
  ) {
    return false;
  }
  const { afterMs, atMostMs } = trustedStamps(nowMs, verifiedMaxAgeMs);
  return row.verifiedAtMs > afterMs && row.verifiedAtMs <= atMostMs;
}

// The exclusive end of a row's verification window. Standby callers use
// readVerifiedStandby's expiresAtMs, which also accounts for the release hold
// and the verification of a hinted base. Throws if the deadline cannot be
// represented as an exact, nonnegative integer millisecond value.
export function trustedUntilMs(
  verifiedAtMs: number,
  verifiedMaxAgeMs: number,
): number {
  const endMs = verificationWindowEndMs(verifiedAtMs, verifiedMaxAgeMs);
  if (
    !isTimeMs(verifiedAtMs) ||
    !isTimeMs(verifiedMaxAgeMs) ||
    !isTimeMs(endMs)
  ) {
    throw new RangeError(
      "verification window expiry exceeds the integer time range",
    );
  }
  return endMs;
}

// Standby can cap this by a shorter release hold before checking the result.
export function verificationWindowEndMs(
  verifiedAtMs: number,
  verifiedMaxAgeMs: number,
): number {
  return verifiedAtMs + verifiedMaxAgeMs;
}
