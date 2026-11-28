// Creates and places slots through paced probes and budgeted attempts. Intent
// resolution uses the same keep and spend decisions so a retried placement
// updates the same pass state as a new one.
import {
  clearBackoff,
  readBackoff,
  setBackoff,
  type Backoff,
} from "./backoff-store";
import { readNewestCandidateAtMs } from "./candidate-store";
import type { Colo } from "./colo";
import type { CreatorClass, CreatorConfig } from "./creator";
import { nextHintWait, paceHint } from "./creator-hints";
import type { CreatorPassState } from "./creator-pass-state";
import {
  deleteHintWait,
  readHintWaits,
  writeHintWait,
} from "./hint-wait-store";
import { beginCreation, recordSpentName } from "./intent-store";
import { passReading } from "./pass-clock";
import { LeaseLost } from "./pass-lease";
import { registerSlot, stampVerified, type Slot } from "./registry-store";
import { registerSpare, stampSpareVerified } from "./spare-store";

// What a kept object becomes: its colo's base slot, or a spare beside the
// primary's.
type Role = "base" | "spare";

function holds(pass: CreatorPassState, classCode: number, colo: Colo): boolean {
  return pass.held.get(classCode)?.has(colo) ?? false;
}
// Occupied spares bound creation, so an unverified one is never created
// past.
function sparesShort(pass: CreatorPassState, cls: CreatorClass): boolean {
  return (pass.occupied.get(cls.code) ?? 0) < cls.spares;
}
// What an object that landed in `colo` becomes: the class's base slot where
// it has none, a spare in the primary's colo while the class is short of
// them there, and otherwise nothing, so its name is spent.
export function creationRole(
  pass: CreatorPassState,
  cls: CreatorClass,
  colo: Colo | null,
): Role | null {
  if (colo === null) return null;
  if (!holds(pass, cls.code, colo)) return "base";
  return pass.primary?.colo === colo && sparesShort(pass, cls) ? "spare" : null;
}

async function learn(pass: CreatorPassState, colo: Colo | null): Promise<void> {
  const { candidates, deps, report } = pass;
  const { log } = deps;
  if (colo !== null && (await candidates.add(colo, deps.now()))) {
    report.learnedColos.push(colo);
    log(`[follow] candidate colo ${colo} learned - a creation landed there`);
  }
}

export async function keepCreation(
  pass: CreatorPassState,
  cls: CreatorClass,
  name: string,
  colo: Colo,
  opId: string,
  role: Role,
): Promise<void> {
  const {
    call,
    changed,
    deps,
    fence,
    held,
    occupied,
    primarySpares,
    registry,
    report,
    unconfirmedStamps,
  } = pass;
  const { db, log } = deps;
  const { deadline } = fence;
  await learn(pass, colo);
  // A lease lost during the call leaves the placed object alone: emptying it
  // could undo the pass now holding the lease, which may already have kept
  // it. The intent stays open, and resolving it keeps or empties the object.
  await call(() => cls.place(name, colo, deadline()));
  const atMs = deps.now();
  const slot: Slot = {
    classCode: cls.code,
    colo,
    name,
    objectId: cls.objectIdOf(name),
    registeredAtMs: atMs,
    verifiedAtMs: null,
  };
  try {
    await (role === "base" ? registerSlot : registerSpare)(db, slot, {
      opId,
      kind: "created",
    });
  } catch (error) {
    // A batch that fails may have committed with its reply lost, or may
    // still land after a read of the row finds none, so no read now can
    // show it was refused. The object keeps its marker, and this pass
    // counts it as registered, so that no later creation this pass places a
    // second slot in its colo or a spare past the count. The next pass
    // reads the registry again: a registration that landed closed the
    // intent and is verified like any new slot, and one that did not left
    // the intent open, and resolving it keeps or empties the object. The
    // pass keeps its lease to its lapse, so that pass comes after the batch.
    fence.unsettle(name);
    if (role === "spare") {
      occupied.set(cls.code, (occupied.get(cls.code) ?? 0) + 1);
    } else {
      registry.set(name, slot);
      held.set(cls.code, (held.get(cls.code) ?? new Set<Colo>()).add(colo));
    }
    throw error;
  }
  changed.add(cls.code);
  if (role === "spare") {
    // Counted once registered, before its stamp: a stamp that fails must not
    // leave the class short in this pass's count, or the next creation would
    // register a spare beyond the count.
    occupied.set(cls.code, (occupied.get(cls.code) ?? 0) + 1);
    const verifiedAtMs = await stampSpareVerified(db, {
      name,
      colo,
      opId,
      atMs,
    });
    if (verifiedAtMs !== null) {
      unconfirmedStamps.delete(name);
      primarySpares.push({ ...slot, verifiedAtMs });
    }
    report.sparesCreated.push({ classCode: cls.code, name, colo });
    log(`[follow] ${cls.label} spare ${name} created in ${colo}`);
    return;
  }
  // Held once registered, before its stamp, as a spare is counted: a stamp
  // that fails must not leave the pass taking the colo for a gap, or a
  // later creation this pass would place a second base slot there.
  registry.set(name, slot);
  held.set(cls.code, (held.get(cls.code) ?? new Set<Colo>()).add(colo));
  const verifiedAtMs = await stampVerified(db, { name, colo, opId, atMs });
  if (verifiedAtMs !== null) {
    unconfirmedStamps.delete(name);
    registry.set(name, { ...slot, verifiedAtMs });
  }
  report.created.push({ classCode: cls.code, name, colo });
  log(`[follow] ${cls.label} slot ${name} created in ${colo}`);
}

