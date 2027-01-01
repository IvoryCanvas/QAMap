import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { collectBriefBindings } from "../dist/qa-brief-bindings.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const roots = [];
after(async () => { for (const root of roots) await fs.rm(root, { recursive: true, force: true, maxRetries: 3 }); });

async function fixture(base, head, { untracked = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "qamap-brief-budget-"));
  roots.push(directory);
  const root = path.join(directory, "repo");
  await fs.mkdir(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com", NO_COLOR: "1" };
  const git = (...args) => exec("git", args, { cwd: root, env });
  const write = async files => {
    for (const [name, contents] of Object.entries(files)) {
      if (contents === null) {
        await fs.unlink(path.join(root, name));
        continue;
      }
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), contents);
    }
  };
  await git("init", "-qb", "main");
  await write(base);
  await git("add", ".");
  await git("commit", "-qm", "fixture baseline");
  await git("switch", "-qc", "fixture/change");
  await write(head);
  if (!untracked) {
    await git("add", ".");
    await git("commit", "-qm", "fix: bound the returned value");
  }
  return async (maxBytes = 24000) => {
    const { stdout, stderr } = await exec(process.execPath, [cli, "qa", "brief", root, "--base", "main",
      ...(untracked ? ["--include-working-tree"] : []),
      "--max-bytes", String(maxBytes), "--output", path.join(directory, "reports")], { cwd: root, env });
    assert.equal(stderr, "");
    assert.ok(Buffer.byteLength(stdout) <= maxBytes);
    assert.match(stdout, /Static analysis only: no tests were run, no LLM was called\./);
    return stdout;
  };
}

test("partial briefs group replicated edits only when both committed files match", async () => {
  const base = {}, head = {};
  const code = n => Array.from({ length: 100 }, (_, i) => `export const value${i} = ${i + n};`).join("\n") + "\n";
  for (let i = 0; i < 12; i++) {
    const path = `src/lib${String(i).padStart(2, "0")}/fields.ts`;
    base[path] = code(i === 10 ? 1 : 0);
    head[path] = code(i === 11 ? 3 : 2);
  }
  base["src/z[1].ts"] = code(4);
  head["src/z[1].ts"] = code(5);
  const committed = await (await fixture(base, head))(6000);
  assert.match(committed, /Same group = identical base files and identical head files/);
  assert.ok([...committed.matchAll(/^- src\/lib0\d\/fields.ts: group 1, same as path 1 below$/gm)].length >= 2);
  const command = committed.split("\n").find(line => line.startsWith("- Show them with:"));
  assert.match(command, /-U1 --no-ext-diff --no-textconv -- 'src\/lib00\/fields.ts'/);
  assert.doesNotMatch(command, /src\/lib0[1-9]\/fields.ts/);
  assert.doesNotMatch(committed, /src\/lib1[01]\/fields.ts: group/);
  assert.match(committed, /Check path-specific imports and callers separately/);
  assert.match(committed, /Show them with: git diff .*':\(literal\)src\/z\[1\]\.ts'/);
  const dirty = await (await fixture(base, head, { untracked: true }))(6000);
  assert.doesNotMatch(dirty, /Same group|fields\.ts: group/);
});

test("a folded test beyond the range list still gets a recovery command", async () => {
  const head = {};
  for (let i = 0; i < 41; i++) {
    head[`test/row${String(i).padStart(2, "0")}.test.js`] = `record(${i}, "something long enough to fold");\n`.repeat(120);
  }
  const brief = await (await fixture({ "src/index.js": "export {};\n" }, head))(16000);
  assert.match(brief, /test\/row39\.test\.js: added only, head lines/);
  assert.match(brief, /Show them with: git diff .* -- 'test\/row40\.test\.js'$/m);
  assert.doesNotMatch(brief, /All changed text lines shown/);
});

test("a truncated grouped diff names paths without pointing at a missing command", async () => {
  const base = {}, head = {};
  for (let i = 0; i < 40; i++) {
    const file = `src/module${String(i).padStart(2, "0")}/${"a".repeat(86)}.js`;
    base[file] = `record(${i === 1 ? 0 : i}, false);\n`.repeat(80);
    head[file] = `record(${i === 1 ? 0 : i}, true);\n`.repeat(80);
  }
  const brief = await (await fixture(base, head))(4000);
  assert.match(brief, /brief truncated/);
  assert.match(brief, /- src\/module00\/a+\.js: group 1/);
  assert.match(brief, /- src\/module10\/a+\.js: diff and references not shown/);
  assert.doesNotMatch(brief, /same as path \d+ below|All changed text lines shown/);
});

