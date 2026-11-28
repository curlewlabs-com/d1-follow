// Resolves interrupted creation intents before the pass can open new ones.
// An unresolved intent blocks its class from making more, and resolution
// draws from the same budget as attempts at the primary's gap.
import type { Colo } from "./colo";
import { creationRole, keepCreation, spendCreation } from "./creator-create";
import type { CreatorPassState } from "./creator-pass-state";
import { mayEmpty } from "./creator-release";
import { readOpenIntents } from "./creator-store";
import { LeaseLost } from "./pass-lease";

export async function resolveOpenIntents(
  pass: CreatorPassState,
): Promise<void> {
  const {
    budget,
    call,
    classOf,
    fail,
    fence,
    hold,
    modes,
    passStartMs,
    report,
    unresolved,
  } = pass;
  const { db, log } = pass.deps;
  const { deadline } = fence;

  // Resolve open intents from earlier passes, by asking
  // the name where it is now. Read whole: only creation opens an intent, and
  // only in a pass that left none of the class's earlier intents unresolved,
  // so no class has more open than one pass's probes and attempts.
  for (const intent of await readOpenIntents(db, passStartMs)) {
    const cls = classOf.get(intent.classCode);
    if (cls === undefined) {
      continue;
    }
    if (modes.modeOf("class", cls.code) !== "act") {
      // Resolving acts on the object, so a class back in shadow leaves
      // its intents open until it acts again.
      unresolved.add(cls.code);
      report.wouldRelease.push(intent.name);
      log(`[follow] ${cls.label} shadow - would resolve ${intent.name}`);
      continue;
    }
    const left = budget.get(cls.code) ?? 0;
    if (left === 0) {
      unresolved.add(cls.code);
      continue;
    }
    budget.set(cls.code, left - 1);
    await hold();
    let colo: Colo | null;
    try {
      colo = (await call(() => cls.observe(intent.name, null))).colo;
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      unresolved.add(cls.code);
      fail(`resolve ${intent.name}`, error);
      continue;
    }
    try {
      const role = creationRole(pass, cls, colo);
      if (colo !== null && role !== null) {
        await keepCreation(pass, cls, intent.name, colo, intent.opId, role);
      } else if (await mayEmpty(pass, intent.name)) {
        // An interrupted pass may have placed it before its answer was lost;
        // emptying an object that holds nothing is harmless.
        await call(() => cls.release(intent.name, deadline()));
        await spendCreation(pass, cls, intent.name, colo, intent.opId);
      } else {
        // Refused: the intent stays open, and the class makes no new ones
        // until it resolves, as for any open intent this pass cannot resolve.
        unresolved.add(cls.code);
      }
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      unresolved.add(cls.code);
      fail(`resolve ${intent.name}`, error);
    }
  }
}
