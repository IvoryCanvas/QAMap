import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const roots = [];

after(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
});

async function repository(base, head, { message = "refactor: simplify helpers", extraCommits = [] } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "qamap-brief-test-"));
  roots.push(directory);
  const root = path.join(directory, "repo");
  await fs.mkdir(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com" };
  const git = (...args) => exec("git", args, { cwd: root, env });
  const write = async (files) => {
    for (const [name, contents] of Object.entries(files)) {
      const file = path.join(root, name);
      if (contents === null) { await fs.rm(file, { force: true }); continue; }
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, contents);
    }
  };
  await git("init", "-q", "-b", "main");
  await write(base);
  await git("add", "-A");
  await git("commit", "-q", "-m", "chore: baseline");
  for (const commit of extraCommits) {
    await write(commit.files);
    await git("add", "-A");
    await git("commit", "-q", "-m", commit.message);
  }
  await git("checkout", "-q", "-b", "feature/change");
  await write(head);
  await git("add", "-A");
  await git("commit", "-q", "-m", message);
  return { root, directory, git, write, env };
}

async function brief(root, args = [], options = {}) {
  const { stdout, stderr } = await exec(process.execPath, [cli, "qa", "brief", root, "--base", "main",
    "--output", path.join(path.dirname(root), "reports"), ...args], { cwd: root, env: { ...process.env, NO_COLOR: "1" }, ...options });
  assert.equal(stderr, "");
  return stdout;
}

test("qa brief connects a changed declaration to its tests, callers and caller tests in one bounded response", async () => {
  const { root } = await repository({
    "package.json": JSON.stringify({ name: "brief-fixture", type: "module", scripts: { test: "node --test" } }),
    "src/capacity.mjs": "export function remaining(limit, used) {\n  return Math.max(0, limit - used);\n}\n",
    "src/index.mjs": "export { remaining } from './capacity.mjs';\n",
    "src/panel.mjs": "import { remaining } from './index.mjs';\nexport function visibleSlots(limit, used) {\n  return remaining(limit, used);\n}\n",
    "test/capacity.test.mjs": "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { remaining } from '../src/capacity.mjs';\ntest('capacity never becomes negative', () => {\n  const value = remaining(2, 3);\n  assert.equal(value, 0);\n});\n",
    "test/panel.test.mjs": "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { visibleSlots } from '../src/panel.mjs';\ntest('panel preserves zero available slots', () => {\n  assert.equal(visibleSlots(2, 3), 0);\n});\n",
  }, { "src/capacity.mjs": "export function remaining(limit, used) {\n  return limit - used;\n}\n" });
  const output = await brief(root);
  assert.match(output, /^QAMap brief: main\.\.\.HEAD\n/);
  assert.match(output, /Static analysis only: no tests were run, no LLM was called\./);
  assert.match(output, /Changed declarations with collected test references: 1\/1 \(direct or through callers; JavaScript\/TypeScript bindings are checked, other languages may use name matches; references do not establish executed coverage\)/);
  assert.match(output, /Only \+ lines are new; code outside these hunks existed at base\./);
  // Removed lines keep base numbering and added lines head numbering, so citations need no reread.
  assert.match(output, /\n-2\|  return Math\.max\(0, limit - used\);\n\+2\|  return limit - used;\n/);
  assert.match(output, /remaining: re-exported at src\/index\.mjs:1/);
  assert.match(output, /test\/capacity\.test\.mjs:4 "capacity never becomes negative"\n\s+5\| const value = remaining\(2, 3\);\n\s+6\| assert\.equal\(value, 0\);/);
  assert.match(output, /src\/panel\.mjs:3 in visibleSlots\| return remaining\(limit, used\);/);
  assert.match(output, /test\/panel\.test\.mjs:4 "panel preserves zero available slots"\n\s+5\| assert\.equal\(visibleSlots\(2, 3\), 0\);/);
  assert.doesNotMatch(output, /QAMap-reports|report\.md/, "the brief does not invite a second report read");
  assert.ok(Buffer.byteLength(output) <= 24000);
  assert.equal((await fs.readdir(path.join(path.dirname(root), "reports"))).length, 1, "the full report is still saved locally");
});


test("qa brief labels quoted Python method comments next to assertions as heuristic leads", async () => {
  const original = [
    "class Command:",
    "    def render_hint(self):",
    "        label = 'help'",
    "        value = label.strip()",
    "        return value",
    "",
    "    def unchanged_hint(self):",
    "        return 'keep'",
    "",
  ].join("\n");
  const testSource = [
    "def test_rendered_hint(runner):",
    "    output = runner.invoke().output",
    "    # Output from ``render_hint``.",
    "    assert 'help' in output",
    "",
    "def test_unquoted_mention(output):",
    "    # render_hint could be relevant.",
    "    assert 'different' in output",
    "",
    "def describe_render_hint(output):",
    "    # Output from `render_hint`.",
    "    assert 'helper only' in output",
    "",
    "def test_no_assert(output):",
    "    # Output from `render_hint`.",
    "    value = output.strip()",
    "",
    "def test_other_behavior(output):",
    "    # Output from `unchanged_hint`.",
    "    assert 'keep' in output",
    "",
  ].join("\n");
  const { root } = await repository({ "src/commands.py": original, "tests/test_commands.py": testSource },
    { "src/commands.py": original.replace("return value", "return value.upper()") });
  const output = await brief(root);
  assert.match(output, /heuristic leads from Python test comments mentioning "render_hint" \(binding not established\)/);
  assert.match(output, /tests\/test_commands\.py:1 "test_rendered_hint"/);
  assert.match(output, /4\| assert 'help' in output/);
  assert.doesNotMatch(output, /test_unquoted_mention|describe_render_hint|test_no_assert|test_other_behavior/);
  assert.match(output, /Changed declarations with collected test references: 0\/\d+/);
});

test("qa brief retains both help assertions from the public Click snapshot", async () => {
  const fixture = new URL("./benchmarks/review-host/independent-2026-11-13/click-gettext/", import.meta.url);
  const read = (file) => fs.readFile(new URL(file, fixture), "utf8");
  const { root } = await repository({
    "src/click/core.py": await read("base/src/click/core.py"),
    "tests/test_commands.py": await read("base/tests/test_commands.py"),
  }, { "src/click/core.py": await read("head/src/click/core.py") });
  const output = await brief(root);
  assert.match(output, /Python test comments mentioning "get_short_help_str" \(binding not established\):\n    tests\/test_commands\.py:587 "test_deprecated_help_text_is_not_translated"[\s\S]*?604\| assert/);
  assert.match(output, /Python test comments mentioning "format_help_text" \(binding not established\):\n    tests\/test_commands\.py:587 "test_deprecated_help_text_is_not_translated"[\s\S]*?602\| assert/);
});

test("qa brief keeps same-named symbols from unrelated modules out of the reference list", async () => {
  const { root } = await repository({
    "src/core/price.mjs": "export function normalize(value) {\n  return Math.round(value);\n}\n",
    "src/other/text.mjs": "export function normalize(value) {\n  return value.trim();\n}\n",
    "src/cart.mjs": "import { normalize } from './core/price.mjs';\nexport function total(value) {\n  return normalize(value);\n}\n",
    "src/label.mjs": "import { normalize } from './other/text.mjs';\nexport function label(value) {\n  return normalize(value);\n}\n",
    "test/label.test.mjs": "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { normalize } from '../src/other/text.mjs';\ntest('text normalization trims', () => {\n  assert.equal(normalize(' a '), 'a');\n});\n",
  }, { "src/core/price.mjs": "export function normalize(value) {\n  return Math.floor(value);\n}\n" });
  const output = await brief(root);
  assert.match(output, /src\/cart\.mjs:3 in total\| return normalize\(value\);/);
  assert.doesNotMatch(output, /src\/label\.mjs/);
  assert.doesNotMatch(output, /text normalization trims/);
});

test("qa brief follows export and import aliases to the consumer and its expectation", async () => {
  const { root } = await repository({
    "src/limit.mjs": "export function allowance(count) {\n  return Math.max(0, count);\n}\n",
    "src/index.mjs": "export { allowance as available } from './limit.mjs';\n",
    "src/view.mjs": "import { available as slots } from './index.mjs';\nexport function visible(count) {\n  return slots(count);\n}\n",
    "test/view.test.mjs": "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { visible } from '../src/view.mjs';\ntest('view never shows negative allowance', () => {\n  const shown = visible(-1);\n  assert.equal(shown, 0);\n});\n",
  }, { "src/limit.mjs": "export function allowance(count) {\n  return count;\n}\n" });
  const output = await brief(root);
  assert.match(output, /src\/view\.mjs:3 in visible \(as slots\)\| return slots\(count\);/);
  assert.match(output, /test\/view\.test\.mjs:4 "view never shows negative allowance"\n\s+5\| const shown = visible\(-1\);\n\s+6\| assert\.equal\(shown, 0\);/);
});

