// Releases objects whose hold has elapsed. The holder check is shared with
// intent cleanup so a protected name stays protected through either path that
// can empty an object.
import { readLaneHolders } from "./app-lane-reads";
import type { CreatorPassState } from "./creator-pass-state";
import { LANE_HANDOFF_SETTLE_MS } from "./lane";
import { LeaseLost } from "./pass-lease";
import { beginRelease, readReleaseDue, recordReleased } from "./release-store";

// The names no release may empty: the app's protected names and each lane's
// holder. Read once a pass, when the first release needs it, and shared by
// every path that empties an object, so a cleanup obeys the same list as the
// release step. A read that fails refuses the cleanups that asked and fails
// the release step as it always has.
function keepNames(pass: CreatorPassState): Promise<ReadonlySet<string>> {
  const { appDb, config } = pass.deps;
  return (pass.keepRead ??= readLaneHolders(appDb).then(
    (holders) => new Set([...config.protectedNames, ...holders]),
  ));
}

// Whether a cleanup may empty `name`, logging why not when it may not.
export async function mayEmpty(
  pass: CreatorPassState,
  name: string,
): Promise<boolean> {
  const { fail, fence } = pass;
  const { log } = pass.deps;
  let keep: ReadonlySet<string>;
  try {
    keep = await keepNames(pass);
  } catch (error) {
    fail(`read the names to keep before emptying ${name}`, error);
    return false;
  }
  if (keep.has(name)) {
    log(`[follow] ${name} is protected or holds a lane - not emptied`);
    return false;
  }
  if (fence.settling(name)) {
    log(
      `[follow] ${name} has a call this pass that failed and may still land - not emptied this pass`,
    );
    return false;
  }
  return true;
}

export async function releaseDueObjects(pass: CreatorPassState): Promise<void> {
  const { call, deps, fail, fence, hold, modes, passStartMs, report } = pass;
  const { config, db, log } = deps;
  const { deadline } = fence;

  // Release what has been out of the registry long enough and holds no lane.
  // Each class's result batch is capped at its release budget, which also
  // bounds the release calls and ledger writes.
  const keepList = [...(await keepNames(pass))];
  for (const cls of config.classes) {
    const due = await readReleaseDue(db, {
      classCode: cls.code,
      unregisteredByMs:
        passStartMs - Math.max(cls.releaseAfterMs, LANE_HANDOFF_SETTLE_MS),
      keep: keepList,
      limit: config.budgetPerClassPerPass,
    });
    for (const pending of due) {
      if (modes.modeOf("class", cls.code) !== "act") {
        report.wouldRelease.push(pending.name);
        log(`[follow] ${cls.label} shadow - would release ${pending.name}`);
        continue;
      }
      // Waiting in the release queue, but a call to it failed this pass and
      // may still land (CreatorClass.place), so a later pass releases it.
      if (fence.settling(pending.name)) {
        log(
          `[follow] ${cls.label} ${pending.name} has a call this pass that failed and may still land - released by a later pass`,
        );
        continue;
      }
      await hold();
      const opId = deps.newOpId();
      await beginRelease(db, { ...pending, opId, atMs: deps.now() });
      // A lease lost during the call leaves the release unrecorded; the pass
      // now holding the lease releases it again, harmlessly, and records it.
      try {
        await call(() => cls.release(pending.name, deadline()));
      } catch (error) {
        if (error instanceof LeaseLost) throw error;
        // The release's intent stands; a later pass tries again.
        fail(`release ${pending.name}`, error);
        continue;
      }
      await recordReleased(db, { ...pending, opId, atMs: deps.now() });
      report.released.push({
        classCode: cls.code,
        name: pending.name,
        colo: null,
      });
      log(`[follow] ${cls.label} released ${pending.name}`);
    }
  }
}