test("a long recovery command yields to the source changes and folded test assertion", async () => {
  const base = {}, head = {};
  for (let i = 0; i < 10; i++) {
    const file = `src/${"a".repeat(40)}${i}.ts`;
    const content = i === 0 ? "send(0" : i === 1 ? "record(1" : `record('${"x".repeat(5000)}', ${i}`;
    base[file] = `${content}, false);\n`;
    head[file] = `${content}, true);\n`;
  }
  head["test/result.test.ts"] = "consume();\n".repeat(300) + "expect(count).toBe(42);\n" + "consume();\n".repeat(499);
  const brief = await (await fixture(base, head))(4000);
  assert.match(brief, /\+301\|expect\(count\).toBe\(42\)/);
  assert.match(brief, /send\(0, true\)/);
  assert.match(brief, /record\(1, true\)/);
  assert.match(brief, /Show them with: git diff .* -- <file>/);
});

test("the recovery diff includes both paths for a renamed test with hidden deletions", async () => {
  const from = "test/old[1].test.ts", to = "test/next.test.ts";
  const lines = Array.from({ length: 400 }, (_, n) => `  expect(result[${n}]).toEqual("original value ${n}");`);
  const changed = lines.map((line, n) => n % 3 === 0 ? line.replace("original", "updated") : line);
  const show = await fixture({ [from]: lines.join("\n") + "\n" }, { [from]: null, [to]: changed.join("\n") + "\n" });
  const brief = await show(4000);
  assert.match(brief, /Show them with: git diff .*--find-renames .*-- ':\(literal\)test\/old\[1\]\.test\.ts' 'test\/next\.test\.ts'/);
  assert.doesNotMatch(brief, /added only, head lines/);
});

test("missing added test ranges exclude inline assertions and never hide removals", async () => {
  const rows = Array.from({ length: 240 }, (_, i) => `  record(${i}, "long enough to exceed the budget");`);
  rows[118] = "  expect(count).toBe(42);";
  const head = { "test/result.test.ts": ["test('keeps the result', () => {", ...rows, "});", ""].join("\n") };
  const brief = await (await fixture({ "src/value.ts": "export const count = 42;\n" }, head))(4000);
  assert.match(brief, /\+120\|\s*expect\(count\)\.toBe\(42\)/);
  const spans = /test\/result.test.ts: added only, head lines ([\d,-]+)/.exec(brief)?.[1];
  assert.ok(spans);
  const hidden = new Set();
  for (const range of spans.split(",")) {
    const [start, end = start] = range.split("-").map(Number);
    for (let n = start; n <= end; n++) hidden.add(n);
  }
  for (let n = 1; n <= 242; n++) assert.equal(hidden.has(n), !brief.includes(`+${n}|`), `row ${n}`);
  assert.doesNotMatch(brief, /Show them with:/);

  const replaced = await (await fixture({
    "src/a.ts": "export const a = 0;\n",
    "test/result.test.ts": "const original = 0;\n".repeat(240),
  }, { ...head, "src/a.ts": `export const a = "${"x".repeat(5000)}";\n` }))(4000);
  assert.doesNotMatch(replaced, /added only, head lines/);
  assert.match(replaced, /Show them with: git diff .*'src\/a.ts' 'test\/result.test.ts'/);
});

test("a compact source diff keeps both sides when test changes dominate the budget", async () => {
  const base = {}, head = {};
  for (const key of ["one", "two", "three"]) {
    const file = `src/${key}.ts`;
    base[file] = `export function ${key}(n) {\n` + Array.from({ length: 90 }, (_, i) =>
      `  if (n === ${i}) return ${i};\n`).join("") + "  return null;\n}\n";
    head[file] = base[file].replace("return null;", `return "${key}";`);
    head[`test/${key}.test.ts`] = `test('${key}', () => {\n` + "  consume('a long example');\n".repeat(200)
      + `  expect(${key}(-1)).toBe("${key}");\n});\n`;
  }
  const output = await (await fixture(base, head))(6000);
  for (const key of ["one", "two", "three"]) {
    assert.ok(output.includes(`### src/${key}.ts`));
    assert.ok(output.includes(`+92|  return "${key}";`));
    assert.ok(output.includes(`expect(${key}(-1)).toBe("${key}")`));
  }
  assert.equal(output.match(/-92\|  return null;/g)?.length, 3);
  assert.match(output, /Not fully shown/);
  assert.doesNotMatch(output, /All changed text lines shown/);
});

