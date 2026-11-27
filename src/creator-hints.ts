// When a pass probes through each region hint for every class (README
// sec."Pacing the probes"): read from the region hint's wait
// (hint-wait-store.ts) and the cap, CreatorConfig.maxBackoffMs. A region hint
// with no wait, or one whose wait has passed, is in its round; a round that
// taught nothing doubles the wait, from a single skipped pass up to the cap.
import type { HintWait } from "./hint-wait-store";
import { passReading, type PassClock } from "./pass-clock";

export interface HintPacing {
  // True when the pass's probes through the region hint are a round.
  readonly round: boolean;
  // Why, for the pass's log: no wait; an invalid wait, dropped; a wait that
  // has passed; one still running.
  readonly reason: "none" | "invalid" | "due" | "waiting";
  // The wait the next one doubles, when it is valid.
  readonly waitMs: number | null;
  // While the region hint waits, the earliest start of a pass that is its
  // round.
  readonly dueAtMs: number | null;
}

// A cap paces nothing when even a wait of the whole cap would end by the next
// pass, as the pass reads a threshold: at most a pass and a half.
function pacesNothing(at: PassClock): boolean {
  return passReading(at.capMs, at.passIntervalMs) <= at.passIntervalMs;
}

// What `wait` makes of the region hint in the pass that began at
// `at.passStartMs`. A wait longer than the cap, or due further ahead than its
// own length, is a cap since lowered, a clock that ran backward or a hand edit;
// keeping it could hold the probes back for as long as it says, so it is
// invalid and dropped. So is a wait set before `learnedAtMs`, when the newest
// candidate colo joined: the round that set it did not know of that colo, as
// when a pass with every class in shadow, or an older build, added the colo and
// ended no wait. Under a cap that paces nothing every pass is a round.
export function paceHint(
  wait: HintWait | undefined,
  at: PassClock,
  learnedAtMs: number | null,
): HintPacing {
  if (wait === undefined) {
    return { round: true, reason: "none", waitMs: null, dueAtMs: null };
  }
  if (
    wait.waitMs > at.capMs ||
    wait.dueAtMs - at.passStartMs > wait.waitMs ||
    (learnedAtMs !== null && wait.dueAtMs - wait.waitMs < learnedAtMs)
  ) {
    return { round: true, reason: "invalid", waitMs: null, dueAtMs: null };
  }
  if (pacesNothing(at)) {
    return { round: true, reason: "due", waitMs: null, dueAtMs: null };
  }
  const dueAtMs = passReading(wait.dueAtMs, at.passIntervalMs);
  return at.passStartMs >= dueAtMs
    ? { round: true, reason: "due", waitMs: wait.waitMs, dueAtMs: null }
    : { round: false, reason: "waiting", waitMs: wait.waitMs, dueAtMs };
}

// The wait a round that taught nothing sets: twice the one it doubles, or two
// passes for a region hint that had none, so the first wait skips a single
// pass; at most the cap. Null under a cap that paces nothing, so no wait is
// written.
export function nextHintWait(
  regionHint: string,
  pacing: HintPacing,
  at: PassClock,
): HintWait | null {
  if (pacesNothing(at)) return null;
  // Whole milliseconds, as the table holds them, whatever the cap.
  const waitMs = Math.floor(
    Math.min(2 * (pacing.waitMs ?? at.passIntervalMs), at.capMs),
  );
  return { regionHint, waitMs, dueAtMs: at.passStartMs + waitMs };
}
