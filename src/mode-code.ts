// The mode values stored in the current mode table and its ledger history.
// Both readers and writers share the codes so replay keeps the same meaning.

export type Mode = "shadow" | "act";

export const MODE_CODE: Readonly<Record<Mode, number>> = { shadow: 1, act: 2 };
