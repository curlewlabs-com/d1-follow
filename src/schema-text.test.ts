// The testing entry's schema text is the file a deploy applies. The risk this
// guards: a schema change made in one and not the other, which would let an
// app's tests pass against tables its deployed database does not have.
import { expect, test } from "bun:test";
import { CREATOR_SCHEMA_SQL } from "@curlewlabs-com/d1-follow/testing";

test("the schema text is schema/creator.sql", async () => {
  expect(CREATOR_SCHEMA_SQL).toBe(
    await Bun.file(new URL("../schema/creator.sql", import.meta.url)).text(),
  );
});
