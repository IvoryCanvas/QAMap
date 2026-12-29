import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sharedTestEntry } from "../dist/qa-brief-entry.js";
import { buildQaBrief } from "../dist/qa-brief.js";
import { generateQaDraft } from "../dist/qa.js";
import { materializeFixtureRepo } from "../scripts/lib/fixture-repo.mjs";

function snapshot(files) {
  return {
    read: async file => files[file]?.split("\n"),
    size: async file => Object.hasOwn(files, file) ? Buffer.byteLength(files[file]) : NaN,
  };
}

test("a comparison favors one direct named import with only type dependencies", async () => {
  const files = value => snapshot({
    "a.mjs": `import { scale } from './scale.mjs'; export function count() { return scale(${value}); }`,
    "scale.mjs": "export const scale = n => 2 * n;",
    "b.ts": `import type { Input } from "unavailable";
      import { type Output } from "./model";
      const local = (n: Input): Output => n + ${value};
      export { local as adjust };`,
  });
  const entry = await sharedTestEntry(["a.mjs", "b.ts"], files(1), files(2));
  assert.match(entry, /import \{ adjust \} from '\.\/b\.ts'/);
  assert.doesNotMatch(entry, /count|local|unavailable/);
  assert.match(await sharedTestEntry(["a.mjs"], files(1), files(2)), /import \{ count \} from '\.\/a\.mjs'/);
});

test("both snapshots must expose a local function and have direct value imports available", async () => {
  const valid = "export const adjust = n => n + 1;";
  const source = text => snapshot({ "x.ts": text });
  for (const other of [
    undefined, valid, "const adjust = () => 0;", "export const adjust = 1;",
    "export type adjust = number;", "export default function adjust() {}",
    "declare function adjust(): void; export { adjust };",
    "const adjust = () => 0; export type { adjust };",
    "export { adjust } from './other.ts';", "export function adjust( {",
    "// export function adjust() {}", "const label = 'export function adjust() {}';",
    ...["import 'external';", "import { compute } from './missing.ts';", "import './helper';",
      "import '../escape.js';", "import './file.js?raw';", "require('external');", "import(path);"]
      .map(prefix => prefix + "export function adjust() {}"),
  ]) {
    const invalid = other === undefined ? snapshot({}) : source(other);
    for (const pair of [[invalid, source(valid)], [source(valid), invalid]]) {
      assert.equal(await sharedTestEntry(["x.ts"], ...pair), "", String(other));
    }
  }
  for (const name of ["class", "await", "eval", "arguments"]) {
    const alias = n => source(`const local = () => ${n}; export { local as ${name} };`);
    assert.equal(await sharedTestEntry(["x.ts"], alias(1), alias(2)), "");
  }
  const unsafe = ["a'bad.ts", "x\nforged.js", "file.d.ts", "../outside.ts", "/outside.ts"];
  assert.equal(await sharedTestEntry(unsafe, snapshot(Object.fromEntries(unsafe.map(file => [file, valid]))),
    snapshot(Object.fromEntries(unsafe.map(file => [file, "export function adjust() {}"])))), "");
});

test("a failed blob lookup does not hide another module's shared export", async () => {
  const files = n => ({
    ...snapshot({ "good.js": `export function adjust() { return ${n}; }` }),
    size: async file => {
      if (file === "bad.js") throw new Error("missing blob");
      return 50;
    },
  });
  assert.match(await sharedTestEntry(["bad.js", "good.js"], files(1), files(2)), /import \{ adjust \} from '\.\/good.js'/);
});

test("an omitted source retains a shared function without suggesting a new helper or reading dirty files", async t => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qamap-entry-"));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  for (const dir of ["base", "head"]) {
    await fs.mkdir(path.join(fixtureRoot, dir));
    const head = dir === "head";
    const source = [
      ...(head ? ["export const addedHelper = (n: number) => n + 1;"] : []),
      "const adjust = (n: number) => {",
      ...Array.from({ length: 350 }, (_, i) => `  if (n === ${i}) return ${head ? "addedHelper(n)" : "n"};`),
      "  return n;", "};", "export { adjust };", "",
    ];
    await fs.writeFile(path.join(fixtureRoot, dir, "compute.ts"), source.join("\n"));
  }
  await fs.writeFile(path.join(fixtureRoot, "head", "compute.test.ts"),
    "import { adjust } from './compute.ts';\ntest('adjusts', () => {\n  expect(adjust(1)).toBe(2);\n});\n");
  const { repositoryRoot, cleanup } = await materializeFixtureRepo({ fixtureRoot, commits: [{ dir: "head", message: "adjust values" }] });
  t.after(cleanup);
  await fs.writeFile(path.join(repositoryRoot, "compute.ts"), "export const other = 1;\n");
  const draft = options => generateQaDraft(repositoryRoot, { base: "main", head: "HEAD", ...options });
  const output = await buildQaBrief(await draft(), { maxBytes: 8000 });
  assert.ok(Buffer.byteLength(output) <= 8000);
  assert.match(output, /Base \+ head \(static, repo root\): import \{ adjust \} from '\.\/compute.ts'/);
  assert.doesNotMatch(output, /Base \+ head .*addedHelper/);
  assert.match(output, /expect\(adjust\(1\)\).toBe\(2\)/);
  assert.match(output, /== Not fully shown/);
  assert.match(output, /git diff main\.\.\.HEAD/);
  assert.doesNotMatch(await buildQaBrief(await draft({ includeWorkingTree: true })), /Base \+ head/);
});
