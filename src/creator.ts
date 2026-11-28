// Runs the creator's pass under its lease (README sec."The creator: making
// and keeping slots"). The app supplies the object calls and databases. The
// lease fences calls that act, and the step order keeps the pass's observations
// and recorded outcomes available to the decisions that follow them.
import type { Colo } from "./colo";
import { PassCandidates, syncRegionHints } from "./creator-candidates";
import { createSlots } from "./creator-create";
import { reportGaps } from "./creator-gaps";
import { copyLaneChanges } from "./creator-lane-copy";
import {
  emptyReport,
  type CreatorPassState,
  type MutableCreatorPassReport,
  type PassFence,
} from "./creator-pass-state";
import { releaseDueObjects } from "./creator-release";
import { resolveOpenIntents } from "./creator-resolve";
import { observeSlots } from "./creator-slots";
import { observeSpares, settleSpares } from "./creator-spares";
import { readModes } from "./mode-store";
import { claimPass, LeaseLost, releasePass, renewPass } from "./pass-lease";
import { readPrimary, type PrimaryPlacement } from "./primary-colo";
import { readSlots, type Slot } from "./registry-store";
import type { SqlDatabase } from "./sql-database";

// What the creator needs from one of the app's object classes.
export interface CreatorClass {
  // The class's code in the registry and the ledger, assigned by the app.
  readonly code: number;
  // How the class appears in log lines.
  readonly label: string;
  // How long an object stays out of the registry before it may be released:
  // a day for a stateless class, whose callers may still hold its name in a
  // cache, and none for a lane's class, whose callers follow the lane record.
  // The creator never releases sooner than LANE_HANDOFF_SETTLE_MS (lane.ts),
  // whatever this says.
  readonly releaseAfterMs: number;
  // The class's next number as the name of an object born through
  // `regionHint`, with a prefix no other class uses.
  readonly nameOf: (number: number, regionHint: string) => string;
  // The object id the namespace computes from a name.
  readonly objectIdOf: (name: string) => string;
  // How many spares the class keeps beside its base slot in the primary's
  // colo (README sec."Spare slots in a table of their own").
  readonly spares: number;
  // The app's observe call on a name, which never changes the object. With a
  // region hint, a name that does not exist yet is born through it. Resolves what the
  // object answered; rejects when the call itself failed.
  readonly observe: (
    name: string,
    hint: string | null,
  ) => Promise<ObserveResult>;
  // Has the object write its placement marker for `colo`, so it does not
  // cease once idle. Rejects when the object refused or the call failed.
  //
  // This call, markInPlace and release each carry `deadlineMs`, and the
  // object must refuse the call once its own clock reads past it. The pass
  // checks its lease after every call, but cannot undo a call that takes
  // effect after the lease lapsed and another pass took over; the deadline
  // ends inside the lease, so a late call is refused instead of undoing the
  // newer pass's work.
  readonly place: (
    name: string,
    colo: Colo,
    deadlineMs: number,
  ) => Promise<void>;
  // Has the object write its placement marker for the colo it answers from
  // now, and resolves what it then answers; it never empties the object. The
  // mark took only when the answer's marker names the colo it answered from.
  // Rejects when the call failed, as it does against an older build.
  readonly markInPlace: (
    name: string,
    deadlineMs: number,
  ) => Promise<ObserveResult>;
  // Has the object clear the storage the placement protocol owns, and only
  // that: storage the app keeps on the object for itself stays. Rejects when
  // it refused or failed. The pass calls it no sooner than
  // LANE_HANDOFF_SETTLE_MS after unregistering, so a handoff still committing
  // lands before its holder check; one that can commit later than that needs
  // the app to exclude handoffs through this call (README sec."Release").
  readonly release: (name: string, deadlineMs: number) => Promise<void>;
}

// An object's answer to an observe call.
export interface ObserveResult {
  // The colo it answered from, or null when it could not say.
  readonly colo: Colo | null;
  // The colo its placement marker was written for, or null when it holds none,
  // as a new or emptied object does.
  readonly markedColo: Colo | null;
}

export interface CreatorConfig {
  readonly classes: readonly CreatorClass[];
  // The app's own region hint, which the pass probes through in its rounds. A
  // region hint for each region the app's primary is later seen in joins it
  // and stays.
  readonly regionHint: string;
  // Each class's budget beyond its probes, shared between resolving open intents
  // and making attempts at the gap in the primary's colo.
  // Releases take the same bound. The cost bound is sized from it.
  readonly budgetPerClassPerPass: number;
  // The time between passes, the creator's cron period.
  readonly passIntervalMs: number;
  // The cap on the creator's pacing (README sec."Pacing the attempts" and
  // sec."Pacing the probes"): the longest a class waits between passes that
  // attempt the primary's gap, and the longest wait between rounds of probes
  // through a region hint.
  readonly maxBackoffMs: number;
  // The verified window: a slot or a spare is trusted while its last
  // verification is inside it (trust.ts), and one that cannot answer for
  // longer leaves its table.
  readonly verifiedMaxAgeMs: number;
  // Names the creator's own passes never release, whatever the registry says,
  // such as each deployment's default holder. It scopes the creator's
  // automatic actions only; whether an operator may retire one is the app's
  // call at its own receivers.
  readonly protectedNames: ReadonlySet<string>;
  // The app's lanes, whose change logs are copied into the ledger and whose
  // holders are never released.
  readonly laneCodes: readonly number[];
}