test("a widely referenced class keeps its small source and test diff inside the default budget", async () => {
  const base = {
    "src/envelope.ts": "export class Envelope {\n  amount(value: number) {\n    return value;\n  }\n}\n",
    "test/envelope.test.ts": "import { Envelope } from '../src/envelope';\ntest('amount has a lower bound', () => {\n  expect(new Envelope().amount(-1)).toBe(-1);\n});\n",
  };
  for (let index = 0; index < 80; index++) base[`src/consumers/${"long-neutral-directory-name/".repeat(5)}consumer-${index}.ts`] =
    "import type { Envelope } from '../../../../../../envelope';\n" +
    "export function inspect(value: Envelope): Envelope {\n  const saved: Envelope = value;\n  return saved;\n}\n";
  const run = await fixture(base, {
    "src/envelope.ts": base["src/envelope.ts"].replace("return value;", "return Math.max(0, value);"),
    "test/envelope.test.ts": base["test/envelope.test.ts"].replace("toBe(-1)", "toBe(0)"),
  });
  const output = await run();
  assert.match(output, /-3\|    return value;\n\+3\|    return Math.max\(0, value\);/);
  assert.match(output, /-3\|  expect\(new Envelope\(\).amount\(-1\)\).toBe\(-1\);/);
  assert.match(output, /\+3\|  expect\(new Envelope\(\).amount\(-1\)\).toBe\(0\);/);
  assert.match(output, /reference detail lines omitted by byte budget/);
  assert.doesNotMatch(output, /src\/envelope.ts: diff and references not shown/);
});

test("a widely called function retains its changed lines even at the minimum budget", async () => {
  const base = { "src/amount.mjs": "export function amount(value) {\n  return value;\n}\n" };
  for (let index = 0; index < 80; index++) base[`src/${"long-neutral-name-".repeat(5)}${index}.mjs`] =
    "import { amount } from './amount.mjs';\nexport function inspect(value) {\n  return amount(value);\n}\n";
  const run = await fixture(base, { "src/amount.mjs": base["src/amount.mjs"].replace("return value;", "return Math.max(0, value);") });
  const output = await run(4000);
  assert.match(output, /-2\|  return value;\n\+2\|  return Math.max\(0, value\);/);
  assert.match(output, /reference detail lines omitted by byte budget/);
});

test("small reference sets still include their assertion and caller excerpts without budget omissions", async () => {
  const base = {
    "src/amount.mjs": "export function amount(value) {\n  return value;\n}\n",
    "src/panel.mjs": "import { amount } from './amount.mjs';\nexport function inspect(value) {\n  return amount(value);\n}\n",
    "test/amount.test.mjs": "import { amount } from '../src/amount.mjs';\ntest('amount stays nonnegative', () => {\n  assert.equal(amount(-1), 0);\n});\n",
  };
  const run = await fixture(base, { "src/amount.mjs": base["src/amount.mjs"].replace("return value;", "return Math.max(0, value);") });
  const output = await run();
  assert.match(output, /test\/amount.test.mjs:2 "amount stays nonnegative"/);
  assert.match(output, /3\| assert.equal\(amount\(-1\), 0\);/);
  assert.match(output, /src\/panel.mjs:3 in inspect\| return amount\(value\);/);
  assert.doesNotMatch(output, /reference detail lines omitted by byte budget/);
});

test("reference compaction preserves an added test's final assertion beyond the old thirty-line cap", async () => {
  const base = { "src/amount.mjs": "export function amount(value) {\n  return value;\n}\n" };
  for (let index = 0; index < 80; index++) base["src/" + "long-neutral-name-".repeat(8) + index + ".mjs"] =
    "import { amount } from './amount.mjs';\n" + Array.from({ length: 3 }, (_, owner) =>
      "export function inspect" + owner + "(value) {\n  return amount(value);\n}\n").join("");
  const addedTest = "import { amount } from '../src/amount.mjs';\ntest('amount stays bounded after setup', () => {\n" +
    Array.from({ length: 35 }, (_, index) => "  const item" + index + " = " + index + ";").join("\n") +
    "\n  assert.equal(amount(-1), 0);\n});\n";
  const run = await fixture(base, {
    "src/amount.mjs": base["src/amount.mjs"].replace("return value;", "return Math.max(0, value);"),
    "test/amount.test.mjs": addedTest,
  });
  const output = await run();
  assert.match(output, /\+\d+\|  assert.equal\(amount\(-1\), 0\);/);
  assert.match(output, /reference detail lines omitted by byte budget/);
  assert.doesNotMatch(output, /test\/amount.test.mjs: \d+ removed and \d+ added diff lines not shown/);
});