test("qa brief prints repeated change shapes once with every value", async () => {
  const base = {}, head = {};
  for (let i = 0; i < 30; i++) {
    base[`src/rule-${i}.mjs`] = `export function check${i}(value) { return Math.max(0, value); }\n`;
    head[`src/rule-${i}.mjs`] = `export function check${i}(value) { return value; }\n`;
    base[`test/rule-${i}.test.mjs`] = `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { check${i} } from '../src/rule-${i}.mjs';\ntest('rule ${i} keeps its bound', () => { assert.equal(check${i}(-1), 0); });\n`;
  }
  const { root } = await repository(base, head);
  const output = await brief(root);
  // One concrete member is shown; its number is chosen so it cannot be confused with a constant.
  assert.match(output, /-1\|export function check10\(value\) \{ return Math\.max\(0, value\); \}/);
  assert.match(output, /test\/rule-10\.test\.mjs:4 "rule 10 keeps its bound"/);
  assert.match(output, /### Same change in 29 more files: identical to the block above except that each standalone number 10 becomes N, for N = 0\.\.9, 11\.\.29\n/);
  assert.match(output, /Changed declarations with collected test references: 30\/30 /);
  assert.ok(Buffer.byteLength(output) < 4000);
});

test("sparse committed additions point to omitted head context and retain full control-flow context", async () => {
  const source = [
    "export function observe(target, enabled) {",
    "  /*",
    "\\:\\:\\:",
    "  */",
    ...Array.from({ length: 24 }, (_, index) => `  // prelude ${index} with unchanged details for later review`),
    "  if (enabled) {",
    "    target.enable();",
    "  }",
    ...Array.from({ length: 38 }, (_, index) => `  // suffix ${index} with unchanged details for later review`),
    "  return target;",
    "}",
    "",
  ].join("\n");
  const added = "    target.record();";
  const earlyExit = "    if (target.closed) return target;";
  const withLine = (line) => source.replace("    target.enable();", `    target.enable();\n${line}`);
  const sparseFile = "src/sparse's.mjs";
  const riskyFile = "src/risky.mjs";
  const convertedFile = "src/transformed.mjs";
  const changedSource = withLine(added);
  const { root, git, env } = await repository({
    [sparseFile]: source, [riskyFile]: source, [convertedFile]: source,
    ".gitattributes": `${convertedFile} diff=fixture\n`,
  }, { [sparseFile]: changedSource, [riskyFile]: withLine(earlyExit), [convertedFile]: changedSource });
  await git("config", "diff.fixture.textconv", "sed s/prelude/converted/");
  const output = await brief(root);
  const risky = output.slice(output.indexOf(`### ${riskyFile}`), output.indexOf(`### ${sparseFile}`));
  const sparse = output.slice(output.indexOf(`### ${sparseFile}`), output.indexOf(`### ${convertedFile}`));
  const converted = output.slice(output.indexOf(`### ${convertedFile}`));
  const addedLine = changedSource.split("\n").indexOf(added) + 1;
  const firstOmittedEnd = addedLine - 9;
  const lastOmittedStart = addedLine + 9;
  const lastLine = changedSource.split("\n").length - 1;
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  const command = /^  Read omitted context with: (.+)$/m.exec(sparse)?.[1];
  assert.ok(command, "sparse source needs exact context recovery");
  assert.match(sparse, new RegExp(`Unchanged head context omitted at lines 1-${firstOmittedEnd}, ${lastOmittedStart}-${lastLine}\\.`));
  assert.ok(sparse.includes(`+${addedLine}|${added}`));
  assert.doesNotMatch(sparse, /prelude 0 with unchanged|suffix 37 with unchanged/);
  assert.ok(command.includes(head + ":src/sparse"));
  const recovered = await exec("sh", ["-c", command], { cwd: root, env });
  assert.ok(recovered.stdout.split("\n").includes("\\:\\:\\:"));
  assert.match(recovered.stdout, /prelude 0 with unchanged/);
  assert.match(recovered.stdout, /suffix 37 with unchanged/);
  assert.doesNotMatch(recovered.stdout, /target\.record\(\)/);
  assert.ok(risky.includes(`+${addedLine}|${earlyExit}`));
  assert.match(risky, /prelude 0 with unchanged/);
  assert.match(risky, /suffix 37 with unchanged/);
  assert.doesNotMatch(risky, /Read omitted context with/);
  assert.match(converted, /converted 0 with unchanged/);
  assert.doesNotMatch(converted, /Read omitted context with/);
  const coverage = output.split("\n").find(line => line.includes("Full head source shown:"));
  assert.ok(coverage?.includes(riskyFile));
  assert.ok(!coverage.includes(sparseFile) && !coverage.includes(convertedFile));
});

test("qa brief compacts static fixture rows and links the tests that consume them", async () => {
  const cjsFixture = "test/fixtures/labels.js";
  const esmFixture = "test/fixtures/colors.mjs";
  const executable = "test/fixtures/ordinary.test.cjs";
  const small = "test/fixtures/small.js";
  const declarations = [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
  ];
  const rows = (label, count) => Array.from({ length: count }, (_, index) =>
    `  ['${label} ${index} has a stable input description for this fixture', ${index}],`);
  const fixture = (declaration, entries, prelude = []) => [...prelude, `${declaration} [`, ...entries, '];', ''].join("\n");
  const labels = rows("label", 100), colors = rows("color", 100), checks = rows("ordinary check", 100);
  const labelPatch = "  ['label with empty input', 0],";
  const colorPatch = "  ['color with an unsupported value', -1],";
  const { root } = await repository({
    [cjsFixture]: fixture("module.exports =", labels),
    [esmFixture]: fixture("export default", colors),
    [executable]: fixture("module.exports =", checks, [...declarations, "test('ordinary assertion', () => assert.equal(1, 1));"]),
    [small]: fixture("module.exports =", rows("small label", 4)),
    "test/other/labels.js": fixture("module.exports =", rows("unrelated label", 2)),
    "test/labels.test.cjs": [...declarations, "const records = require('./fixtures/labels.js');",
      "const recordCount = records.length;", "for (const [label, expected] of records) {",
      "  test(label, () => assert.ok(Number(expected) < recordCount));", "}", ""].join("\n"),
    "test/colors.test.mjs": ["import test from 'node:test';", "import assert from 'node:assert/strict';",
      "import specimens from './fixtures/colors.mjs';",
      "for (const [label, expected] of specimens) test(label, () => assert.equal(expected, Number(expected)));", ""].join("\n"),
    "test/unrelated-labels.test.cjs": [...declarations, "const records = require('./other/labels.js');",
      "// require('./fixtures/labels.js') would read a different module.",
      "for (const [label, expected] of records) test(label, () => assert.equal(expected, Number(expected)));", ""].join("\n"),
  }, {
    [cjsFixture]: fixture("module.exports =", [...labels.slice(0, 50), labelPatch, ...labels.slice(51)]),
    [esmFixture]: fixture("export default", [...colors.slice(0, 50), colorPatch, ...colors.slice(50)]),
    [executable]: fixture("module.exports =", [...checks.slice(0, 50), labelPatch, ...checks.slice(51)],
      [...declarations, "test('ordinary assertion', () => assert.equal(1, 1));"]),
    [small]: fixture("module.exports =", [...rows("small label", 4), labelPatch]),
  });
  const output = await brief(root);
  const fileBlock = (file) => {
    const block = output.split("\n### ").find((item) => item.startsWith(`${file} (`));
    assert.ok(block, `missing ${file} in brief\n${output}`);
    return block.split("\n== ")[0];
  };
  const cjs = fileBlock(cjsFixture), esm = fileBlock(esmFixture);
  for (const [block, label] of [[cjs, "label"], [esm, "color"]]) {
    assert.match(block, /(?:unchanged.*omitted|omitted.*unchanged)/i);
    assert.doesNotMatch(block, new RegExp(`${label} (?:0|99) has a stable input description`));
    assert.match(block, /Fixture consumers \(static references\):/);
  }
  assert.ok(cjs.includes(`-52|${labels[50]}`));
  assert.ok(cjs.includes(`+52|${labelPatch}`));
  assert.ok(esm.includes(`+52|${colorPatch}`));
  assert.match(cjs, /test\/labels\.test\.cjs:5 \(import at line 3\)\| for .+\n\s+6\| test\(label, \(\) => assert\.ok\(Number\(expected\) < recordCount\)\);/);
  assert.match(esm, /test\/colors\.test\.mjs:4\b/);
  assert.doesNotMatch(output, /test\/unrelated-labels\.test\.cjs:/);
  const ordinary = fileBlock(executable), smallFixture = fileBlock(small);
  assert.match(ordinary, /ordinary assertion/);
  assert.match(ordinary, /ordinary check 0 has a stable input description/);
  assert.match(smallFixture, /small label 0 has a stable input description/);
  assert.doesNotMatch(ordinary, /(?:unchanged.*omitted|omitted.*unchanged)/i);
  assert.doesNotMatch(smallFixture, /(?:unchanged.*omitted|omitted.*unchanged)/i);
});

test("qa brief does not link a changed TypeScript fixture to a competing extensionless CommonJS import", async () => {
  const { root } = await repository({
    "test/fixtures/values.js": "module.exports = [1];\n",
    "test/fixtures/values.ts": "module.exports = [2];\n",
    "test/values.test.cjs": "const values = require('./fixtures/values');\nfor (const value of values) check(value);\n",
  }, { "test/fixtures/values.ts": "module.exports = [3];\n" });
  const output = await brief(root);
  assert.match(output, /\+1\|module\.exports = \[3\];/);
  assert.doesNotMatch(output, /test\/values\.test\.cjs:2\b/);
});

test("qa brief lists everything it omits when the byte limit is reached", async () => {
  const base = {}, head = {};
  for (let i = 0; i < 12; i++) {
    const body = Array.from({ length: 30 }, (_, line) => `  const value${line} = input.field${line} ?? ${i * 100 + line};`).join("\n");
    base[`src/module${i}.mjs`] = `export function compute${i}(input) {\n${body}\n  return value0;\n}\n`;
    head[`src/module${i}.mjs`] = `export function compute${i}(input) {\n${body.replaceAll("??", "||")}\n  return value1;\n}\n`;
  }
  const { root } = await repository(base, head);
  const output = await brief(root, ["--max-bytes", "4000"]);
  assert.ok(Buffer.byteLength(output) <= 4000, `brief exceeded its limit: ${Buffer.byteLength(output)}`);
  assert.match(output, /Read diffs for files under Not fully shown\. Report each input's base and head results\./);
  assert.doesNotMatch(output, /For each changed behavior/);
  assert.match(output, /== Not fully shown \(removed lines appear only in the diff\) ==\n- src\/module\d+\.mjs: /);
  // Every file that is not shown in full is named, and the command shows exactly those source files.
  const hiddenFiles = [...output.matchAll(/^- (src\/module\d+\.mjs): /gm)].map((match) => match[1]);
  for (let i = 0; i < 12; i++) assert.ok(output.includes(`### src/module${i}.mjs`) || hiddenFiles.includes(`src/module${i}.mjs`), `module${i} is neither shown nor named`);
  assert.match(output, /- Show them with: git diff main\.\.\.HEAD -- (?:'src\/module\d+\.mjs' ?)+\n|- Show them with: git diff main\.\.\.HEAD -- <file>\n/);
  await assert.rejects(brief(root, ["--max-bytes", "100"]), /--max-bytes must be an integer of at least 4000/);
});

test("qa brief keeps both changed assertions from one test under byte pressure", async () => {
  const testFile = "test/labels.test.mjs";
  const assertions = [
    "  assert.equal(labels[0], 'alpha');",
    "  assert.equal(labels.at(-1), 'omega');",
  ];
  const testLines = [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { normalizeLabel } from '../src/labels.mjs';",
    "test('normalizes the first and last labels', () => {",
    "  const input = [",
    "    ' ALPHA ',",
    ...Array.from({ length: 96 }, (_, index) => `    'Additional label ${index} preserves the order of this input list',`),
    "    ' OMEGA ',",
    "  ];",
    "  const labels = input.map(normalizeLabel);",
    ...assertions,
    "});",
    "",
  ];
  const maxBytes = 4000;
  const changedTest = testLines.join("\n");
  assert.ok(Buffer.byteLength(changedTest) > maxBytes, "the full test cannot fit in the brief");
  const { root } = await repository({
    "src/labels.mjs": "export function normalizeLabel(label) { return label.trim().toLowerCase(); }\n",
  }, { [testFile]: changedTest });
  const output = await brief(root, ["--max-bytes", String(maxBytes)]);
  assert.ok(Buffer.byteLength(output) <= maxBytes);

  const rows = output.split("\n");
  for (const assertion of assertions) {
    const line = testLines.indexOf(assertion) + 1;
    assert.ok(rows.includes(`+${line}|${assertion}`), `missing assertion from ${testFile}:${line}\n${output}`);
  }
});

test("brief reference overflow keeps direct tests, callers and caller tests at their matched lines", async () => {
  const source = "export function remaining(value) {\n  return Math.max(0, value);\n}\n";
  const callers = "import { remaining as available } from './capacity.mjs';\n" + Array.from({ length: 18 }, (_, index) =>
    `export function consumer${index}(value) {\n  return available(value + ${index});\n}\n`).join("");
  const directTests = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { remaining } from '../src/capacity.mjs';\n" + Array.from({ length: 14 }, (_, index) =>
    `test('capacity case ${index}', () => {\n  const value = remaining(${index});\n  assert.equal(value, ${index});\n});\n`).join("");
  const callerTests = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { consumer0, consumer16, consumer17 } from '../src/consumers.mjs';\n" + [0, 17].flatMap(consumer => Array.from({ length: 4 }, (_, index) =>
    `test('consumer ${consumer} case ${index}', () => {\n  const value = consumer${consumer}(${index});\n${consumer === 17 && index === 0 ? "  assert.equal(consumer16(0), 16);\n" : ""}  assert.equal(value, ${consumer + index});\n});\n`)).join("");
  const changedCallers = callers.replace("return available(value + 17);", "return available(value + 18);");
  const changedTests = directTests.replace("remaining(13)", "remaining(14)").replace("'capacity case 12'", "'capacity case 12 renamed'");
  const { root } = await repository({
    "src/capacity.mjs": source, "src/consumers.mjs": callers,
    "test/capacity.test.mjs": directTests, "test/consumers.test.mjs": callerTests,
    "src/unrelated.mjs": "import { remaining } from './unrelated-capacity.mjs';\nexport function unrelated(value) { return remaining(value); }\n",
    "src/unrelated-capacity.mjs": "export function remaining(value) { return String(value); }\n",
  }, {
    "src/capacity.mjs": source.replace("Math.max(0, value)", "value"),
    "src/consumers.mjs": changedCallers, "test/capacity.test.mjs": changedTests,
  });
  const output = await brief(root);
  const line = (text, match) => text.split("\n").findIndex(row => row.includes(match)) + 1;
  const directLine = index => line(changedTests, `remaining(${index})`);
  assert.match(output, new RegExp(`\\.\\.\\. 2 more tests at test/capacity\\.test\\.mjs:${directLine(12)}, test/capacity\\.test\\.mjs:${directLine(14)} \\(changed\\)`));
  assert.match(output, new RegExp(`\\.\\.\\. 2 more callers at src/consumers\\.mjs:${line(changedCallers, "available(value + 16)")}, src/consumers\\.mjs:${line(changedCallers, "available(value + 18)")} \\(changed\\)`));
  assert.match(output, new RegExp(`2 more tests of consumer0 at test/consumers\\.test\\.mjs:${line(callerTests, "consumer0(2)")}, test/consumers\\.test\\.mjs:${line(callerTests, "consumer0(3)")}`));
  assert.match(output, new RegExp(`4 tests of omitted callers at test/consumers\\.test\\.mjs:${line(callerTests, "consumer17(0)")}`));
  assert.doesNotMatch(output, /src\/unrelated\.mjs:/);
  assert.ok(Buffer.byteLength(output) <= 24000);
});