export interface CreatorPassDeps {
  // The creator's own database (schema/creator.sql).
  readonly db: SqlDatabase;
  // The app's database, read only for where its primary is and for its lane
  // tables (schema/lane.sql). Its lane reads must reach the primary uncached:
  // the release step's holder check is what a handoff's settle time protects,
  // and a replica could hide a swap that has already committed.
  readonly appDb: SqlDatabase;
  readonly config: CreatorConfig;
  readonly now: () => number;
  // A fresh id for each act, grouping its intent with its outcome.
  readonly newOpId: () => string;
  readonly log: (line: string) => void;
}

// An object a pass acted on, with the colo it answered from or was registered
// in, where the act learned one: a release targets the object wherever it is,
// so a released entry has none.
export interface ReportedObject {
  readonly classCode: number;
  readonly name: string;
  readonly colo: Colo | null;
}

export interface CreatorPassReport {
  // Where the app's primary was as the pass began, or null when the pass could
  // not read it.
  readonly primary: PrimaryPlacement | null;
  // The region hints the creator holds: the app's own, and each added since.
  // Each is probed through in its rounds, so a pass may probe through fewer of
  // them (regionHintsProbed).
  readonly regionHints: readonly string[];
  // Region hints this pass added because the primary was seen in their region.
  readonly regionHintsAdded: readonly string[];
  // The region hints a class that acts probed through this pass, in
  // regionHints' order; what shadow would probe through is in its log.
  readonly regionHintsProbed: readonly string[];
  // The colos the pass judged its gaps over: every candidate colo, and the
  // primary's colo while it is no candidate.
  readonly candidateColos: readonly Colo[];
  // Colos that became candidates this pass because a creation landed there.
  readonly learnedColos: readonly Colo[];
  readonly verified: readonly string[];
  readonly unregistered: readonly ReportedObject[];
  // Slots kept where they moved to, each with its new colo.
  readonly moved: readonly ReportedObject[];
  readonly sparesVerified: readonly string[];
  // Spares marked again in their colo, after answering there without its
  // marker.
  readonly sparesRemarked: readonly string[];
  readonly sparesUnregistered: readonly ReportedObject[];
  readonly sparesCreated: readonly ReportedObject[];
  readonly sparesPromoted: readonly ReportedObject[];
  // Each class with fewer trusted spares in the primary's colo than it keeps,
  // after the pass.
  readonly spareGaps: readonly {
    readonly classCode: number;
    readonly colo: Colo;
  }[];
  // Each class's candidate colos with no trusted slot, after the pass.
  readonly gaps: readonly { readonly classCode: number; readonly colo: Colo }[];
  readonly created: readonly ReportedObject[];
  readonly spent: readonly ReportedObject[];
  readonly released: readonly ReportedObject[];
  readonly laneChangesCopied: number;
  // What shadow would have done: each class in shadow that would
  // have made a creation this pass, a probe or an attempt, and each name it
  // would have resolved or released.
  readonly wouldCreate: readonly number[];
  readonly wouldRelease: readonly string[];
  // Calls that failed; each leaves its record to a later pass.
  readonly failures: readonly string[];
  // True when another pass held the lease, so this one did nothing.
  readonly skipped: boolean;
  // True when another pass took the lease while this one ran, so this one
  // stopped before its next step; what it did before then is reported.
  readonly leaseLost: boolean;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Runs one pass under the creator's pass lease. Overlapping invocations, a slow
// pass or a cron that fires twice, would otherwise read the same gap and fill
// it twice. The lease runs half a period from each renewal, so a pass that dies
// leaves the next one free, and a pass that finishes gives it up at once. A
// running pass renews it before every step that acts, and only while it still
// holds it, and checks it again after every call to an object that acts: a pass
// that finds it taken stops before recording anything more. Observing a
// registered slot acts on nothing, so the lease is not renewed around it: the
// stamp an answer leads to never moves a slot's verification back, and taking a
// slot out of the registry renews the lease first and goes ahead only while the
// slot carries the verification the pass read. A call slower than the lease would
// otherwise still land while the next pass runs, so each call that acts
// carries a deadline inside the lease, which the object refuses once past
// (CreatorClass.place); what a refused or unanswered call began stays open in
// the ledger, for the pass holding the lease to resolve.
export async function runCreatorPass(
  deps: CreatorPassDeps,
): Promise<CreatorPassReport> {
  const holder = deps.newOpId();
  const leaseMs = deps.config.passIntervalMs / 2;
  const report = emptyReport();
  const claimedAtMs = deps.now();
  const claimed = await claimPass(deps.db, {
    holder,
    nowMs: claimedAtMs,
    leaseMs,
  });
  if (!claimed) {
    deps.log("[follow] creator pass skipped - another pass holds the lease");
    return { ...report, skipped: true };
  }
  // When the lease this pass holds lapses: set by the claim, moved by each
  // renewal.
  let leaseUntilMs = claimedAtMs + leaseMs;
  const hold = async (): Promise<void> => {
    const untilMs = deps.now() + leaseMs;
    const held = await renewPass(deps.db, { holder, untilMs });
    if (!held) {
      throw new LeaseLost();
    }
    leaseUntilMs = untilMs;
  };
  // A tenth of the lease before it lapses, which leaves room for the creator's
  // clock and an object's to disagree.
  const deadline = (): number => leaseUntilMs - leaseMs / 10;
  // A call that acts and fails here may still be in flight, and may land at
  // the object any time before its deadline. Giving the lease up early would
  // let the next pass resolve the same name first, and the late call would
  // then undo that pass's work. So a pass with such a call keeps the lease
  // until it lapses on its own, which is after every deadline it issued.
  // For the same reason, no path empties a name in the pass whose call to it
  // failed: the late call could land after the release and leave a marker
  // nothing records. A later pass, once the deadline has passed, empties it.
  // A registration batch that fails is held the same way: it carries no
  // deadline, but keeping the lease to its lapse lets it land before the next
  // pass resolves its name, where emptying and spending it would leave a
  // registered object with no marker.
  const unsettled = new Set<string>();
  const settled = async <T>(
    name: string,
    call: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      unsettled.add(name);
      throw error;
    }
  };
  // Each member delegates to the app's own object, so a class instance keeps
  // its prototype methods, getters and receiver.
  const fenced = deps.config.classes.map((cls): CreatorClass => ({
    get code() {
      return cls.code;
    },
    get label() {
      return cls.label;
    },
    get releaseAfterMs() {
      return cls.releaseAfterMs;
    },
    get spares() {
      return cls.spares;
    },
    nameOf: (number, regionHint) => cls.nameOf(number, regionHint),
    objectIdOf: (name) => cls.objectIdOf(name),
    observe: (name, hint) => cls.observe(name, hint),
    place: (name, colo, deadlineMs) =>
      settled(name, () => cls.place(name, colo, deadlineMs)),
    markInPlace: (name, deadlineMs) =>
      settled(name, () => cls.markInPlace(name, deadlineMs)),
    release: (name, deadlineMs) =>
      settled(name, () => cls.release(name, deadlineMs)),
  }));
  try {
    await runLeasedPass(
      { ...deps, config: { ...deps.config, classes: fenced } },
      report,
      hold,
      {
        holder,
        deadline,
        settling: (name) => unsettled.has(name),
        unsettle: (name) => unsettled.add(name),
      },
    );
  } catch (error) {
    if (!(error instanceof LeaseLost)) throw error;
    report.leaseLost = true;
    deps.log("[follow] creator pass stopped - another pass took its lease");
  } finally {
    if (unsettled.size > 0) {
      deps.log(
        "[follow] creator pass keeps its lease until it lapses - a call or registration that failed may still land",
      );
    } else {
      await releaseLease(deps, holder);
    }
  }
  return report;
}