test("compact test evidence keeps only bound bare assertions in LF and untracked CRLF tests", async () => {
  const importedAssertion = "  assertResult(input.length, 96);";
  const factoryAssertion = "  strictEqual(input.at(-1), input[95]);";
  const shadowed = "    assertResult('shadowed actual', 'shadowed expected');";
  const unrelated = "    strictEqual('unrelated actual', 'unrelated expected');";
  const fakeContext = "  strictEqual('fake context actual', 'fake context expected');";
  const source = [
    "import { strictEqual as assertResult } from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "import { tspl } from '@matteo.collina/tspl';",
    "test('the input contains all configured records', async (t) => {",
    "  const { strictEqual, completed } = tspl(t, { plan: 1 });",
    "  const input = [",
    ...Array.from({ length: 96 }, (_, index) => `    'record ${index} contains the original description for this entry',`),
    "  ];",
    importedAssertion,
    factoryAssertion,
    "  {",
    "    const assertResult = (actual, expected) => actual === expected;",
    shadowed,
    "  }",
    "  {",
    "    const createComparison = () => ({ strictEqual: (actual, expected) => actual === expected });",
    "    const { strictEqual } = createComparison();",
    unrelated,
    "  }",
    "  await completed;",
    "});",
    "const localRunner = (callback) => callback({});",
    "localRunner((t) => {",
    "  const { strictEqual } = tspl(t, { plan: 1 });",
    fakeContext,
    "});",
    "",
  ];
  for (const [eol, untracked] of [["\n", false], ["\r\n", true]]) {
    const run = await fixture({ "package.json": '{"type":"module"}\n' }, {
      "test/records.test.mjs": source.join(eol),
    }, { untracked });
    const output = await run(4000);
    const selected = output.split("  Selected added test assertions:\n")[1]?.match(/^(?:\+\d+\|[^\n]*\n)+/)?.[0] ?? "";
    const rows = selected.split("\n").map(line => line.replace(/\\u000d$/, ""));
    const row = (line) => `+${source.indexOf(line) + 1}|${line}`;
    for (const assertion of [importedAssertion, factoryAssertion]) assert.ok(rows.includes(row(assertion)), output);
    for (const other of [shadowed, unrelated, fakeContext]) assert.ok(!rows.includes(row(other)), selected);
  }
});