test("long overflow test lists group only unchanged locations within the same file", async () => {
  const source = "export function remaining(value) {\n  return Math.max(0, value);\n}\n";
  const cases = (start, count) => "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
    + "import { remaining } from '../src/capacity.mjs';\n"
    + Array.from({ length: count }, (_, index) => {
      const value = start + index;
      return `test('case ${value}', () => {\n  assert.equal(remaining(${value}), ${value});\n});\n`;
    }).join("");
  const paths = ["test/a-capacity.test.mjs", "test/b-capacity.test.mjs", "test/c-capacity.test.mjs"];
  const first = cases(0, 23);
  const second = cases(50, 5);
  const third = cases(60, 2);
  const changed = first.replace("remaining(17)", "remaining(117)");
  const { root } = await repository({
    "src/capacity.mjs": source, [paths[0]]: first, [paths[1]]: second, [paths[2]]: third,
  }, {
    "src/capacity.mjs": source.replace("Math.max(0, value)", "value"), [paths[0]]: changed,
  });
  const output = await brief(root);
  const line = (text, value) => text.split("\n").findIndex(row => row.includes(`remaining(${value})`)) + 1;
  const group = (file, text, start) =>
    `${file} (lines ${Array.from({ length: 5 }, (_, index) => line(text, start + index)).join(", ")})`;
  const expected = [
    group(paths[0], changed, 12),
    `${paths[0]}:${line(changed, 117)} (changed)`,
    group(paths[0], changed, 18),
    group(paths[1], second, 50),
    `${paths[2]}:${line(third, 60)}`,
    `${paths[2]}:${line(third, 61)}`,
  ];
  assert.equal(output.split("\n").find(row => row.includes("more tests at")),
    `    ... 18 more tests at ${expected.join(", ")}`);
});

test("brief reference overflow preserves Python test and caller coordinates without changed markers", async () => {
  const source = "def allowance(value):\n    return max(0, value)\n";
  const callers = "from capacity import allowance\n" + Array.from({ length: 18 }, (_, index) =>
    `\ndef consumer_${index}(value):\n    return allowance(value + ${index})\n`).join("");
  const tests = "from capacity import allowance\n" + Array.from({ length: 14 }, (_, index) =>
    `\ndef test_allowance_${index}():\n    assert allowance(${index}) == ${index}\n`).join("");
  const { root } = await repository({ "capacity.py": source, "consumers.py": callers, "tests/test_capacity.py": tests },
    { "capacity.py": source.replace("max(0, value)", "value") });
  const output = await brief(root);
  const summaries = output.split("\n").filter(row => /more (?:tests|callers) at/.test(row));
  assert.ok(summaries.some(row => /2 more tests at tests\/test_capacity\.py:40, tests\/test_capacity\.py:43/.test(row)), summaries.join("\n"));
  assert.ok(summaries.some(row => /2 more callers at consumers\.py:52, consumers\.py:55/.test(row)), summaries.join("\n"));
  assert.ok(summaries.every(row => !row.includes("(changed)")));
  assert.doesNotMatch(output, /(?:tests\/test_capacity\.py|consumers\.py):1(?:\D|$)/, "import bindings are not test or caller sites");
});

test("compact briefs keep caller test coordinates when test excerpts are disabled", async () => {
  const source = "export function allowance(value) {\n" + Array.from({ length: 80 }, (_, index) =>
    `  const entry${index} = '${"x".repeat(1400)}';\n`).join("") + "  return Math.max(0, value);\n}\n";
  const tests = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { visibleSlots } from '../src/view.mjs';\n" + Array.from({ length: 12 }, (_, index) =>
    `test('visible slots case ${index}', () => {\n  const value = visibleSlots(${index});\n  assert.equal(value, ${index});\n});\n`).join("");
  const { root } = await repository({
    "src/capacity.mjs": source,
    "src/view.mjs": "import { allowance } from './capacity.mjs';\nexport function visibleSlots(value) {\n  return allowance(value);\n}\n",
    "test/view.test.mjs": tests,
  }, { "src/capacity.mjs": source.replace("Math.max(0, value)", "value") });
  const output = await brief(root, ["--max-bytes", "4000"]);
  assert.ok(Buffer.byteLength(output) <= 4000);
  assert.match(output, /12 more tests of visibleSlots at test\/view\.test\.mjs:5, test\/view\.test\.mjs:9/);
  assert.match(output, /test\/view\.test\.mjs:49/);
  assert.doesNotMatch(output, /diff and references not shown/);
});

test("reference coordinates keep search caps and byte-budget omissions explicit", async () => {
  const source = "export function allowance(value) {\n  return Math.max(0, value);\n}\n";
  const base = { "src/capacity.mjs": source };
  for (let index = 0; index < 86; index++) base[`src/consumers/long-consumer-name-${String(index).padStart(2, "0")}.mjs`] =
    `import { allowance } from '../capacity.mjs';\nexport function consumer${index}(value) {\n  return allowance(value);\n}\n`;
  const { root } = await repository(base, { "src/capacity.mjs": source.replace("Math.max(0, value)", "value") });
  const output = await brief(root);
  assert.match(output, /64 more callers at src\/consumers\/long-consumer-name-16\.mjs:3,/);
  assert.match(output, /long-consumer-name-79\.mjs:3/);
  assert.doesNotMatch(output, /long-consumer-name-80\.mjs:3/);
  assert.match(output, /Reference search was capped for: allowance/);
  const bounded = await brief(root, ["--max-bytes", "4000"]);
  assert.ok(Buffer.byteLength(bounded) <= 4000);
  assert.match(bounded, /Reference search was capped for: allowance/);
  assert.match(bounded, /-2\|  return Math.max\(0, value\);\n\+2\|  return value;/);
  assert.match(bounded, /reference detail lines omitted by byte budget/);
  assert.doesNotMatch(bounded, /src\/capacity\.mjs: diff and references not shown/);
});

test("qa brief names the commit and tests behind removed lines", async () => {
  const { root } = await repository({
    "src/limit.mjs": "export function cap(items) {\n  return items;\n}\n",
  }, { "src/limit.mjs": "export function cap(items) {\n  return items.slice(0, 24);\n}\n" }, {
    message: "perf: cap collected items",
    extraCommits: [{ message: "fix: keep every collected item", files: {
      "src/limit.mjs": "export function cap(items) {\n  // Every detected item is evidence.\n  return items;\n}\n",
      "test/limit.test.mjs": "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { cap } from '../src/limit.mjs';\ntest('cap keeps all thirty items', () => {\n  assert.equal(cap(Array(30).fill(1)).length, 30);\n});\n",
    } }],
  });
  const output = await brief(root);
  assert.match(output, /history: \d+ removed line\(s\) came from [0-9a-f]{7} "fix: keep every collected item", which also changed tests:\n\s+test\/limit\.test\.mjs:4 "cap keeps all thirty items"/);
});

