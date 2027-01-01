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
      import type { Output } from "./model";
      const local = (n: Input): Output => n + ${value};
      export { local as adjust };`,
  });
  const entry = await sharedTestEntry(["a.mjs", "b.ts"], files(1), files(2));
  assert.match(entry, /import \{ adjust \} from '\.\/b\.ts'/);
  assert.doesNotMatch(entry, /count|local|unavailable/);
  assert.match(await sharedTestEntry(["a.mjs"], files(1), files(2)), /import \{ count \} from '\.\/a\.mjs'/);
});

test("additional direct imports fit whole names after the primary without repeating dependency reads", async () => {
  const reads = [];
  const files = n => {
    const data = snapshot({
      "start.ts": `export function startHere() { return ${n}; }`,
      "a.ts": `import { factor } from './dep.ts'; export const count = () => factor + ${n};`,
      "b.ts": `import { factor } from './dep.ts'; const local = () => factor - ${n}; export { local as adjust };`,
      "dep.ts": "export const factor = 1;",
    });
    return { ...data, read: file => { reads.push(file); return data.read(file); } };
  };
  const hint = budget => sharedTestEntry(["start.ts", "a.ts", "b.ts"], files(0), files(1), budget);
  const primary = await hint();
  assert.deepEqual(reads, ["start.ts", "start.ts"]);
  const first = primary + "Also on both (static, direct imports): count (a.ts)";
  assert.equal(await hint(8000), first + ", adjust (b.ts)\n");
  assert.equal(reads.filter(path => path === "dep.ts").length, 2);
  assert.equal(await hint(Buffer.byteLength(first)), primary);
  assert.equal(await hint(Buffer.byteLength(first) + 1), first + "\n");
  const keepContext = available => {
    assert.equal(available, 120);
    return 90;
  };
  assert.equal(await sharedTestEntry(["start.ts", "a.ts"], files(0), files(1),
    Buffer.byteLength(primary) + 120, keepContext), primary);
});

test("optional imports bound both the extra source reads and the line in a large budget", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `module${i}.ts`);
  const reads = [];
  const files = n => ({
    size: async () => 100,
    read: async file => {
      reads.push(file);
      return [`export const ${"x".repeat(44)} = () => ${n};`];
    },
  });
  const hint = await sharedTestEntry(names, files(0), files(1), 8000);
  const line = hint.slice(hint.indexOf("\n") + 1);
  assert.match(line, /module1\.ts/);
  assert.ok(Buffer.byteLength(line) <= 190);
  assert.ok(reads.length <= 10);
});

test("additional evidence skips missing, ambiguous and unsafe modules on either side", async () => {
  const files = (n, extra = {}) => snapshot({
    "main.js": `export function compute() { return ${n}; }`,
    "x.js": `import { rate } from './dep.js'; export function applyRate() { return rate * ${n}; }`,
    "dep.js": "export const rate = 2;",
    "../bad.js": `export const invalid = () => ${n};`,
    ...extra,
  });
  const primary = await sharedTestEntry(["main.js"], files(0), files(1));
  for (const bad of [
    { "x.js": undefined }, { "dep.js": undefined }, { "dep.js": "export type rate = number;" },
    { "x.js": "export function applyRate() {} export function applyRate() {}" },
    { "x.js": "export const applyRate = () => import('external');" },
    { "x.js": "export const added = () => 1;" },
    { "x.js": "import { unknown } from 'node:fs'; export function applyRate() { return unknown(); }" },
    { "x.js": "export function applyRate() {} export const x = 1; export const x = 2;" },
    { "dep.js": "export const rate = 2; export { x as rate } from './other.js';" },
  ]) {
    for (const pair of [[files(0, bad), files(1)], [files(0), files(1, bad)]]) {
      assert.equal(await sharedTestEntry(["main.js", "../bad.js", "x.js"], ...pair, 8000), primary);
    }
  }
});

test("inline type specifiers still need a runtime module on both revisions", async () => {
  for (const verb of ["import", "export"]) {
    const source = n => ({ "entry.ts": `${verb} { type Input } from './types.ts'; export function value() { return ${n}; }` });
    const valid = n => snapshot({ ...source(n), "types.ts": "export type Input = number;" });
    const missing = snapshot(source(0));
    const hint = (...pair) => sharedTestEntry(["entry.ts"], ...pair);
    assert.match(await hint(valid(1), valid(2)), /import \{ value \}/);
    assert.equal(await hint(valid(1), missing), "");
    assert.equal(await hint(missing, valid(2)), "");
  }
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

test("only confirmed new callable export names appear in the warning", async () => {
  const source = text => snapshot({ "x.ts": text });
  const base = source("export const existing = 1; export function adjust() {}");
  const head = source(`
    const local = () => 1;
    export { local as helper };
    export const existing = () => 2;
    export function added() {}
    export function adjust() { return local(); }
  `);
  const entry = await sharedTestEntry(["x.ts"], base, head);
  assert.match(entry, /import \{ adjust \} from '\.\/x.ts'\nHead only: helper, added\. Test via shared export\.\n$/);
  assert.doesNotMatch(entry, /existing|local/);
  const unknown = snapshot({ "x.ts": "export * from './more.ts'; export function adjust() {}", "more.ts": "export function helper() {}" });
  assert.doesNotMatch(await sharedTestEntry(["x.ts"], unknown, head), /Head only/);
});

test("named dependency imports require direct value exports on each revision", async () => {
  const files = (n, dependency) => snapshot({
    "x.ts": `import { type Input, value as scale } from './dep.ts';
      export function adjust(n: Input) { return n * scale + ${n}; }`,
    "dep.ts": dependency,
  });
  const base = files(1, "const factor = 2; export { factor as value };");
  const head = files(2, "export const value = 3;");
  assert.match(await sharedTestEntry(["x.ts"], base, head), /import \{ adjust \}/);
  for (const dependency of [
    "export const scale = 1;", "export type value = number;", "export declare const value: number;",
    "const value = 1; export type { value };", "export { value } from './missing.ts';",
    "export const value = ;", "export const value = 1;" + " ".repeat(128 * 1024),
  ]) {
    const invalid = files(3, dependency);
    for (const pair of [[base, invalid], [invalid, head]]) {
      assert.equal(await sharedTestEntry(["x.ts"], ...pair), "", dependency.slice(0, 50));
    }
  }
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
  assert.match(output, /Head only: addedHelper\. Test via shared export\./);
  assert.match(output, /expect\(adjust\(1\)\).toBe\(2\)/);
  assert.match(output, /== Not fully shown/);
  assert.match(output, /git diff main\.\.\.HEAD/);
  assert.doesNotMatch(await buildQaBrief(await draft({ includeWorkingTree: true })), /Base \+ head/);
});

test("a dependency's default export must have a value on both revisions", async () => {
  const files = (n, source) => snapshot({
    "index.ts": "import scale from './scale.ts'; export const amount = n => scale(n) + " + n + ";",
    "scale.ts": source,
  });
  const base = files(0, "export default function scale(n) { return 2 * n }");
  for (const source of ["export default n => n * 3;", "const scale = n => n * 2; export default scale;"]) {
    assert.match(await sharedTestEntry(["index.ts"], base, files(1, source)), /import \{ amount \}/);
  }
  for (const source of ["export default interface Scale {}", "export default function scale(n: number): number;", "export const scale = n => n;"]) {
    assert.equal(await sharedTestEntry(["index.ts"], base, files(1, source)), "");
  }
});

test("a named default declaration exposes its local name only with an explicit named export", async () => {
  for (const declaration of ["function Scale(n) { return n; }", "class Scale {}"]) {
    const files = (n, extra) => snapshot({
      "index.ts": `import { factor } from './scale.ts'; export function adjust() { return [factor, ${n}]; }`,
      "scale.ts": `export default ${declaration} ${extra}`,
    });
    const named = "export { Scale as factor };";
    const base = files(0, named);
    assert.match(await sharedTestEntry(["index.ts"], base, files(1, named)), /import \{ adjust \}/);
    assert.equal(await sharedTestEntry(["index.ts"], base, files(1, "")), "");
  }
});

test("a helper removed only on the target branch is still present at the start of the PR diff", async t => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qamap-fork-"));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  for (const dir of ["base", "target", "head"]) {
    await fs.mkdir(path.join(fixtureRoot, dir));
    const helper = dir === "target" ? "" : "export function scale(n) { return n * 2; }\n";
    await fs.writeFile(path.join(fixtureRoot, dir, "amount.ts"),
      helper + `export function amount(n) { return ${dir === "head" ? "scale(n)" : "n"}; }\n`);
  }
  const { repositoryRoot, cleanup } = await materializeFixtureRepo({
    fixtureRoot, baseCommits: [{ dir: "target", message: "remove scale" }],
    commits: [{ dir: "head", message: "use scale" }],
  });
  t.after(cleanup);
  const draft = await generateQaDraft(repositoryRoot, { base: "main", head: "HEAD" });
  const brief = await buildQaBrief(draft, { maxBytes: 8000 });
  assert.match(brief, /Base \+ head .*import \{ amount \}/);
  assert.doesNotMatch(brief, /Head only: scale/);
});

test("package import evidence checks the local bridge and its default mapping on both sides", async () => {
  const route = { browser: "./port/*.web.js", default: "./port/*.js" };
  const map = (imports = { "#port/*": route }) => JSON.stringify({ imports, scripts: { prepare: "not evidence" } });
  const files = (n, extra = {}) => snapshot({
    "src/start.js": `import check from './check.js'; function run() { return check(${n}); } export default run;`,
    "src/check.js": "import * as p from '#port/check'; export default v => p.ok(v);",
    "package.json": map(),
    "port/check.js": "export { ok } from 'node:assert';",
    ...extra,
  });
  const hint = (a, b) => sharedTestEntry(["src/start.js"], a, b);
  const text = await hint(files(1), files(2));
  assert.match(text, /src\/check.js.*#port\/check.*package.json.*default.*port\/check.js.*node:assert/);
  assert.doesNotMatch(text, /not evidence|web.js/);
  const prefix = "#" + "a".repeat(128);
  const oversized = {
    "package.json": map({ [prefix + "/*"]: route }),
    "src/check.js": `import * as p from '${prefix}/check'; export default v => p.ok(v);`,
  };
  assert.equal(await hint(files(1, oversized), files(2, oversized)), "");
  for (const extra of [
    { "package.json": map({ "#port/*": { browser: "./port/*.js" } }) },
    { "package.json": map({ "#port/*": route, "#port/check": null }) },
    { "package.json": map({ "#port/*": "./../port/*.js" }) },
    { "package.json": map({ "#port/*": "./port/*\nforged.js" }) },
    { "src/package.json": "{}" }, { "src/package.json": "{" },
    { "port/check.js": undefined }, { "port/check.js": "export * from 'external';" },
    { "src/check.js": "export default v => v;" },
  ]) {
    assert.equal(await hint(files(1, extra), files(2)), "");
    assert.equal(await hint(files(1), files(2, extra)), "");
  }
});

test("an oversized package hint never falls through to an outer package", async () => {
  const dir = "a".repeat(120);
  const files = (n, name) => snapshot({
    [`${dir}/start.js`]: `import check from './check.js'; export default () => check(${n});`,
    [`${dir}/check.js`]: "import * as p from '#port/check'; export default v => p.ok(v);",
    [`${dir}/package.json`]: JSON.stringify({ imports: { "#port/check": `./${name}.js` } }),
    [`${dir}/${name}.js`]: "export { ok } from 'node:assert';",
    "package.json": JSON.stringify({ imports: { "#port/check": "./outer.js" } }),
    "outer.js": "export { ok } from 'node:assert/strict';",
  });
  const hint = name => sharedTestEntry([`${dir}/start.js`], files(1, name), files(2, name));
  assert.match(await hint("inner"), /inner\.js -> node:assert\n$/);
  assert.equal(await hint("b".repeat(120)), "");
});

test("default-only modules do not consume the named test entry dependency budget", async () => {
  const names = Array.from({ length: 4 }, (_, i) => `group${i}.js`);
  const files = n => {
    const data = {
      "last.js": `import { factor } from './value.js'; export const adjust = v => v * factor + ${n};`,
      "value.js": "export const factor = 2;",
    };
    for (const file of names) {
      const imports = Array.from({ length: 8 }, (_, i) => {
        const path = file + i + ".js";
        data[path] = "export default 1;";
        return `import value${i} from './${path}';`;
      });
      data[file] = [...imports, `export default ${n};`].join("\n");
    }
    return snapshot(data);
  };
  assert.match(await sharedTestEntry([...names, "last.js"], files(1), files(2)), /import \{ adjust \}/);
});
