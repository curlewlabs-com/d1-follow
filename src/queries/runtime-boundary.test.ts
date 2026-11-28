// Authored and frozen queries implement the same binding contract. A store
// can import the authoring module by mistake without failing its behavior test.
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("the package entries load the query contract alone", async () => {
  const result = await Bun.build({
    entrypoints: ["index.ts", "testing.ts"].map((entry) =>
      fileURLToPath(new URL("../" + entry, import.meta.url)),
    ),
    target: "browser",
    metafile: true,
  });
  if (!result.success || result.metafile === undefined) {
    throw new Error("Could not inspect the package runtime bundle");
  }

  const prefix = "node_modules/@curlewlabs-com/d1-typed-query/";
  const queryModules = Object.keys(result.metafile.inputs)
    .filter((path) => path.includes(prefix))
    .map((path) => path.slice(path.lastIndexOf(prefix) + prefix.length));
  expect(queryModules).toEqual(["src/contract.ts"]);
});
