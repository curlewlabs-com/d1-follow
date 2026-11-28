// The codes schema/creator.sql's follow_ledger.kind holds.
export const LEDGER_KIND = {
  creation_intent: 1,
  created: 2,
  name_spent: 3,
  verified: 4,
  unregistered: 5,
  release_intent: 6,
  released: 7,
  lane_changed: 8,
  seeded: 9,
  mode_changed: 10,
} as const;

export type LedgerKind = keyof typeof LEDGER_KIND;