export async function spendCreation(
  pass: CreatorPassState,
  cls: CreatorClass,
  name: string,
  colo: Colo | null,
  opId: string,
): Promise<void> {
  const { deps, report } = pass;
  const { db, log } = deps;
  await learn(pass, colo);
  await recordSpentName(db, {
    opId,
    atMs: deps.now(),
    classCode: cls.code,
    name,
    objectId: cls.objectIdOf(name),
    colo,
  });
  report.spent.push({ classCode: cls.code, name, colo });
  log(
    `[follow] ${cls.label} name ${name} spent - answered from ${colo ?? "nowhere"}`,
  );
}

export async function createSlots(pass: CreatorPassState): Promise<void> {
  const {
    budget,
    call,
    candidates,
    changed,
    deps,
    fail,
    fence,
    hold,
    modes,
    passStartMs,
    primary,
    regionHints,
    report,
    unresolved,
  } = pass;
  const { config, db, log } = deps;

  // Probe through each region hint in its round, and through every region hint
  // while the class has a gap. A probe that lands where the class
  // has no slot becomes its slot there, and one landing in a new colo is how
  // the colo is learned. Most land beside a slot the class has and are spent. A
  // class with an earlier intent this pass could not resolve makes no
  // creation, probes included, so an outage cannot grow the open intents past
  // one pass's worth; a pass's own failures do not stop its remaining
  // creations. A gap in the primary's colo also gets the attempts left in the
  // class's budget, through the region hint for the primary's region when it
  // has one. Attempts back off while they find nothing to fill there.
  const backoffs = await readBackoff(db);
  // Classes whose backoff this loop settled, so the sweep after it leaves them.
  const settled = new Set<number>();
  const clock = {
    passStartMs,
    capMs: config.maxBackoffMs,
    passIntervalMs: config.passIntervalMs,
  };
  const waits = new Map(
    (await readHintWaits(db)).map((wait) => [wait.regionHint, wait]),
  );
  const newestCandidateAtMs = await readNewestCandidateAtMs(db);
  const hintPacing = new Map(
    regionHints.map((hint) => [
      hint,
      paceHint(waits.get(hint), clock, newestCandidateAtMs),
    ]),
  );
  for (const [hint, pacing] of hintPacing) {
    if (pacing.dueAtMs !== null) {
      log(
        `[follow] region hint ${hint} waits - its next round is a pass from ${new Date(pacing.dueAtMs).toISOString()}`,
      );
    }
  }
  // Which region hints are in their round is read once, as the probes begin, so
  // every class this pass is paced alike. A colo learned during the pass
  // deletes every wait, so the next pass's rounds open for all of them.
  const inRound = (hint: string): boolean =>
    hintPacing.get(hint)?.round ?? true;
  // Each region hint a probe through it gave a usable answer: a colo, with its
  // outcome recorded. A probe left open, or one that answered with no colo,
  // counts for nothing. An answer from a colo that was no candidate added the
  // colo, which ends every wait (candidates.addedAny).
  const usable = new Set<string>();
  // Reported as each probe's call is made, so a pass that stops partway
  // reports the probes it made.
  const probed = new Set<string>();
  const reportProbed = (hint: string): void => {
    probed.add(hint);
    report.regionHintsProbed.splice(
      0,
      report.regionHintsProbed.length,
      ...regionHints.filter((h) => probed.has(h)),
    );
  };
  for (const cls of config.classes) {
    // The primary's colo is short while the class has no base slot there or
    // fewer spares than it keeps.
    const primaryGap = (): boolean =>
      primary !== null &&
      (!holds(pass, cls.code, primary.colo) || sparesShort(pass, cls));
    // Whether the class has a gap as the pass stands now: a colo the pass
    // judges with no slot of the class, or the primary's colo short. Nothing
    // about a gap is stored, so it is read again before each probe, and a
    // probe that fills the last one sends no more outside their rounds. A pass
    // that could not read the primary judges the candidate colos alone.
    const hasGap = (): boolean =>
      primaryGap() ||
      candidates.judged(primary).some((colo) => !holds(pass, cls.code, colo));
    const probes = (hint: string): boolean => inRound(hint) || hasGap();
    const backoff = backoffs.get(cls.code);
    const backoffOver =
      backoff === undefined || passStartMs >= backoff.nextAttemptAtMs;
    // Only a region hint the primary's own region names is attempted through: a
    // region that names none would leave the attempts a guess, spending them
    // for nothing and setting a backoff that would delay the next attempt.
    const primaryHint = primary?.regionHint ?? null;
    if (modes.modeOf("class", cls.code) !== "act") {
      const hints = regionHints.filter(probes);
      const dueIn =
        primary !== null &&
        primaryHint !== null &&
        backoffOver &&
        primaryGap() &&
        (budget.get(cls.code) ?? 0) > 0
          ? primary.colo
          : null;
      // A class with open intents creates nothing until they resolve, so
      // what it would create is a forecast on that, and it is not counted.
      const held = unresolved.has(cls.code);
      if (!held && (hints.length > 0 || dueIn !== null)) {
        report.wouldCreate.push(cls.code);
      }
      log(
        `[follow] ${cls.label} shadow - would ${held ? "resolve its open intents first, then " : ""}probe through ${hints.length > 0 ? hints.join(",") : "no region hint"}${dueIn === null ? "" : ` and attempt the gap in ${dueIn}`}`,
      );
      continue;
    }
    if (unresolved.has(cls.code)) {
      log(`[follow] ${cls.label} has open intents - no creation this pass`);
      continue;
    }
    // Makes one creation through `regionHint`, and resolves the colo it
    // answered from, or null when it answered with none, its answer was lost
    // or its outcome was not recorded; `dispatched` runs as the call is made.
    const createThrough = async (
      regionHint: string,
      dispatched?: () => void,
    ): Promise<Colo | null> => {
      await hold();
      const opId = deps.newOpId();
      const { name } = await beginCreation(db, {
        classCode: cls.code,
        opId,
        atMs: deps.now(),
        nameOf: (n) => cls.nameOf(n, regionHint),
        objectIdOf: (name) => cls.objectIdOf(name),
      });
      let answer: Colo | null;
      try {
        dispatched?.();
        const { colo } = await call(() => cls.observe(name, regionHint));
        const role = creationRole(pass, cls, colo);
        if (colo !== null && role !== null) {
          await keepCreation(pass, cls, name, colo, opId, role);
        } else {
          await spendCreation(pass, cls, name, colo, opId);
        }
        // Only once its outcome is recorded: a creation whose intent stays
        // open counts for nothing in its round, whatever it answered.
        answer = colo;
      } catch (error) {
        if (error instanceof LeaseLost) throw error;
        // The intent stays open for a later pass to resolve by observing.
        fail(`create ${name}`, error);
        return null;
      }
      return answer;
    };
    for (const regionHint of regionHints) {
      if (!probes(regionHint)) continue;
      const answer = await createThrough(regionHint, () => {
        reportProbed(regionHint);
      });
      if (answer !== null) usable.add(regionHint);
    }
    let attempted = false;
    if (primaryHint !== null && backoffOver) {
      const attempts = budget.get(cls.code) ?? 0;
      for (let i = 0; i < attempts && primaryGap(); i++) {
        attempted = true;
        await createThrough(primaryHint);
      }
    }
    // The backoff belongs to a gap in the primary's colo. A pass that finds the
    // class a slot there, or that gained or lost it a slot anywhere, starts it
    // over; one that could not read where the primary is leaves it as it is.
    settled.add(cls.code);
    if (changed.has(cls.code) || (primary !== null && !primaryGap())) {
      if (backoff !== undefined) {
        await clearBackoff(db, cls.code);
      }
    } else if (attempted) {
      await setBackoff(db, cls.code, nextBackoff(backoff, config, passStartMs));
    }
  }
  for (const code of changed) {
    if (!settled.has(code) && backoffs.has(code)) {
      await clearBackoff(db, code);
    }
  }

  // A round with a usable answer, every one from a colo already a candidate,
  // doubles its region hint's wait; a round with none leaves the wait as it was.
  // Probes through a region hint outside its round were made only for a gap, and are
  // no round, so they move no wait. An invalid wait is
  // dropped, in either mode. A pass that added a colo deleted every wait in
  // the batch that added it, and writes none. Each write is guarded on the
  // lease, so a pass that lost it cannot put back a wait the next pass
  // deleted.
  for (const [hint, pacing] of candidates.addedAny ? [] : hintPacing) {
    const wait =
      pacing.round && usable.has(hint)
        ? nextHintWait(hint, pacing, clock)
        : null;
    if (wait !== null) {
      if (!(await writeHintWait(db, wait, fence.holder))) throw new LeaseLost();
      log(
        `[follow] region hint ${hint}'s round taught nothing - its next round is a pass from ${new Date(passReading(wait.dueAtMs, config.passIntervalMs)).toISOString()}`,
      );
    } else if (pacing.reason === "invalid") {
      if (!(await deleteHintWait(db, hint, fence.holder))) {
        throw new LeaseLost();
      }
      log(`[follow] region hint ${hint}'s wait is invalid - deleted`);
    }
  }
  // A wait for a retired region hint would hold back its first round if the
  // app brings that region hint back.
  for (const hint of candidates.addedAny ? [] : waits.keys()) {
    if (hintPacing.has(hint)) continue;
    if (!(await deleteHintWait(db, hint, fence.holder))) throw new LeaseLost();
    log(
      `[follow] region hint ${hint}'s wait deleted - the creator no longer probes through it`,
    );
  }
}

// After a pass whose attempts at the primary's gap filled nothing, the next
// pass to attempt it waits twice as long as the last wait, from a single
// skipped pass up to the cap.
// Half a period is taken off the target so a cron that fires a little early is
// not taken for one that came too soon.
function nextBackoff(
  previous: Backoff | undefined,
  config: CreatorConfig,
  passStartMs: number,
): Backoff {
  const waitMs = Math.min(
    previous === undefined ? 2 * config.passIntervalMs : 2 * previous.waitMs,
    config.maxBackoffMs,
  );
  return {
    waitMs,
    nextAttemptAtMs: passStartMs + waitMs - config.passIntervalMs / 2,
  };
}