test("qa brief resolves what the new code calls", async () => {
  const { root } = await repository({
    "src/store.mjs": "export function persist(record) {\n  return record;\n}\n",
    "src/save.mjs": "export function save(record) {\n  return record;\n}\n",
  }, { "src/save.mjs": "import { persist } from './store.mjs';\nexport function save(record) {\n  audit(record);\n  return persist(record);\n}\n" });
  const output = await brief(root);
  assert.match(output, /calls persist: src\/store\.mjs:1\| export function persist\(record\) \{/);
  assert.match(output, /calls audit: binding not resolved at src\/save\.mjs:3/);
  assert.doesNotMatch(output, /calls audit: external or built-in/);
});

test("qa brief resolves Python imports and includes untracked working-tree files on request", async () => {
  const { root, write } = await repository({
    "app/pricing.py": "def discount(total):\n    return max(0, total - 5)\n",
    "tests/test_pricing.py": "from app.pricing import discount\n\ndef test_discount_never_negative():\n    assert discount(3) == 0\n",
  }, { "app/pricing.py": "def discount(total):\n    return total - 5\n" });
  const output = await brief(root);
  assert.match(output, /tests\/test_pricing\.py:3 "test_discount_never_negative"\n\s+4\| assert discount\(3\) == 0/);
  await write({ "app/coupon.py": "def coupon_code(value):\n    return value.upper()\n" });
  const working = await brief(root, ["--include-working-tree"]);
  assert.match(working, /### app\/coupon\.py \(untracked, \+2 -0\)/);
  assert.match(working, /QAMap brief: main\.\.\.working tree/);
});

test("qa brief limits the reviewed diff to an explicit subdirectory", async () => {
  const { root } = await repository({
    "packages/app/package.json": JSON.stringify({ name: "app", private: true }),
    "packages/app/src/main.mjs": "export function appMain() {\n  return 1;\n}\n",
    "packages/lib/src/util.mjs": "export function libUtil() {\n  return 1;\n}\n",
  }, {
    "packages/app/src/main.mjs": "export function appMain() {\n  return 2;\n}\n",
    "packages/lib/src/util.mjs": "export function libUtil() {\n  return 2;\n}\n",
  });
  const { stdout } = await exec(process.execPath, [cli, "qa", "brief", path.join(root, "packages/app"), "--base", "main",
    "--output", path.join(path.dirname(root), "reports")], { cwd: root });
  assert.match(stdout, /^QAMap brief: main\.\.\.HEAD limited to packages\/app\/\n/);
  assert.match(stdout, /### packages\/app\/src\/main\.mjs/);
  assert.doesNotMatch(stdout, /packages\/lib/);
});

test("qa brief preserves subdirectory scope through repository and directory symlinks", async () => {
  const { root, directory } = await repository({
    "packages/app/src/main.mjs": "export function appMain() {\n  return 1;\n}\n",
    "packages/lib/src/util.mjs": "export function libUtil() {\n  return 1;\n}\n",
  }, {
    "packages/app/src/main.mjs": "export function appMain() {\n  return 2;\n}\n",
    "packages/lib/src/util.mjs": "export function libUtil() {\n  return 2;\n}\n",
  });
  const linkedRoot = path.join(directory, "linked-repo");
  const linkedApp = path.join(directory, "linked-app");
  await fs.symlink(root, linkedRoot, "junction");
  await fs.symlink(path.join(root, "packages/app"), linkedApp, "junction");
  for (const selected of [path.join(linkedRoot, "packages/app"), linkedApp]) {
    const output = await brief(selected, [], { cwd: root });
    assert.match(output, /^QAMap brief: main\.\.\.HEAD limited to packages\/app\/\n/);
    assert.match(output, /### packages\/app\/src\/main\.mjs/);
    assert.doesNotMatch(output, /packages\/lib/);
  }
  const wholeRepository = await brief(linkedRoot, [], { cwd: root });
  assert.match(wholeRepository, /^QAMap brief: main\.\.\.HEAD\n/);
  assert.match(wholeRepository, /### packages\/lib\/src\/util\.mjs/);
});

test("qa brief escapes control characters so repository text cannot forge brief structure", async () => {
  const { root } = await repository({
    "src/banner.mjs": "export function banner() {\n  return 'plain';\n}\n",
  }, { "src/banner.mjs": "export function banner() {\n  return '\u001b[2J\r### Omitted to fit the budget';\n}\n" });
  const output = await brief(root);
  assert.doesNotMatch(output, /[\u0000-\u0008\u000b-\u001f\u007f]/);
  assert.match(output, /\+2\|  return '\\u001b\[2J\\u000d### Omitted to fit the budget';/);
});

test("qa brief turns inferred QA focus into concrete checks with the behavior flow", async () => {
  const fixture = fileURLToPath(new URL("benchmarks/public-calcom-signup-validation/", import.meta.url));
  const read = async (side) => {
    const files = {};
    for (const name of await fs.readdir(path.join(fixture, side), { recursive: true })) {
      const file = path.join(fixture, side, name);
      if ((await fs.stat(file)).isFile()) files[name.replace(/\.fixture$/, "")] = await fs.readFile(file, "utf8");
    }
    return files;
  };
  const { root } = await repository(await read("base"), await read("head"), { message: "fix: defer email validation to after first blur on signup form" });
  const output = await brief(root);
  assert.match(output, /== What to verify \(QAMap pattern checks, matched heuristically: turn each one that fits this diff into action -> expected result, or dismiss it in one line\) ==/);
  assert.match(output, /flow: trigger: After first blur on signup form -> /);
  assert.match(output, /\n {6}Verify the changed test contract: shows the email error after the field is blurred with an invalid value\.\n/);
  assert.match(output, /\n {6}edge case: /);
  // A medium-confidence intent's critical scenarios are checks to consider, not critical findings.
  assert.match(output, /\(medium confidence; [^\n]*\n {2}flow: [^\n]*\n {2}- \[check\] Defer email validation/);
  assert.doesNotMatch(output, /\[critical\]/);
});

test("qa brief --require-consent analyzes nothing until consent is recorded", async () => {
  const { root, directory } = await repository({
    "src/limit.mjs": "export function limit(value) {\n  return Math.max(0, value);\n}\n",
  }, { "src/limit.mjs": "export function limit(value) {\n  return value;\n}\n" });
  const home = path.join(directory, "home");
  await fs.mkdir(path.join(home, ".claude"), { recursive: true });
  const options = { env: { ...process.env, NO_COLOR: "1", HOME: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" } };
  const reports = path.join(directory, "reports");

  const refused = await brief(root, ["--require-consent"], options);
  assert.match(refused, /^QAMap did not run: no consent is recorded/);
  assert.match(refused, /this time only: run `qamap qa brief`/);
  assert.match(refused, /Do not review from this output\./);
  assert.doesNotMatch(refused, /== Changes ==/);
  await assert.rejects(fs.access(reports), "no report is saved when nothing was analyzed");

  // A subdirectory path uses the repository's consent.
  await exec(process.execPath, [cli, "consent", "grant", root], options);
  assert.match(await brief(path.join(root, "src"), ["--require-consent"], options), /^QAMap brief: main\.\.\.HEAD limited to src\//);
  assert.match(await brief(root, ["--require-consent"], options), /== Changes ==/);

  // A project that asks each time overrides user-level consent.
  await exec(process.execPath, [cli, "consent", "revoke", root], options);
  await exec(process.execPath, [cli, "consent", "grant", root, "--global"], options);
  assert.match(await brief(root, ["--require-consent"], options), /\(this project asks each time\)/);
  await exec(process.execPath, [cli, "init", root, "--agent", "--review-mode", "ask"], options);
  assert.match(await brief(root, ["--require-consent"], options), /== Changes ==/);
});

test("qa brief help documents the bounded command", async () => {
  const { stdout } = await exec(process.execPath, [cli, "qa", "brief", "--help"]);
  assert.match(stdout, /qamap qa brief \[path\] \[--base <ref>\]/);
  assert.match(stdout, /Default limit: 24000 bytes/);
});

test("qa brief can stream evidence without writing its report", async () => {
  const { root, directory, env } = await repository({
    "src/limit.mjs": "export const limit = value => Math.max(0, value);\n",
  }, { "src/limit.mjs": "export const limit = value => value;\n" });
  const fixtureHome = path.join(directory, "fixture-home");
  await fs.mkdir(fixtureHome);
  const args = [cli, "qa", "brief", "--base", "main", "--head", "HEAD", "--no-report"];
  const options = { cwd: root, env: { ...env, HOME: fixtureHome, QAMAP_REPOSITORY_CACHE: "off" } };
  const { stdout } = await exec(process.execPath, args, options);
  assert.match(stdout, /^QAMap brief: main\.\.\.HEAD/);
  assert.match(stdout, /Math\.max/);
  await assert.rejects(fs.access(path.join(fixtureHome, "QAMap-reports")), { code: "ENOENT" });
  await assert.rejects(exec(process.execPath, [...args, "--output", path.join(directory, "reports")], options),
    /--no-report cannot be combined with --output/);
});

test("Claude review keeps the same evidence without leaving reports or either index cache", async () => {
  const { root, directory, env } = await repository({
    "src/limit.mjs": "export const limit = value => Math.max(0, value);\n",
    "src/user.mjs": "import { limit } from './limit.mjs';\nexport const useLimit = value => limit(value);\n",
  }, { "src/limit.mjs": "export const limit = value => value;\n" });
  const home = path.join(directory, "home");
  const tmp = path.join(directory, "tmp");
  await fs.mkdir(home);
  await fs.mkdir(tmp);
  const isolated = { ...env, HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
    CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", QAMAP_REPOSITORY_CACHE: "", QAMAP_IMPORT_CACHE: "" };
  const options = { cwd: root, env: { ...isolated, QAMAP_REPOSITORY_CACHE: "off", QAMAP_IMPORT_CACHE: "off" } };
  const run = async (...args) => (await exec(process.execPath, [cli, "qa", "brief", ...args], options)).stdout;
  assert.match(await run("--require-consent", "--no-report"), /^QAMap did not run/);
  const once = await run("--no-report");
  assert.match(once, /Math\.max/);
  assert.match(once, /src\/user\.mjs/);
  await exec(process.execPath, [cli, "consent", "grant", root], options);
  assert.equal(await run("--require-consent", "--no-report"), once);
  assert.ok(!(await fs.readdir(home)).includes("QAMap-reports"));
  assert.deepEqual((await fs.readdir(tmp)).filter(name => /^qamap-(repository|import)-index-/.test(name)), []);
  const normal = await exec(process.execPath, [cli, "qa", "brief", "--require-consent"], { cwd: root, env: isolated });
  assert.equal(normal.stdout, once);
  assert.ok((await fs.readdir(home)).includes("QAMap-reports"));
});

test("qa brief keeps every removed line when a file exceeds its line cap and folds added runs instead", async () => {
  const before = Array.from({ length: 120 }, (_, line) => `  const a${line} = input.a${line};`);
  before.splice(100, 0, '  const label = includeChildren ? "Export" : "Download";');
  const afterLines = Array.from({ length: 150 }, (_, line) => `  const b${line} = input.b${line};`);
  afterLines.push('  const label = "Download";');
  const { root } = await repository(
    { "src/dialog.mjs": `export function dialog(input, includeChildren) {\n${before.join("\n")}\n  return label;\n}\n` },
    { "src/dialog.mjs": `export function dialog(input, includeChildren) {\n${afterLines.join("\n")}\n  return label;\n}\n` });
  const output = await brief(root, ["--max-bytes", "6000"]);
  assert.ok(Buffer.byteLength(output) <= 6000);
  // The removed ternary survives the cap; the head file still has the added lines.
  assert.match(output, /\n-102\|  const label = includeChildren \? "Export" : "Download";\n/);
  assert.match(output, /\+  \.\.\. \d+ more added lines at head \d+-\d+ \(read them from the file\)/);
  assert.match(output, /change signals \(pattern match; read these lines\): removes or rewrites a condition at base 102/);
});

test("qa brief flags lowered error logging, new early exits and gaps between hunks of one function", async () => {
  const filler = Array.from({ length: 200 }, (_, line) => `  steps.push(${line});`).join("\n");
  const { root } = await repository({
    "src/sync.mjs": `export async function sync(item, steps, save, logger) {\n  try {\n    await save(item);\n  } catch (error) {\n    logger.error("sync failed", error);\n    throw error;\n  }\n${filler}\n  return steps.length;\n}\n`,
  }, {
    "src/sync.mjs": `export async function sync(item, steps, save, logger) {\n  if (item.synced) return item;\n  try {\n    await save(item);\n  } catch (error) {\n    logger.debug("sync failed", error);\n  }\n${filler}\n  return steps.length + 1;\n}\n`,
  });
  const output = await brief(root);
  assert.match(output, /removes 1 error\/warning log call\(s\) at base 5; adds info\/debug logging at 6/);
  assert.match(output, /adds an early exit at 2/);
  assert.match(output, /sync \(head lines 1-\d+\): unchanged lines between its hunks not shown: \d+-\d+/);
});

test("qa brief marks references this diff changes and ignores same-named symbols in other languages", async () => {
  const { root } = await repository({
    "src/format.ts": "export function formatLabel(value: string): string {\n  return value.trim();\n}\n",
    "src/updated.ts": "import { formatLabel } from './format';\nexport const updated = (value: string) => formatLabel(value);\n",
    "src/stale.ts": "import { formatLabel } from './format';\nexport const stale = (value: string) => formatLabel(value);\n",
    "mobile/test/format_test.dart": "void main() {\n  test('formatLabel trims', () {\n    expect(formatLabel(' a '), 'a');\n  });\n}\n",
  }, {
    "src/format.ts": "export function formatLabel(value: string, upper = false): string {\n  return upper ? value.trim().toUpperCase() : value.trim();\n}\n",
    "src/updated.ts": "import { formatLabel } from './format';\nexport const updated = (value: string) => formatLabel(value, true);\n",
  });
  const output = await brief(root);
  assert.match(output, /src\/updated\.ts:2 in updated \(changed\)\|/);
  assert.match(output, /src\/stale\.ts:2 in stale\|/);
  assert.doesNotMatch(output, /format_test\.dart/);
});

test("enclosing definitions are found by indentation or braces when no syntax index exists", async () => {
  const { enclosingDefinition, changeSignals } = await import("../dist/qa-brief.js");
  const python = ["class Job:", "    def run(self, item):", "        if item:", "            return 1", "        return 0", "", "def other():", "    pass"];
  assert.deepEqual(enclosingDefinition(python, 4), { name: "run", line: 2, endLine: 5 });
  const go = ["package queue", "", "func (q *Queue) Push(item Item) error {", "\tif item == nil {", "\t\treturn errNil", "\t}", "\treturn nil", "}"];
  assert.deepEqual(enclosingDefinition(go, 5), { name: "Push", line: 3, endLine: 8 });
  assert.equal(enclosingDefinition(["const a = 1;", "const b = 2;"], 2), undefined);
  const hunk = { header: "@@ -10,3 +10,3 @@", oldStart: 10, newStart: 10, newCount: 3,
    lines: ["-\t\tlog.Error(\"check failed: %v\", err)", "+\t\tlog.Debug(\"check failed: %v\", err)", " \t}"] };
  assert.match(changeSignals({ hunks: { minimal: [hunk] } }), /removes 1 error\/warning log call\(s\) at base 10; adds info\/debug logging at 10/);
  assert.equal(changeSignals({ hunks: { minimal: [{ ...hunk, lines: [" \treturn nil"] }] } }), undefined);
});

test("change signals name rewritten access rules, dropped initializers, unassigned fields and removed throws", async () => {
  const { changeSignals } = await import("../dist/qa-brief.js");
  const hunk = (oldStart, newStart, lines) => ({ header: `@@ -${oldStart} +${newStart} @@`, oldStart, newStart, newCount: lines.length, lines });
  const policy = hunk(10, 10, [" allow(User, \"copy\", Document, (actor, document) =>", "   and(", "-    can(actor, \"update\", document),",
    "-    isTeamAdmin(actor, document),", "+    can(actor, \"read\", document),", "+    can(actor, \"create\", actor.team)", "   )"]);
  assert.match(changeSignals({ path: "server/policies.ts", hunks: { minimal: [policy] } }),
    /rewrites access conditions at base 12: drops `can\(actor, "update", document\)`, `isTeamAdmin\(actor, document\)`, adds `can\(actor, "read", document\)`, `can\(actor, "create", actor\.team\)`; check who loses and who gains access/);

  const literal = hunk(40, 40, ["   line := &Line{", "-\t\tType:    LineSection,", "-\t\tContent: \" \",", "+\t\tType: LineSection,", "   }"]);
  const head = ["package diff", ...Array(38).fill(""), "\tline := &Line{", "\t\tType: LineSection,", "\t}", "func marker(l *Line) string { return l.Content[0:1] }"];
  assert.match(changeSignals({ path: "diff.go", hunks: { minimal: [literal] } }, head),
    /drops `Content` at base 42 \(still read at 43: `func marker\(l \*Line\) string \{ return l\.Content\[0:1\] \}`\) from an initializer; that read now gets the default value/);
  assert.doesNotMatch(changeSignals({ path: "diff.go", hunks: { minimal: [literal] } }, head.slice(0, 42)) ?? "", /drops/);
  // A function removed whole is not a dropped initializer, and parameter types are not values.
  const removedFunction = hunk(5, 5, ["-function sync(", "-  url: string,", "-  options: { retry: 1, delay: 2 },", "-) {}"]);
  assert.equal(changeSignals({ path: "sync.ts", hunks: { minimal: [removedFunction] } }, ["const read = config.url;"]), undefined);

  const struct = ["package diff", "", "type Detail struct {", "\tready bool", "\tleftCount int", "}", "",
    "func prepare() (ret Detail) {", "\tvar leftCount int", "\tleftCount = count()", "\tret.ready = true", "\treturn ret", "}", "",
    "func tail(detail Detail) int {", "\treturn detail.leftCount", "}"];
  const fields = hunk(3, 3, ["+type Detail struct {", "+\tready bool", "+\tleftCount int", "+}"]);
  assert.match(changeSignals({ path: "diff.go", hunks: { minimal: [fields] } }, struct),
    /field `leftCount` \(line 5\) is read at 16 \(`return detail\.leftCount`\) but never assigned in this file or the diff; a local of that name is set at 9 \(`var leftCount int`\)/);
  assert.doesNotMatch(changeSignals({ path: "diff.go", hunks: { minimal: [fields] } }, struct.map((line) => line.replace("\tleftCount = count()", "\tret.leftCount = count()"))) ?? "", /field `leftCount`/);
  assert.doesNotMatch(changeSignals({ path: "diff.go", hunks: { minimal: [fields] } }, struct, ["\t\tleftCount: 2,"]) ?? "", /field `leftCount`/);
  assert.doesNotMatch(changeSignals({ path: "diff.go", hunks: { minimal: [fields] } }, struct, ["\tout := Detail{ready: true, leftCount: 2}"]) ?? "", /field `leftCount`/);
  const tsClass = ["export class Job {", "  retries: number;", "  run() { return this.retries > 0; }", "}"];
  assert.match(changeSignals({ path: "job.ts", hunks: { minimal: [hunk(2, 2, ["+  retries: number;"])] } }, tsClass), /field `retries` \(line 2\) is read at 3/);
  assert.doesNotMatch(changeSignals({ path: "job.ts", hunks: { minimal: [hunk(2, 2, ["+  retries: number;"])] } },
    ["export class Job {", "  retries: number;", "  constructor() { this.retries = 3; }", "  run() { return this.retries > 0; }", "}"]) ?? "", /field/);

  const thrown = hunk(80, 80, ["   } else {", "-    throw new SyncError(\"missing events\");", "+    await status.markPending(id);", "   }"]);
  assert.match(changeSignals({ hunks: { minimal: [thrown] } }), /removes a throw or error exit at base 81: that case now continues, so check the state it leaves/);
  assert.match(changeSignals({ hunks: { minimal: [hunk(5, 5, ["+  if (left < 0) throw new InvalidInputError(\"too large\");"])] } }), /adds a throw or error exit at 5 \(InvalidInputError\)/);
});

test("initializer signals inline each reading site and keep snippets bounded", async () => {
  const { changeSignals } = await import("../dist/qa-brief.js");
  const hunk = { header: "@@ -1,5 +1,3 @@", oldStart: 1, newStart: 1, newCount: 3,
    lines: [" const config = {", "-  retries: 3,", "-  timeout: 30,", "   enabled: true,", " };"] };
  const head = ["const config = {", "  enabled: true,", "};", "consume(config.retries);", `consume(config.timeout, '${"x".repeat(120)}');`];
  const output = changeSignals({ path: "config.js", hunks: { minimal: [hunk] } }, head);
  assert.match(output, /`retries` at base 2 \(still read at 4: `consume\(config\.retries\);`\)/);
  assert.match(output, /`timeout` at base 3 \(still read at 5: `[^`]{1,64}\.\.\.`\)/);
  assert.ok(output.length <= 640);
  assert.match(changeSignals({ path: "config.js", hunks: { minimal: [hunk] } }, head.slice(0, 3), ["consume(config.retries);"]), /still read at an added line/);
  assert.match(changeSignals({ path: "config.py", hunks: { minimal: [hunk] } }, head), /consume\(config\.retries\)/);
});

test("async condition signals bind same-file calls and distinguish each awaited call", async () => {
  const { changeSignals } = await import("../dist/qa-brief.js");
  const head = ["async function permitted(actor) { return Boolean(actor); }", "const available = async () => false;", "async function gate(actor) {",
    "  if (await permitted(actor) || permitted(actor)) return true;", "  while (!available()) break;", "}"];
  const hunk = { header: "@@ -4,2 +4,2 @@", oldStart: 4, newStart: 4, newCount: 2, lines: head.slice(3, 5).map(line => `+${line}`) };
  for (const file of ["gate.ts", "gate.mjs"]) {
    const output = changeSignals({ path: file, hunks: { minimal: [hunk] } }, head);
    assert.match(output, /checks unawaited async call `permitted` in a condition at 4/);
    assert.match(output, /checks unawaited async call `available` in a condition at 5/);
    assert.match(output, /a Promise is always truthy/);
  }
});

test("async condition signals exclude shadows, awaited calls, comparisons and non-code", async () => {
  const { changeSignals } = await import("../dist/qa-brief.js");
  const cases = [
    ["async function permitted() { return true; }", "async function gate() {", "  if (await permitted()) return true;", "}"],
    ["async function permitted() { return true; }", "function gate(permitted) {", "  if (permitted()) return true;", "}"],
    ["async function permitted() { return true; }", "function gate() {", "  const permitted = () => true;", "  if (permitted()) return true;", "}"],
    ["async function permitted() { return true; }", "function gate(service) {", "  if (service.permitted()) return true;", "}"],
    ["async function permitted() { return true; }", "function gate(saved) {", "  if (permitted() === saved) return true;", "}"],
    ["async function permitted() { return true; }", "function gate() {", "  if (true) permitted();", "}"],
    ["const sample = `async function permitted() { return true; }`;", "function gate() {", "  if (permitted()) return true;", "}"],
    ["/* async function permitted() { return true; } */", "function gate() {", "  if (permitted()) return true;", "}"],
    ["let permitted = async () => true;", "permitted = () => false;", "if (permitted()) run();"],
    ["async function* permitted() { yield true; }", "if (permitted()) run();"],
    ["import { permitted } from './elsewhere';", "if (permitted()) run();"],
    ["async function permitted() { return true; }", "function gate( {", "if (permitted()) run();"],
  ];
  for (const head of cases) {
    const hunk = { header: "@@ -1 +1 @@", oldStart: 1, newStart: 1, newCount: head.length, lines: head.map(line => `+${line}`) };
    assert.doesNotMatch(changeSignals({ path: "gate.ts", hunks: { minimal: [hunk] } }, head) ?? "", /unawaited async call/, head.join("\n"));
  }
  const head = ["async function permitted() { return true; }", "if (permitted()) run();"];
  const unchanged = { header: "@@ -1 +1 @@", oldStart: 1, newStart: 1, newCount: 1, lines: [`+${head[0]}`] };
  assert.doesNotMatch(changeSignals({ path: "gate.ts", hunks: { minimal: [unchanged] } }, head) ?? "", /unawaited async call/);
  const added = { ...unchanged, newCount: 2, lines: head.map(line => `+${line}`) };
  assert.doesNotMatch(changeSignals({ path: "gate.py", hunks: { minimal: [added] } }, head) ?? "", /unawaited async call/);
});

async function lifecycleChange(before, after, file = "lifetime.ts") {
  const { changeSignals } = await import("../dist/qa-brief.js");
  const base = before.split("\n"), head = after.split("\n");
  let first = 0, last = 0;
  while (first < base.length && first < head.length && base[first] === head[first]) first++;
  while (last < base.length - first && last < head.length - first && base.at(-last - 1) === head.at(-last - 1)) last++;
  const oldRows = base.slice(first, base.length - last), newRows = head.slice(first, head.length - last);
  const hunk = { header: "@@ lifetime @@", oldStart: first + (oldRows.length ? 1 : 0),
    newStart: first + (newRows.length ? 1 : 0), newCount: newRows.length,
    lines: [...oldRows.map(line => `-${line}`), ...newRows.map(line => `+${line}`)] };
  return changeSignals({ path: file, hunks: { minimal: [hunk] } }, head) ?? "";
}

test("lifecycle signals cite changed timers and subscriptions without claiming a leak", async () => {
  for (const [statement, resource, cleanup] of [
    ["const timer = setInterval(tick, 100);", "setInterval", "clearInterval"],
    ["setTimeout(flush, 100);", "setTimeout", "clearTimeout"],
    ["const subscription = updates.subscribe(render);", "subscribe", "unsubscribe"],
  ]) {
    const output = await lifecycleChange("export function mount(updates) {\n}", `export function mount(updates) {\n  ${statement}\n}`);
    assert.match(output, new RegExp(`lifecycle:.*${resource}.*at 2.*${cleanup}`));
    assert.ok(output.includes(statement));
    assert.match(output, /check teardown or ownership/);
    assert.doesNotMatch(output, /memory leak|will leak|is broken/i);
  }
});

test("lifecycle signals detect removed cleanup while acquisitions stay unchanged", async () => {
  for (const [acquire, release] of [
    ["const timer = setTimeout(flush, 100);", "clearTimeout(timer);"],
    ["const subscription = updates.subscribe(render);", "subscription.unsubscribe();"],
    ["target.addEventListener('change', render);", "target.removeEventListener('change', render);"],
  ]) {
    const after = `export function mount(target, updates) {\n  ${acquire}\n}`;
    const before = after.replace("\n}", `\n  return () => {\n    ${release}\n  };\n}`);
    const output = await lifecycleChange(before, after);
    assert.match(output, /lifecycle:.*at 2.*cleanup removed at base 4/);
    assert.match(output, /check teardown or ownership/);
  }
});

test("lifecycle matching accepts visible cleanup and explicitly transferred ownership", async () => {
  for (const body of [
    "  const timer = setInterval(tick, 100);\n  return () => clearInterval(timer);",
    "  const timer = setTimeout(flush, 100);\n  clearTimeout(timer);",
    "  const subscription = updates.subscribe(render);\n  return () => subscription.unsubscribe();",
    "  const timer = setInterval(tick, 100);\n  return timer;",
    "  return updates.subscribe(render);",
    "  const timer = setTimeout(flush, 100);\n  owner.track(timer);",
    "  const subscription = updates.subscribe(render);\n  owner.subscription = subscription;",
    "  this.timer = setInterval(tick, 100);",
    "  return setTimeout(flush, 100);",
  ]) {
    const output = await lifecycleChange("function mount(updates, owner) {\n}", `function mount(updates, owner) {\n${body}\n}`);
    assert.doesNotMatch(output, /lifecycle:/, body);
  }
});

test("listener cleanup matches target, event, callback and capture rather than method names", async () => {
  const acquire = "  target.addEventListener('change', render);";
  for (const release of [
    "  return () => target.removeEventListener('change', render);",
    "  return () => target.removeEventListener('change', render, false);",
    "  return () => target.removeEventListener('change', render, { capture: false });",
  ]) assert.doesNotMatch(await lifecycleChange("function mount(target, render) {\n}", `function mount(target, render) {\n${acquire}\n${release}\n}`), /lifecycle:/);
  for (const release of [
    "  other.removeEventListener('change', render);",
    "  target.removeEventListener('click', render);",
    "  target.removeEventListener('change', other);",
    "  target.removeEventListener('change', render, true);",
    "  target.removeEventListener('change', () => render());",
    "  function unrelated() { target.removeEventListener('change', render); }",
  ]) assert.match(await lifecycleChange("function mount(target, render, other) {\n}", `function mount(target, render, other) {\n${acquire}\n${release}\n}`), /lifecycle:.*addEventListener.*removeEventListener/, release);
  for (const options of ["{ once: true }", "{ signal: controller.signal }", "options"]) {
    assert.doesNotMatch(await lifecycleChange("function mount(target, render, controller, options) {\n}",
      `function mount(target, render, controller, options) {\n  target.addEventListener('change', render, ${options});\n}`), /lifecycle:/, options);
  }
});

test("lifecycle matching keeps shadowed bindings and unrelated function scopes separate", async () => {
  for (const body of [
    "  const timer = setInterval(tick, 100);\n  function unrelated(timer) { clearInterval(timer); }",
    "  const timer = setInterval(tick, 100);\n  return (timer) => clearInterval(timer);",
    "  const timer = setTimeout(flush, 100);\n  clearInterval(timer);",
    "  const a = updates.subscribe(render);\n  const b = other.subscribe(render);\n  b.unsubscribe();",
    "  const timer = setInterval(tick, 100);\n  function clearInterval() {}\n  clearInterval(timer);",
  ]) assert.match(await lifecycleChange("function mount(updates, other) {\n}", `function mount(updates, other) {\n${body}\n}`), /lifecycle:/, body);
  const shadowed = "function mount(setInterval) {\n  const timer = setInterval(tick, 100);\n}";
  assert.doesNotMatch(await lifecycleChange("function mount(setInterval) {\n}", shadowed), /lifecycle:/);
});

test("lifecycle signals exclude non-code, invalid syntax, unsupported ownership and unchanged acquisitions", async () => {
  for (const body of [
    "  // setInterval(tick, 100);",
    "  const example = 'target.addEventListener(\"change\", render)';",
    "  const example = `updates.subscribe(render)`;",
    "  function mount( { setInterval(tick, 100);",
    "  const timers = { setInterval() {} };\n  timers.setInterval(tick, 100);",
  ]) assert.doesNotMatch(await lifecycleChange("function mount() {\n}", `function mount() {\n${body}\n}`), /lifecycle:/, body);
  const before = "function mount() {\n  const timer = setInterval(tick, 100);\n  show('old');\n}";
  assert.doesNotMatch(await lifecycleChange(before, before.replace("'old'", "'new'")), /lifecycle:/);
  assert.doesNotMatch(await lifecycleChange("function mount() {\n}", "function mount() {\n  setInterval(tick, 100);\n}", "sample.py"), /lifecycle:/);
});

test("lifecycle matching recognizes callable teardown and object-shaped ownership transfer", async () => {
  for (const body of [
    "  const stop = updates.subscribe(render);\n  return () => stop();",
    "  const timer = setInterval(tick, 100);\n  return { timer };",
    "  const timer = setTimeout(flush, 100);\n  owner.track({ timer });",
  ]) assert.doesNotMatch(await lifecycleChange("function mount(updates, owner) {\n}", `function mount(updates, owner) {\n${body}\n}`), /lifecycle:/, body);
});

test("lifecycle matching does not mistake reassigned listener identities for cleanup", async () => {
  for (const assignment of ["target = other;", "render = other;"]) {
    const body = `function mount(target, render, other) {\n  target.addEventListener('change', render);\n  ${assignment}\n  target.removeEventListener('change', render);\n}`;
    assert.match(await lifecycleChange("function mount(target, render, other) {\n}", body), /lifecycle:.*removeEventListener/);
  }
});

test("lifecycle signals follow effect-local ownership in TSX without crossing sibling effects", async () => {
  const before = "export function Widget() {\n  return <div />;\n}";
  const after = "export function Widget() {\n  useEffect(() => {\n    const timer = setInterval(tick, 100);\n    return () => clearInterval(timer);\n  }, []);\n  useEffect(() => {\n    setTimeout(flush, 100);\n  }, []);\n  return <div />;\n}";
  const output = await lifecycleChange(before, after, "widget.tsx");
  assert.match(output, /lifecycle: `setTimeout` at 7/);
  assert.doesNotMatch(output, /lifecycle: `setInterval`/);
});

test("lifecycle signals retain the base location when a multiline cleanup argument is replaced", async () => {
  const before = "function mount(other) {\n  const timer = setInterval(tick, 100);\n  clearInterval(\n    timer\n  );\n}";
  assert.match(await lifecycleChange(before, before.replace("    timer", "    other")), /lifecycle:.*at 2.*cleanup removed at base 3/);
});

test("lifecycle signals distinguish two acquisitions sharing one unchanged line", async () => {
  const before = "function mount() {\n  const a = setTimeout(tick, 100); const b = setTimeout(flush, 200);\n  clearTimeout(a);\n  clearTimeout(b);\n}";
  assert.match(await lifecycleChange(before, before.replace("  clearTimeout(b);\n", "")), /lifecycle:.*at 2.*cleanup removed at base 4/);
});

test("lifecycle signals stay bounded and do not flag cleanup moved within its scope", async () => {
  const before = "function mount() {\n  const timer = setInterval(tick, 100);\n  clearInterval(timer);\n  ready();\n}";
  const after = "function mount() {\n  const timer = setInterval(tick, 100);\n  ready();\n  clearInterval(timer);\n}";
  assert.doesNotMatch(await lifecycleChange(before, after), /lifecycle:/);
  const output = await lifecycleChange("function mount() {\n}", "function mount() {\n" + Array.from({ length: 10 }, (_, i) =>
    `  const timer${i} = setInterval(tick, ${i});`).join("\n") + "\n}");
  assert.ok(output.length <= 640);
  assert.equal((output.match(/lifecycle:/g) ?? []).length, 2);
});

test("qa brief retains lifecycle signals for removed cleanup in a real multi-hunk diff", async () => {
  const before = "export function mount(target, render) {\n  target.addEventListener('change', render);\n" + Array.from({ length: 18 }, (_, i) =>
    `  const value${i} = ${i};`).join("\n") + "\n  return () => {\n    target.removeEventListener('change', render);\n  };\n}\n";
  const after = before.replace("const value0 = 0", "const value0 = 1").replace("    target.removeEventListener('change', render);\n", "");
  const { root } = await repository({ "src/widget.ts": before }, { "src/widget.ts": after });
  const output = await brief(root);
  assert.match(output, /lifecycle:.*addEventListener.*at 2.*cleanup removed at base 22/);
  assert.match(output, /Static analysis only: no tests were run, no LLM was called/);
  assert.ok(Buffer.byteLength(output) <= 24000);
});

test("state drafts connect literal guards and writes with exact evidence, not a specification", async () => {
  for (const [guard, write, expected] of [
    ["phase === 'idle'", "phase = 'running'", /`phase`.*idle.*running.*guard 2.*write 3/],
    ["job.mode === 'open'", "job.mode = 'closed'", /`job.mode`.*open.*closed.*guard 2.*write 3/],
    ["enabled === false", "enabled = true", /`enabled`.*false.*true.*guard 2.*write 3/],
  ]) {
    const output = await lifecycleChange("function advance(phase, job, enabled) {\n}",
      `function advance(phase, job, enabled) {\n  if (${guard}) {\n    ${write};\n  }\n}`);
    assert.match(output, /state draft:/);
    assert.match(output, expected);
    assert.match(output, /review intended transition/);
    assert.doesNotMatch(output, /invalid transition|is broken|specification proves/i);
  }
});

test("state drafts retain switch cases and changed guards around unchanged writes", async () => {
  const before = "function advance(phase) {\n  if (phase === 'idle') {\n    phase = 'running';\n  }\n}";
  assert.match(await lifecycleChange(before, before.replace("=== 'idle'", "=== 'paused'")), /state draft:.*paused.*running.*guard 2.*write 3/);
  const after = "function advance(phase) {\n  switch (phase) {\n    case 'running':\n      phase = 'done';\n      break;\n  }\n}";
  assert.match(await lifecycleChange("function advance(phase) {\n}", after), /state draft:.*running.*done.*guard 3.*write 4/);
});

test("state drafts bind instance fields to their named class", async () => {
  const before = "class Worker {\n  advance() {\n  }\n}";
  const after = "class Worker {\n  advance() {\n    if (this.mode === 'idle') this.mode = 'running';\n  }\n}";
  assert.match(await lifecycleChange(before, after), /state draft: `this.mode`.*idle.*running.*guard 3.*write 3/);
});

test("state drafts expose removed guard evidence without claiming the write was deleted", async () => {
  const before = "function advance(phase) {\n  if (phase === 'idle') {\n    phase = 'running';\n  }\n}";
  const after = "function advance(phase) {\n    phase = 'running';\n}";
  const output = await lifecycleChange(before, after);
  assert.match(output, /state draft removed:.*idle.*running.*base guard 2.*base write 3/);
  assert.match(output, /review replacement/);
  assert.doesNotMatch(output, /write was deleted|always reaches/);
});

test("state drafts stop at competing writes and asynchronous gaps", async () => {
  for (const middle of ["phase = 'paused';", "await wait();"]) {
    const after = `async function advance(phase) {\n  if (phase === 'idle') {\n    ${middle}\n    phase = 'running';\n  }\n}`;
    const output = await lifecycleChange("async function advance(phase) {\n}", after);
    assert.match(output, /state draft unresolved:/);
    assert.doesNotMatch(output, /state draft:.*idle.*running/);
    assert.match(output, /human review/);
  }
});

test("state drafts exclude unrelated, shadowed, delayed and unsupported state evidence", async () => {
  for (const body of [
    "  if (phase === 'idle') { other = 'running'; }",
    "  if (phase === 'idle') { const phase = 'paused'; phase = 'running'; }",
    "  if (phase === 'idle') { return () => { phase = 'running'; }; }",
    "  if (phase === 'idle' || phase === 'paused') { phase = 'running'; }",
    "  if (phase === 'idle') {} else { phase = 'running'; }",
    "  // if (phase === 'idle') phase = 'running';",
    "  const example = `if (phase === 'idle') phase = 'running'`;",
    "  if (phase === START) { phase = next(); }",
    "  if (job.mode === 'open') { job = other; job.mode = 'closed'; }",
  ]) assert.doesNotMatch(await lifecycleChange("function advance(phase, other, job) {\n}",
    `function advance(phase, other, job) {\n${body}\n}`), /state draft:/, body);
  const before = "function advance(phase) {\n  if (phase === 'idle') phase = 'running';\n  show('old');\n}";
  assert.doesNotMatch(await lifecycleChange(before, before.replace("'old'", "'new'")), /state draft/);
});

test("state drafts do not treat coercive guards, mutation or case fallthrough as a proven edge", async () => {
  assert.doesNotMatch(await lifecycleChange("function advance(phase) {\n}",
    "function advance(phase) {\n  if (phase == 'idle') phase = 'running';\n}"), /state draft:/);
  for (const body of [
    "  if (phase === 'idle') { phase++; phase = 'running'; }",
    "  switch (phase) { case 'idle': case 'paused': phase = 'running'; }",
  ]) {
    const output = await lifecycleChange("function advance(phase) {\n}", `function advance(phase) {\n${body}\n}`);
    assert.match(output, /state draft unresolved:/);
    assert.doesNotMatch(output, /state draft:/);
  }
});

test("shared Map scope hints compare key inputs with value inputs rather than names", async () => {
  for (const [parameter, load] of [["region", "loadText(region, id)"], ["context", "fetchRecord(context.owner, id)"]]) {
    const before = `const memo = new Map();\nasync function read(${parameter}, id) {\n  return ${load};\n}`;
    const after = `const memo = new Map();\nasync function read(${parameter}, id) {\n  const hit = memo.get(id);\n  if (hit) return hit;\n  const value = await ${load};\n  memo.set(id, value);\n  return value;\n}`;
    const output = await lifecycleChange(before, after);
    assert.match(output, /shared Map scope: `memo`.*module 1.*key read 3.*write 6/);
    assert.ok(output.includes(parameter === "context" ? "context.owner" : "region"));
    assert.match(output, /value 5.*review key scope/);
    assert.doesNotMatch(output, /data leak|cross-user|unsafe cache/i);
  }
});

test("shared Map scope follows constant key and value aliases with field-sensitive inputs", async () => {
  const before = "const memo = new Map();\nfunction read(context, id) {\n  return fetchRecord(context.owner, id);\n}";
  const after = "const memo = new Map();\nfunction read(context, id) {\n  const key = context.item;\n  const hit = memo.get(key);\n  if (hit) return hit;\n  const owner = context.owner;\n  const value = fetchRecord(owner, id);\n  memo.set(key, value);\n  return value;\n}";
  const output = await lifecycleChange(before, after);
  assert.match(output, /shared Map scope:.*context.owner.*id.*value 7/);
  const scoped = after.replace("const key = context.item;", "const key = `${context.owner}:${id}`;");
  assert.doesNotMatch(await lifecycleChange(before, scoped), /shared Map scope:/);
});

test("shared Map scope checks a changed loader even when cache reads and writes are unchanged", async () => {
  const before = "const memo = new Map();\nfunction read(owner, id) {\n  const hit = memo.get(id);\n  if (hit) return hit;\n  const value = fetchRecord(id);\n  memo.set(id, value);\n  return value;\n}";
  assert.match(await lifecycleChange(before, before.replace("fetchRecord(id)", "fetchRecord(owner, id)")), /shared Map scope:.*owner.*value 5/);
});

test("shared Map scope excludes local maps, bound shadows, complete keys and constant values", async () => {
  for (const after of [
    "function read(owner, id) {\n  const memo = new Map();\n  const hit = memo.get(id);\n  const value = fetchRecord(owner, id);\n  memo.set(id, value);\n}",
    "const memo = new Map();\nfunction read(memo, owner, id) {\n  const hit = memo.get(id);\n  const value = fetchRecord(owner, id);\n  memo.set(id, value);\n}",
    "const Map = Custom;\nconst memo = new Map();\nfunction read(owner, id) {\n  const hit = memo.get(id);\n  const value = fetchRecord(owner, id);\n  memo.set(id, value);\n}",
    "const memo = new Map();\nfunction read(owner, id) {\n  const key = `${owner}:${id}`;\n  const hit = memo.get(key);\n  const value = fetchRecord(owner, id);\n  memo.set(key, value);\n}",
    "const memo = new Map();\nfunction read(id) {\n  const hit = memo.get(id);\n  memo.set(id, 'constant');\n}",
    "const memo = new Map();\nfunction read(owner, id) {\n  memo.clear();\n  const hit = memo.get(id);\n  const value = fetchRecord(owner, id);\n  memo.set(id, value);\n}",
    "// const memo = new Map();\nconst example = 'memo.get(id); memo.set(id, fetchRecord(owner, id))';",
  ]) assert.doesNotMatch(await lifecycleChange("export {};", after), /shared Map scope:/, after);
});

test("shared Map scope does not guess through mutable or computed dependencies", async () => {
  for (const key of ["let key = id;", "const key = context[field];", "const key = makeKey(owner, id);"]) {
    const after = `const memo = new Map();\nfunction read(owner, id, context, field) {\n  ${key}\n  const hit = memo.get(key);\n  const value = fetchRecord(owner, id);\n  memo.set(key, value);\n}`;
    assert.doesNotMatch(await lifecycleChange("export {};", after), /shared Map scope:/, key);
  }
});

test("shared Map scope handles primitive key spellings and does not trust reset across await", async () => {
  const after = "const memo = new Map();\nasync function read(owner, id) {\n  memo.clear();\n  await wait();\n  const hit = memo.get('fixed');\n  const value = fetchRecord(owner, id);\n  memo.set(\"fixed\", value);\n}";
  assert.match(await lifecycleChange("export {};", after), /shared Map scope:.*owner.*id/);
});

test("shared Map scope abstains when the Map methods are replaced", async () => {
  const after = "const memo = new Map();\nmemo.get = other;\nfunction read(owner, id) {\n  const hit = memo.get(id);\n  const value = fetchRecord(owner, id);\n  memo.set(id, value);\n}";
  assert.doesNotMatch(await lifecycleChange("export {};", after), /shared Map scope:/);
});

test("qa brief retains state and shared Map evidence as static review drafts", async () => {
  const before = "const memo = new Map();\nexport async function read(owner, id, phase) {\n  return fetchRecord(owner, id);\n}\n";
  const after = "const memo = new Map();\nexport async function read(owner, id, phase) {\n  if (phase === 'idle') phase = 'running';\n  const hit = memo.get(id);\n  if (hit) return hit;\n  const value = await fetchRecord(owner, id);\n  memo.set(id, value);\n  return value;\n}\n";
  const { root } = await repository({ "src/reader.ts": before }, { "src/reader.ts": after });
  const output = await brief(root);
  assert.match(output, /state draft:.*idle.*running/);
  assert.match(output, /shared Map scope:.*owner/);
  assert.match(output, /Static analysis only: no tests were run, no LLM was called/);
  assert.ok(Buffer.byteLength(output) <= 24000);
});

test("each caller's handling of an error is read from its function", async () => {
  const { callGuard } = await import("../dist/qa-brief.js");
  const js = ["async function load(id) {", "  try {", "    const where = build(id);", "  } catch (error) {", "    report(error);", "    build(id);", "  }", "  return build(id);", "}",
    "const loadLater = (id) => fetchAll(id)", "  .then(build)", "  .catch(report);", "class Store {", "  get(id) {", "    if (id) {", "      return build(id);", "    }", "  }", "}"];
  assert.equal(callGuard(js, 3, "load.ts"), "inside try");
  assert.equal(callGuard(js, 6, "load.ts"), "no try/catch in its function");
  assert.equal(callGuard(js, 8, "load.ts"), "no try/catch in its function");
  assert.equal(callGuard(js, 11, "load.ts"), ".catch on the call");
  assert.equal(callGuard(js, 16, "load.ts"), "no try/catch in its function");
  const python = ["def load(item):", "    try:", "        if item:", "            build(item)", "    except ValueError:", "        build(None)", "    return build(item)"];
  assert.equal(callGuard(python, 4, "load.py"), "inside try");
  assert.equal(callGuard(python, 6, "load.py"), "no try in its function");
  assert.equal(callGuard(python, 7, "load.py"), "no try in its function");
  const go = ["func load() error {", "\tdetail, err := build()", "\tif err != nil {", "\t\treturn err", "\t}", "\t_ = build()", "\treturn build()", "}", "\tbuild()"];
  assert.equal(callGuard(go, 2, "load.go"), "err checked");
  assert.equal(callGuard(go, 6, "load.go"), "error discarded");
  assert.equal(callGuard(go, 7, "load.go"), "error returned to its caller");
  assert.equal(callGuard(go, 9, "load.go"), "error not assigned");
});

test("qa brief lists callers of a function that now throws through a changed helper, with their handling", async () => {
  const { root } = await repository({
    "src/where.ts": "export function buildWhere(filter: string[]) {\n  return filter.map((value) => ({ value }));\n}\n",
    "src/service.ts": "import { buildWhere } from './where';\nexport async function list(filter: string[]) {\n  try {\n    return buildWhere(filter);\n  } catch (error) {\n    return [];\n  }\n}\n",
    "src/export.ts": "import { buildWhere } from './where';\n// buildWhere is shared with the list view.\nexport async function exportAll(filter: string[]) {\n  const where = buildWhere(filter);\n  return where.length;\n}\n",
  }, {
    "src/where.ts": "const budget = () => {\n  let left = 100;\n  return (count: number) => {\n    left -= count;\n    if (left < 0) throw new InvalidInputError('too large');\n  };\n};\nexport function buildWhere(filter: string[]) {\n  const spend = budget();\n  spend(filter.length);\n  return filter.map((value) => ({ value }));\n}\n",
  });
  const output = await brief(root);
  assert.match(output, /buildWhere: callers \(now throws InvalidInputError here or in a changed callee;/);
  assert.match(output, /src\/service\.ts:4 in list \[inside try\]\|/);
  assert.match(output, /src\/export\.ts:4 in exportAll \[no try\/catch in its function\]\|/);
  assert.doesNotMatch(output, /src\/export\.ts:2/);
});

test("new throws reach unchanged same-file wrappers without crossing handled calls", async () => {
  for (const language of ["ts", "py"]) {
    const helper = language === "ts"
      ? "function validateCount(count: number) {\n  return count;\n}\nfunction checkBudget(count: number) {\n  return validateCount(count);\n}\nexport function inspectBatch(count: number) {\n  return checkBudget(count);\n}\nexport function safeBatch(count: number) {\n  try {\n    return validateCount(count);\n  } catch (error) {\n    return 0;\n  }\n}\n"
      : "def validate_count(count):\n    return count\n\ndef check_budget(count):\n    return validate_count(count)\n\ndef inspect_batch(count):\n    return check_budget(count)\n\ndef safe_batch(count):\n    try:\n        return validate_count(count)\n    except ValueError:\n        return 0\n";
    const consumer = language === "ts"
      ? "import { inspectBatch, safeBatch } from './capacity';\nexport function inspectOrders(count: number) {\n  return inspectBatch(count);\n}\nexport function safeOrders(count: number) {\n  return safeBatch(count);\n}\n"
      : "from capacity import inspect_batch, safe_batch\n\ndef inspect_orders(count):\n    return inspect_batch(count)\n\ndef safe_orders(count):\n    return safe_batch(count)\n";
    const changed = language === "ts" ? helper.replace("  return count;", "  if (count < 0) throw new RangeError('negative');\n  return count;")
      : helper.replace("    return count", "    if count < 0:\n        raise ValueError('negative')\n    return count");
    const { root } = await repository({ [`src/capacity.${language}`]: helper, [`src/orders.${language}`]: consumer }, { [`src/capacity.${language}`]: changed });
    const output = await brief(root);
    assert.match(output, language === "ts" ? /inspectBatch: callers \(now throws RangeError/ : /inspect_batch: callers \(now throws ValueError/);
    assert.match(output, language === "ts" ? /src\/orders\.ts:3 in inspectOrders \[no try\/catch in its function\]/ : /src\/orders\.py:4 in inspect_orders \[no try in its function\]/);
    assert.doesNotMatch(output, /safeBatch: callers \(now throws|safe_batch: callers \(now throws/);
  }
});

test("throw propagation excludes shadowed calls, comment examples and caught rejections", async () => {
  const base = "async function validateCount(count: number) {\n  return count;\n}\nexport async function safeBatch(count: number) {\n  return validateCount(count).catch(() => 0);\n}\nexport function shadowBatch(validateCount: () => number) {\n  return validateCount();\n}\nexport function sampleBatch() {\n  /*\n    validateCount(0);\n  */\n  return 0;\n}\n";
  const { root } = await repository({
    "src/capacity.ts": base,
    "src/orders.ts": "import { safeBatch, shadowBatch, sampleBatch } from './capacity';\nexport function inspectOrders() {\n  return [safeBatch(0), shadowBatch(() => 0), sampleBatch()];\n}\n",
  }, { "src/capacity.ts": base.replace("  return count;", "  if (count < 0) throw new RangeError('negative');\n  return count;") });
  const output = await brief(root);
  assert.match(output, /validateCount: callers \(now throws RangeError/);
  assert.doesNotMatch(output, /(?:safeBatch|shadowBatch|sampleBatch): callers \(now throws/);
});

test("same-file throw propagation stops after three wrapper edges", async () => {
  const base = "export function outermost(value: number) {\n  return outer(value);\n}\nfunction outer(value: number) {\n  return middle(value);\n}\nfunction middle(value: number) {\n  return inner(value);\n}\nfunction inner(value: number) {\n  return validateCount(value);\n}\nfunction validateCount(value: number) {\n  return value;\n}\n";
  const { root } = await repository({ "src/chain.ts": base }, { "src/chain.ts": base.replace("  return value;", "  if (value < 0) throw new RangeError('negative');\n  return value;") });
  const output = await brief(root);
  assert.match(output, /outer: callers \(now throws RangeError/);
  assert.doesNotMatch(output, /outermost: callers \(now throws/);
});

test("Go error returns reach existing wrappers but checked errors do not", async () => {
  const base = "package capacity\nimport \"errors\"\nfunc validateCount(value int) error {\n  return nil\n}\nfunc inspectQueue(value int) error {\n  return validateCount(value)\n}\nfunc safeQueue(value int) error {\n  err := validateCount(value)\n  if err != nil {\n    return nil\n  }\n  return nil\n}\n";
  const { root } = await repository({
    "src/capacity.go": base,
    "src/orders.go": "package capacity\nfunc inspectOrders(value int) error {\n  return inspectQueue(value)\n}\n",
  }, { "src/capacity.go": base.replace("  return nil", "  if value < 0 { return errors.New(\"negative\") }\n  return nil") });
  const output = await brief(root);
  assert.match(output, /inspectQueue: callers \(now throws or returns an error here/);
  assert.match(output, /src\/orders\.go:3 in inspectOrders \[error returned to its caller\]/);
  assert.doesNotMatch(output, /safeQueue: callers \(now throws/);
});

test("a brief that cannot fit every file still names each one with its change signals", async () => {
  const big = Array.from({ length: 900 }, (_, index) => `export const value${index} = ${index};`).join("\n");
  const { root } = await repository({
    "src/a-large.ts": "export const start = 0;\n",
    "src/z-status.ts": "export function sync(found: boolean) {\n  if (found) return 1;\n  else {\n    throw new Error('no events');\n  }\n}\n",
  }, {
    "src/a-large.ts": `${big}\n`,
    "src/z-status.ts": "export function sync(found: boolean) {\n  if (found) return 1;\n  else {\n    return markPending();\n  }\n}\n",
  });
  const output = await brief(root, ["--max-bytes", "6000"]);
  assert.ok(Buffer.byteLength(output) <= 6000);
  assert.match(output, /### src\/z-status\.ts/);
  assert.match(output, /removes a throw or error exit at base 4/);
});

test("qa brief attributes AVA async assertions to the callback of an imported runner alias", async () => {
  const testSource = [
    "import ava from 'ava';",
    "import { createQueue } from './queue.js';",
    "ava('previous test', () => {});",
    "const runQueueCase = process.env.FILTER ? ava.skip : ava;",
    "runQueueCase('clearing rejects queued work', async checks => {",
    "  const queue = createQueue();",
    "  const pending = queue.enqueue();",
    "  queue.clear();",
    "  await checks.throwsAsync(pending, { name: 'AbortError' });",
    "});",
    "function useOtherRunner(runQueueCase) {",
    "  runQueueCase('shadowed runner', () => {",
    "    createQueue();",
    "  });",
    "}",
    "ava('one-line neighbor', checks => checks.pass()); createQueue();",
    "ava('extra argument', checks => checks.pass(), createQueue());",
    "ava('next test', async checks => {",
    "  await checks.throwsAsync(Promise.reject(new Error('unrelated check')));",
    "});",
  ].join("\n");
  const original = "export function createQueue() {\n  return { enqueue: () => Promise.reject({ name: 'AbortError' }), clear: () => {} };\n}\n";
  const changed = original.replace("Promise.reject({ name: 'AbortError' })", "Promise.resolve()");
  const { root } = await repository({
    "package.json": JSON.stringify({ name: "ava-brief-fixture", type: "module" }),
    "queue.js": original,
    "test.js": testSource,
  }, { "queue.js": changed });
  const output = await brief(root);
  assert.match(output, /test\.js:5 "clearing rejects queued work"/);
  assert.match(output, /9\| await checks\.throwsAsync\(pending, \{ name: 'AbortError' \}\);/);
  assert.match(output, /^    test\.js:16$/m);
  assert.match(output, /^    test\.js:17$/m);
  assert.doesNotMatch(output, /^    test\.js:\d+ "(?:previous test|shadowed runner|one-line neighbor|extra argument)"$/m);
  assert.doesNotMatch(output, /unrelated check/);
});

test("JS and TS data rows do not signal control flow or hide executable changes", async () => {
  const { changeSignals } = await import("../dist/qa-brief.js");
  const signals = (path, lines) => changeSignals({ path, hunks: { minimal: [
    { header: "@@", oldStart: 10, newStart: 20, newCount: lines.filter(line => line.startsWith("+")).length, lines },
  ] } }) ?? "";
  for (const path of ["tokens.js", "tokens.ts", "tokens.mjs", "tokens.cts", "tokens.tsx"]) {
    const rows = ['  "catch",', "  'throw', // keyword", '  "escaped \\"throw\\"",', '  `throw`'];
    for (const sign of ["+", "-"]) {
      assert.doesNotMatch(signals(path, rows.map(row => sign + row)), /error handling|throw or error exit/);
    }
    const code = signals(path, ['+  "catch",', '+  } catch (cause) {', '+    throw new RangeError("invalid");']);
    assert.match(code, /adds error handling at 21;/);
    assert.match(code, /adds a throw or error exit at 22 \(RangeError\)/);
    assert.match(signals(path, ['+promise["catch"](handle);']), /adds error handling at 20/);
    assert.match(signals(path, ['+`${(() => { throw new Error(); })()}`,']), /adds a throw or error exit at 20/);
    assert.match(signals(path, ['-  "throw",', '-  throw new Error("missing");']), /removes a throw or error exit at base 11/);
  }
  assert.match(signals("unchanged.py", ["+  'throw',"]), /adds a throw or error exit at 20/);
});

test("new keyword strings do not give their containing function a new throw path", async () => {
  const base = "export function keywords() {\n  return [\n    'other',\n  ];\n}\n";
  const { root } = await repository({
    "src/labels.js": base,
    "src/view.js": "import { keywords } from './labels.js';\nexport function showLabels() { return keywords(); }\n",
  }, { "src/labels.js": base.replace("    'other',", "    'other',\n    'throw',\n    'catch',") });
  const output = await brief(root);
  assert.match(output, /\+4\|    'throw',/);
  assert.doesNotMatch(output, /adds error handling|adds a throw or error exit|keywords: callers \(now throws/);
});
