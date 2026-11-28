// Reports final base and spare coverage. A stale or unconfirmed stamp can
// keep a registration occupied without counting it as a trusted slot.
import type { Colo } from "./colo";
import type { CreatorPassState } from "./creator-pass-state";
import type { Slot } from "./registry-store";
import { trustedAt } from "./trust";

export function reportGaps(pass: CreatorPassState): void {
  const {
    candidates,
    deps,
    primary,
    primarySpares,
    registry,
    report,
    unconfirmedStamps,
  } = pass;
  const { config, log } = deps;

  // Both gap reports use one time so an earlier stamp that expires during
  // this pass cannot make its final coverage look healthy.
  const trustedColos = new Map<number, Set<Colo>>();
  const endMs = deps.now();
  const covers = (slot: Slot): boolean =>
    !unconfirmedStamps.has(slot.name) &&
    trustedAt(slot, endMs, config.verifiedMaxAgeMs);
  for (const slot of registry.values()) {
    if (covers(slot)) {
      const colos = trustedColos.get(slot.classCode) ?? new Set<Colo>();
      colos.add(slot.colo);
      trustedColos.set(slot.classCode, colos);
    }
  }
  const ready = new Map<number, number>();
  for (const spare of primarySpares) {
    if (covers(spare)) {
      ready.set(spare.classCode, (ready.get(spare.classCode) ?? 0) + 1);
    }
  }
  const judged = candidates.judged(primary);
  report.candidateColos.push(...judged);
  for (const cls of config.classes) {
    for (const colo of judged) {
      if (!(trustedColos.get(cls.code)?.has(colo) ?? false)) {
        report.gaps.push({ classCode: cls.code, colo });
        log(`[follow] ${cls.label} gap - no trusted slot in ${colo}`);
      }
    }
    const spareCount = ready.get(cls.code) ?? 0;
    if (primary !== null && spareCount < cls.spares) {
      report.spareGaps.push({ classCode: cls.code, colo: primary.colo });
      log(
        `[follow] ${cls.label} spare gap - ${spareCount} of ${cls.spares} trusted in ${primary.colo}`,
      );
    }
  }
}