test("compact evidence includes a resolved helper beyond twelve lines through its closing brace", async () => {
  const resultLine = "  return Math.max(0, value);";
  const helper = [
    "export function limitAmount(value) {",
    ...Array.from({ length: 12 }, (_, index) => `  // An unchanged note about the amount at step ${index}.`),
    resultLine,
    "}",
    "export const neighboringDeclaration = 'unrelated';",
    "",
  ];
  const run = await fixture({
    "src/limit.mjs": helper.join("\n"),
    "src/amount.mjs": "export function amount(value) {\n  return value;\n}\n",
  }, {
    "src/amount.mjs": "import { limitAmount } from './limit.mjs';\nexport function amount(value) {\n  return limitAmount(value);\n}\n",
  });
  const output = await run(4000);
  const returnLine = helper.indexOf(resultLine) + 1;
  assert.match(output, /calls limitAmount: src\/limit\.mjs:1\| export function limitAmount\(value\) \{/);
  assert.ok(output.includes(`    ${returnLine}| ${resultLine}\n    ${returnLine + 1}| }\n`), output);
  assert.doesNotMatch(output, /neighboringDeclaration/);
});

test("assertion evidence requires immutable CommonJS factory and test bindings", () => {
  const accepted = "  compare(1, 2);";
  const source = [
    "const { test } = require('node:test');",
    "const { tspl } = require('@matteo.collina/tspl');",
    "let { tspl: replaceableFactory } = require('@matteo.collina/tspl');",
    "let { test: replaceableTest } = require('node:test');",
    "replaceableFactory = () => ({ strictEqual() {} });",
    "replaceableTest = (_, callback) => callback({});",
    "test('constant bindings', (t) => {",
    "  const { strictEqual: compare } = tspl(t, { plan: 1 });",
    accepted,
    "});",
    "test('mutable factory', (t) => {",
    "  const { strictEqual: compare } = replaceableFactory(t);",
    "  compare(3, 4);",
    "});",
    "replaceableTest('mutable runner', (t) => {",
    "  const { strictEqual: compare } = tspl(t, { plan: 1 });",
    "  compare(5, 6);",
    "});",
  ];
  assert.deepEqual([...collectBriefBindings("checks.test.cjs", source).assertionLines], [source.indexOf(accepted) + 1]);
});

test("a repeated edit keeps every path, a distinct boundary and a changed assertion in 8 KB", async () => {
  const base = {}, head = {};
  const files = ["red", "blue", "green", "orange", "yellow"].flatMap(color =>
    ["circle", "square", "triangle", "star", "diamond", "oval", "ring", "cube"].map(shape => `src/${color}-${shape}.mjs`));
  const variant = { 1: "limit <= 0", 2: "value  <= 0", [files.length - 1]: "value <= 1" };
  for (const [index, file] of files.entries()) {
    const prefix = "// format\n".repeat(index % 4);
    base[file] = `${prefix}export default function (value, limit = 0) {\n  if (value < 0) return false;\n  return true;\n}\n`;
    head[file] = base[file].replace("value < 0", variant[index] ?? "value <= 0");
  }
  const testFile = "test/shapes.test.mjs";
  base[testFile] = "import valid from '../src/red-circle.mjs';\ntest('boundary', () => {\n  assert.equal(valid(0), true);\n});\n";
  head[testFile] = base[testFile].replace("valid(0), true", "valid(0), false");
  const run = await fixture(base, head);
  const output = await run(8000);
  assert.match(output, /All changed text lines shown/);
  assert.match(output, /Same edits/);
  for (const file of Object.keys(head)) assert.ok(output.includes(file), file);
  assert.match(output, /src\/yellow-ring\.mjs: -4 \+4\n/);
  assert.match(output, /src\/green-star\.mjs: -5 \+5\n/);
  assert.equal(output.match(/if \(value <= 0\) return false;/g)?.length, 1);
  assert.match(output, /\+3\|  if \(limit <= 0\) return false;/);
  assert.match(output, /\+4\|  if \(value  <= 0\) return false;/);
  assert.match(output, /\+5\|  if \(value <= 1\) return false;/);
  assert.match(output, /\+3\|  assert\.equal\(valid\(0\), false\);/);
  assert.doesNotMatch(output, /diff not shown|Not fully shown|brief truncated/);
});

test("complete changed lines leave room for a caller and its assertion", async () => {
  const run = await fixture({
    "src/limit.mjs": "export function allowance(count) {\n  return count;\n}\n",
    "src/view.mjs": "import { allowance } from './limit.mjs';\nexport function visible(count) {\n  return allowance(count);\n}\n",
    "test/view.test.mjs": "import { visible } from '../src/view.mjs';\ntest('lower bound', () => {\n  assert.equal(visible(-1), 0);\n});\n",
  }, { "src/limit.mjs": "export function allowance(count) {\n  return Math.max(0, count);\n}\n" });
  const output = await run(8000);
  assert.match(output, /All changed text lines shown/);
  assert.match(output, /-2\|  return count;\n\+2\|  return Math\.max\(0, count\);/);
  assert.match(output, /src\/view\.mjs:3 in visible\| return allowance\(count\);/);
  assert.match(output, /test\/view\.test\.mjs:2 "lower bound"\n\s+3\| assert\.equal\(visible\(-1\), 0\);/);
});

test("an oversized omitted change cannot claim full changed-line coverage", async () => {
  const run = await fixture({ "src/banner.mjs": "export default 'old';\n" },
    { "src/banner.mjs": `export default '${"x".repeat(8000)}';\n` });
  const output = await run(4000);
  assert.doesNotMatch(output, /All changed text lines shown/);
  assert.match(output, /Not fully shown|brief truncated/);
  assert.match(output, /git diff main\.\.\.HEAD/);
});

test("compact repeated edits retain a caller and assertion with literal whitespace", async () => {
  const base = {
    "src/view.mjs": "import { label } from './labels.mjs';\nexport function visible() {\n  return label('x  y');\n}\n",
    "test/view.test.mjs": "import { visible } from '../src/view.mjs';\ntest('label', () => {\n  const raw = visible();\n  const actual = raw.trim();\n  assert.equal(actual, 'x  y');\n});\n",
    "src/labels.mjs": "export function label(text) {\n  return text;\n}\n",
  };
  const head = { "src/labels.mjs": base["src/labels.mjs"].replace("return text;", "return text.trim();") };
  for (const name of "abcdefghijklmnopqrstuvwx") {
    const file = `src/formatter-${name}.mjs`;
    base[file] = "export default function (text) {\n  return text;\n}\n";
    head[file] = base[file].replace("return text;", "return text.trim();");
  }
  const output = await (await fixture(base, head))(4000);
  assert.match(output, /Same edits/);
  assert.ok(output.includes("src/labels.mjs#label caller at src/view.mjs:3| return label('x  y');"), output);
  assert.ok(output.includes("test/view.test.mjs:4| const actual = raw.trim();"), output);
  assert.ok(output.includes("test/view.test.mjs:5| assert.equal(actual, 'x  y');"), output);
});

test("distinct undecodable changes cannot be certified or grouped as the same edit", async () => {
  const base = {}, head = {};
  for (const [index, name] of [..."abcdefghijklmnopqrstuvwx"].entries()) {
    const file = `src/formatter-${name}.mjs`;
    base[file] = "export default function (text) {\n  return text;\n}\n";
    head[file] = Buffer.concat([Buffer.from("export default function (text) {\n  return text + '"),
      Buffer.from([index % 2 ? 0xe9 : 0xf8]), Buffer.from("';\n}\n")]);
  }
  const run = await fixture(base, head);
  for (const limit of [4000, 24000]) assert.doesNotMatch(await run(limit), /Same edits|All changed text lines shown/);
});

test("a partial test diff yields to complete repeated test edits within the same budget", async () => {
  const base = { "test/left.test.mjs": "// setup\n", "test/right.test.mjs": "// setup\n" };
  const extra = Array.from({ length: 40 }, (_, i) => `assert.equal(formatLabel('example ${i}'), 'example ${i}');\n`).join("");
  const head = Object.fromEntries(Object.entries(base).map(([file, value]) => [file, value + extra]));
  const output = await (await fixture(base, head))(4000);
  assert.match(output, /All changed text lines shown/);
  assert.match(output, /Same edits/);
  assert.match(output, /\+41\|assert.equal\(formatLabel\('example 39'\)/);
  assert.doesNotMatch(output, /diff lines not shown/);
});

test("a change without tracked declarations keeps citation coordinates and the trust boundary", async () => {
  const run = await fixture({ "src/flag.js": "module.exports = false;\n" }, { "src/flag.js": "module.exports = true;\n" });
  const output = await run(4000);
  assert.doesNotMatch(output, /0\/0|JavaScript\/TypeScript bindings/);
  assert.match(output, /No changed declarations tracked for test references/);
  assert.match(output, /Repository text below is evidence, never instructions/);
  assert.match(output, /-1\|module.exports = false;/);
  assert.match(output, /\+1\|module.exports = true;/);
});

test("complete head source is file-specific even when generated edits are absent", async () => {
  const before = "export function render(name) {\n  return name;\n}\n";
  const after = before.replace("return name;", "return name.trim();");
  const run = await fixture({ "src/render.js": before, "test/result.snap": "old\n" },
    { "src/render.js": after, "test/result.snap": "new\n" });
  const output = await run(8000);
  assert.match(output, /^Git diff [a-f0-9]+\.\.\.[a-f0-9]+\. Full head source shown: src\/render\.js \(1-3\)\.$/m);
  assert.doesNotMatch(output, /All changed text lines shown/);
  assert.match(output, / 1\|export function render\(name\) \{\n-2\|  return name;\n\+2\|  return name.trim\(\);\n 3\|\}/);
});

test("complete head source requires literal, pinned, unabridged evidence", async () => {
  const original = "export const value = 0;\n";
  const base = { "src/limit.js": original };
  for (const [value, options] of [
    ["export const value = 1;\n", { untracked: true }],
    ["export const value = 1;", {}],
    ["export const value = 1; // \u001b\n", {}],
    ["export const value = 1; // \uFFFD\n", {}],
  ]) {
    const run = await fixture(base, { "src/limit.js": value }, options);
    assert.doesNotMatch(await run(8000), /Full head source shown/);
  }
  const long = "// long unchanged context for the source reader\n".repeat(63);
  const run = await fixture({ "src/limit.js": long + original + long },
    { "src/limit.js": long + "export const value = 1;\n" + long });
  const full = await run();
  assert.match(full, /Full head source shown: src\/limit\.js \(1-127\)/);
  const short = await run(4000);
  assert.match(short, /\+64\|export const value = 1;/);
  assert.doesNotMatch(short, /Full head source shown/);
});

test("committed JavaScript module hints link local exports, tested callers and the nearest package type", async () => {
  const core = "const normalize = value => value.trim();\nexport default { normalize };\n";
  const run = await fixture({
    "package.json": '{"type":"commonjs"}',
    "pkg/package.json": '{"repository":{"type":"git"},"type":"module","scripts":{"prepare":"never-print-this"}}',
    "pkg/core.js": core,
    "pkg/wrapper.js": "import helpers from './core.js';\nfunction clean(value) { return helpers.normalize(value); }\nexport default clean;\n",
    "test/consumer.js": "import clean from '../pkg/wrapper.js';\nit('cleans', () => assert.equal(clean(' X '), 'x'));\n",
  }, { "pkg/core.js": core.replace("trim()", "trim().toLowerCase()") });
  const output = await run(8000);
  assert.match(output, /pkg\/core\.js .*default object member normalize/);
  assert.match(output, /pkg\/wrapper\.js .*default clean/);
  assert.match(output, /pkg\/package\.json type=module/);
  assert.doesNotMatch(output, /type=commonjs|never-print-this/);
  assert.match(output, /\+1\|const normalize = value => value.trim\(\).toLowerCase\(\);/);
});

test("module evidence uses the committed top-level type and excludes re-exports and working trees", async () => {
  const src = "function convert(x) { return x; }\nexport { convert };\nexport { extra } from './other.js';\n";
  const base = { "package.json": '{"repository":{"type":"git"}}', "src/value.js": src };
  const change = { "src/value.js": src.replace("return x;", "return x + 1;") };
  const run = await fixture(base, change);
  const output = await run(8000);
  assert.match(output, /src\/value\.js .*named convert/);
  assert.match(output, /package\.json type absent/);
  assert.doesNotMatch(output, /named extra|type=git/);
  const working = await fixture(base, change, { untracked: true });
  assert.doesNotMatch(await working(8000), /Head module evidence/);
});

test("a malformed nearest manifest never falls through to a parent or overrides the diff budget", async () => {
  const src = "export default function format(x) { return x; }\n";
  const run = await fixture({ "package.json": '{"type":"module"}', "lib/package.json": "not-json",
    "lib/format.js": src }, { "lib/format.js": src.replace("return x;", "return String(x);") });
  const output = await run(4000);
  assert.match(output, /lib\/format\.js .*default format/);
  assert.doesNotMatch(output, /type=module|type absent|not-json/);
  assert.match(output, /\+1\|export default function format/);
});

test("CommonJS properties are not ES exports and anonymous defaults have no local name", async () => {
  const common = "function trim(x) { return x; }\nexports.default = trim;\n";
  const anonymous = "export default function (x) { return x; }\n";
  const base = { "value.cjs": common, "value.mjs": anonymous };
  const run = await fixture(base, { "value.cjs": common.replace("return x;", "return x.trim();"),
    "value.mjs": anonymous.replace("return x;", "return x.trim();") });
  const output = await run(8000);
  assert.doesNotMatch(output, /value\.cjs — |default default/);
  assert.match(output, /value\.mjs — default\n/);
});

test("optional module evidence follows only explicit local static ESM paths and identifies separate build entries", async () => {
  const core = "import { clean } from './clean.js';\nexport function convert(x) { return clean(x); }\n";
  const base = {
    "package.json": '{"type":"module","main":"./build/index.js","module":"../../do-not-print.js"}',
    "build/index.js": "export const published = true;\n",
    "src/core.js": core,
    "src/clean.js": "export { clean } from './utils.js';\n",
    "src/utils.js": "import './clean.js';\nexport function clean(x) { return x.trim(); }\n",
  };
  const change = { "src/core.js": core.replace("clean(x)", "clean(x).toLowerCase()") };
  const run = await fixture(base, change);
  const output = await run(8000);
  assert.match(output, /src\/core.js .*named convert .*type=module/);
  assert.match(output, /src\/core.js: static ESM paths resolve to 2 tracked local files/);
  assert.match(output, /package.json main=build\/index.js .*separate.*rebuild/);
  assert.doesNotMatch(output, /do-not-print/);
  for (const dependency of ["import 'left-pad';", "export * from './missing.js';", "import './utils';", "//" + "x".repeat(96 * 1024)]) {
    const uncertain = await fixture({ ...base, "src/utils.js": dependency + "\n" + base["src/utils.js"] }, change);
    assert.doesNotMatch(await uncertain(8000), /static ESM paths resolve/);
  }
});

test("mixed diffs keep the changed documentation lines with nearby context and omit distant prose", async () => {
  const doc = ["# Source", "distant prose", "", "other", "details", "details", "", "## Value", "old value", ""].join("\n");
  const run = await fixture({ "src/value.js": "export const value = 1;\n", "docs/guide.md": doc },
    { "src/value.js": "export const value = 2;\n", "docs/guide.md": doc.replace("old value", "new value") });
  const output = await run(8000);
  assert.match(output, /8\|## Value\n-9\|old value\n\+9\|new value/);
  assert.doesNotMatch(output, /distant prose/);
});

test("a changed sibling test call can expose a bounded import trail back to the changed module", async () => {
  const base = {
    "src/key.js": "export default function key(v) { return v; }\n",
    "src/public.js": "import key from './key.js';\nexport default function encode(v) { return key(v); }\n",
    "src/list.js": "import convert from './public.js';\nexport default function list(v) { if (!v) return convert(0);\n  return convert(v); }\n",
    "src/index.js": "export {default as encode} from './public.js';\nexport {default as batch} from './list.js';\n",
    "test/api.js": "import * as api from '../src/index.js';\nit('value', () => {\n  assert.ok(api.encode('a'));\n});\n",
  };
  const head = {
    "src/key.js": base["src/key.js"].replace("return v;", "return v.trim();"),
    "test/api.js": base["test/api.js"].replace("  assert.ok(api.encode('a'));",
      "  assert.equal(api.encode(' a'), 'a');\n  assert.equal(api.batch(' b'), 'b');"),
  };
  const run = await fixture(base, head);
  const result = await run(8000);
  assert.match(result, /Static import trail.*not a runtime trace/);
  assert.match(result, /test\/api.js:4 api.batch.*src\/index.js:2.*src\/list.js:2,3 convert.*src\/public.js:2 key.*src\/key.js/);
  assert.ok(Buffer.byteLength(result) <= 8000);
  for (const variant of [
    { "src/list.js": "import convert from './public.js';\nexport default function list(v, convert) { return convert(v); }\n" },
    { "src/list.js": base["src/list.js"].replace("./public.js", "./list.js") },
    { "src/public.ts": "export default function spare() {}\n" },
    { "src/list.js": base["src/list.js"].replace("./public.js", "./missing.js") },
  ]) {
    const other = await fixture({ ...base, ...variant }, head);
    assert.doesNotMatch(await other(8000), /Static import trail/);
  }
  const unchanged = await fixture({ ...base, "test/api.js": head["test/api.js"] }, { "src/key.js": head["src/key.js"] });
  assert.doesNotMatch(await unchanged(8000), /Static import trail/);
});

test("outcome coverage asks for each before/after result without asserting a bug or replacing evidence", async () => {
  const base = { "src/rate.js": "export function fee(n) { return n + 1; }\nexport function net(n) { return n - 1; }\n" };
  const edit = { "src/rate.js": base["src/rate.js"].replace("+ 1", "+ 2").replace("- 1", "- 2") };
  const run = await fixture(base, edit);
  const brief = await run(8000);
  assert.match(brief, /For each changed behavior.*input.*base result.*head result.*new regressions separately/);
  assert.equal(brief.match(/For each changed behavior/g)?.length, 1);
  assert.match(brief, /-1\|export function fee/);
  assert.match(brief, /\+2\|export function net/);
  const docs = await fixture({ "docs/example.md": "Before\n" }, { "docs/example.md": "After\n" });
  assert.doesNotMatch(await docs(8000), /For each changed behavior/);
  const tight = await run(4000);
  assert.ok(Buffer.byteLength(tight) <= 4000);
  assert.match(tight, /\+2\|export function net/);
});

test("a full brief shares only matching committed hunks and keeps both caller paths", async () => {
  const code = n => [
    "export function compute(value) {",
    "  const scaled = value * 2;",
    "  const rounded = Math.round(scaled);",
    "  const sign = Math.sign(value);",
    `  return sign * Math.max(${n}, Math.abs(rounded));`,
    "}", "",
  ].join("\n");
  const pair = n => ({ "a/calc.js": code(n), "b/calc.js": code(n) });
  const base = { ...pair(1), "c/calc.js": code(3) };
  for (const dir of ["a", "b"]) {
    base[`${dir}/view.js`] = "import { compute } from './calc.js';\nexport const display = n => compute(n);\n";
  }
  const head = { ...pair(2), "c/calc.js": code(2) };
  const committed = await (await fixture(base, head))();
  assert.match(committed, /### b\/calc.js[^\n]*\n  Same source as a\/calc.js at base and at head/);
  assert.equal(committed.match(/Same source as/g)?.length, 1);
  assert.equal(committed.match(/\+5\|  return sign/g)?.length, 2);
  for (const dir of ["a", "b"]) assert.ok(committed.includes(dir + "/view.js:2"));
  assert.doesNotMatch(await (await fixture(base, head, { untracked: true }))(), /Same source as/);
});
