// The rule every reader judges a registered slot or spare by, at the edges of
// the verified window.
import { expect, test } from "bun:test";
import { trustedAt, trustedUntilMs } from "@curlewlabs-com/d1-follow";

const WINDOW_MS = 2 * 3_600_000;
const T0_MS = Date.UTC(2026, 10, 27, 3, 0, 0);

test("a row never verified is not trusted", () => {
  expect(trustedAt({ verifiedAtMs: null }, T0_MS, WINDOW_MS)).toBe(false);
});

// Exclusive at its end, so a reader that hands the row on with
// trustedUntilMs never names a time at which trustedAt says no.
test("a row is trusted until its window ends, and not at its end", () => {
  const row = { verifiedAtMs: T0_MS };
  const until = trustedUntilMs(T0_MS, WINDOW_MS);
  expect(until).toBe(T0_MS + WINDOW_MS);
  expect(trustedAt(row, T0_MS, WINDOW_MS)).toBe(true);
  expect(trustedAt(row, until - 1, WINDOW_MS)).toBe(true);
  expect(trustedAt(row, until, WINDOW_MS)).toBe(false);
});

// The risk this guards: a pass whose clock runs ahead of the reader's stamps a
// row in the reader's future, and a reader that trusted it would vouch for the
// row past its own now plus the window.
test("a stamp ahead of the reader's clock is not trusted until the clock reaches it", () => {
  const row = { verifiedAtMs: T0_MS + 1 };
  expect(trustedAt(row, T0_MS, WINDOW_MS)).toBe(false);
  expect(trustedAt(row, T0_MS + 1, WINDOW_MS)).toBe(true);
});

test("the verified window cannot extend to a stamp before the Unix epoch", () => {
  expect(trustedAt({ verifiedAtMs: -1 }, 1, WINDOW_MS)).toBe(false);
  expect(trustedAt({ verifiedAtMs: 0 }, 1, WINDOW_MS)).toBe(true);
});

test("trust requires the integer millisecond precision used by the registry", () => {
  expect(trustedAt({ verifiedAtMs: 0.5 }, 1, WINDOW_MS)).toBe(false);
});

test("an invalid clock or window cannot make a stale stamp trusted", () => {
  expect(
    trustedAt({ verifiedAtMs: T0_MS - 2 * WINDOW_MS }, T0_MS, Infinity),
  ).toBe(false);
  expect(trustedAt({ verifiedAtMs: T0_MS }, T0_MS + 0.5, WINDOW_MS)).toBe(
    false,
  );
});

test("the public deadline rejects overflow instead of returning rounded time", () => {
  expect(() => trustedUntilMs(2, Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
});