// The lease expires on its own, so a failure to give it up only delays the
// next pass; it is logged, never allowed to replace the pass's own outcome.
async function releaseLease(
  deps: CreatorPassDeps,
  holder: string,
): Promise<void> {
  try {
    await releasePass(deps.db, { holder, nowMs: deps.now() });
  } catch (error) {
    deps.log(`[follow] failed - give up the pass lease: ${message(error)}`);
  }
}

async function runLeasedPass(
  deps: CreatorPassDeps,
  report: MutableCreatorPassReport,
  hold: () => Promise<void>,
  fence: PassFence,
): Promise<void> {
  const pass = await observePassState(deps, report, hold, fence);
  await resolveOpenIntents(pass);
  await createSlots(pass);
  await releaseDueObjects(pass);
  await copyLaneChanges(pass);
  reportGaps(pass);
}

// The remaining steps share the observed registry and the occupied spares;
// reading them again would lose the pass's own changes and stamp uncertainty.
async function observePassState(
  deps: CreatorPassDeps,
  report: MutableCreatorPassReport,
  hold: () => Promise<void>,
  fence: PassFence,
): Promise<CreatorPassState> {
  const { deadline } = fence;
  const { db, config, log } = deps;
  const passStartMs = deps.now();
  const modes = await readModes(db);
  // A failed call leaves its record for a later pass; it is logged as it
  // happens, so a failure is never only a line in a report nobody reads.
  const fail = (line: string): void => {
    report.failures.push(line);
    log(`[follow] failed - ${line}`);
  };
  const primary = await readPrimary(deps.appDb, fail);
  report.primary = primary;
  const regionHints = await syncRegionHints({
    db,
    appHint: config.regionHint,
    primary,
    atMs: deps.now(),
    log,
    report,
  });
  const classOf = new Map(config.classes.map((c) => [c.code, c]));
  // A class that gained or lost a slot this pass starts its backoff over.
  const changed = new Set<number>();

  // Every call to an object that acts goes through here: a creation, a
  // placement, a release, and the observe that resolves an open intent, whose
  // answer the pass acts on. A call can outlast the lease, and another pass
  // may hold it by the time the call answers or fails, so the lease is
  // checked again either way before anything about the call is logged or
  // written; a lost lease outranks the call's own failure.
  const call = async <T>(act: () => Promise<T>): Promise<T> => {
    try {
      return await act();
    } finally {
      await hold();
    }
  };

  // The registry, read once. The pass applies its own stamps, registrations
  // and unregistrations to this copy rather than reading it again, so a slot
  // registered from outside the creator while the pass runs is the next
  // pass's to see.
  const registry = new Map<string, Slot>();
  for (const slot of await readSlots(db)) {
    registry.set(slot.name, slot);
  }
  // A write that misses can disprove a stamp without revealing its replacement.
  // Keep the row for occupancy, but use it for coverage only after a write
  // supplies the persisted stamp again.
  const unconfirmedStamps = new Set<string>();

  const candidates = await PassCandidates.load(
    db,
    fence.holder,
    [...registry.values()].map((s) => s.colo),
    passStartMs,
    log,
  );

  const slots = await observeSlots({
    db,
    classOf,
    registry,
    unconfirmedStamps,
    verifiedMaxAgeMs: config.verifiedMaxAgeMs,
    isCandidate: (colo) => candidates.has(colo),
    acts: (classCode) => modes.modeOf("class", classCode) === "act",
    now: deps.now,
    newOpId: deps.newOpId,
    hold,
    deadline,
    fail,
    log,
  });
  report.verified.push(...slots.verified);
  report.unregistered.push(...slots.unregistered);
  report.moved.push(...slots.moved);
  for (const code of slots.changed) changed.add(code);

  const spares = await observeSpares({
    db,
    classOf,
    unconfirmedStamps,
    verifiedMaxAgeMs: config.verifiedMaxAgeMs,
    acts: (classCode) => modes.modeOf("class", classCode) === "act",
    now: deps.now,
    newOpId: deps.newOpId,
    hold,
    deadline,
    fail,
    log,
  });
  report.sparesVerified.push(...spares.verified);
  report.sparesRemarked.push(...spares.remarked);
  report.sparesUnregistered.push(...spares.unregistered);
  const placedSpares = await settleSpares({
    db,
    classOf,
    kept: spares.kept,
    registry,
    unconfirmedStamps,
    primaryColo: primary?.colo ?? null,
    now: deps.now,
    newOpId: deps.newOpId,
    hold,
    log,
  });
  report.sparesPromoted.push(...placedSpares.promoted);
  report.sparesUnregistered.push(...placedSpares.unregistered);
  const { occupied, primarySpares } = placedSpares;
  for (const p of placedSpares.promoted) changed.add(p.classCode);

  // Each class's registered colos, which creation fills around.
  const held = new Map<number, Set<Colo>>();
  for (const slot of registry.values()) {
    const colos = held.get(slot.classCode) ?? new Set<Colo>();
    colos.add(slot.colo);
    held.set(slot.classCode, colos);
  }
  // Each class's budget covers both resolving open intents and attempting the
  // primary's gap, so lost creation replies cannot raise the cost bound.
  const budget = new Map(
    config.classes.map((c) => [c.code, config.budgetPerClassPerPass]),
  );
  // A class with an intent still open after resolving starts no new one this
  // pass, so an outage that keeps intents open cannot grow their number.
  const unresolved = new Set<number>();

  return {
    deps,
    report,
    hold,
    fence,
    call,
    fail: (operation, error) => fail(`${operation}: ${message(error)}`),
    passStartMs,
    modes,
    primary,
    regionHints,
    classOf,
    registry,
    unconfirmedStamps,
    candidates,
    changed,
    held,
    occupied,
    primarySpares,
    budget,
    unresolved,
    keepRead: null,
  };
}
