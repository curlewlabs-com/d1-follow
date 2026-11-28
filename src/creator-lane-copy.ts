// Copies the app's lane change log into the creator's ledger. The ledger
// keeps the watermark so a pass resumes from the last recorded sequence.
import { readLaneChangesAfter } from "./app-lane-reads";
import type { CreatorPassState } from "./creator-pass-state";
import { lastCopiedLaneSeq, recordLaneChange } from "./creator-store";

// The most change-log rows copied per lane per pass. A handoff happens at most
// once per threshold, so a pass that finds more is catching up after an outage
// and finishes over the following passes.
const LANE_CHANGES_PER_PASS = 100;

export async function copyLaneChanges(pass: CreatorPassState): Promise<void> {
  const { deps, hold, report } = pass;
  const { config, db } = deps;
  for (const laneCode of config.laneCodes) {
    await hold();
    const after = (await lastCopiedLaneSeq(db, laneCode)) ?? 0;
    const changes = await readLaneChangesAfter(
      deps.appDb,
      laneCode,
      after,
      LANE_CHANGES_PER_PASS,
    );
    for (const change of changes) {
      await recordLaneChange(db, {
        opId: deps.newOpId(),
        laneCode,
        seq: change.seq,
        fromHolder: change.fromHolder,
        toHolder: change.toHolder,
        changedAtMs: change.changedAtMs,
        changedBy: change.changedBy,
      });
      report.laneChangesCopied++;
    }
  }
}
