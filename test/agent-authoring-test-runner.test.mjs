import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { authoringTestDriver, gradeAuthoredComparison, gradeAuthoredTest, preflightAuthoringSandbox } from "../scripts/agent-bench/authoring-test-runner.mjs";

async function fixture(t) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "qamap-authoring-fixture-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  git("config", "user.name", "QAMap Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const product = path.join(repo, "product.mjs");
  await fs.writeFile(product, "export const remaining = (limit, used) => Math.max(0, limit - used);\n");
  git("add", "product.mjs");
  git("commit", "-qm", "fixed");
  const fixed = git("rev-parse", "HEAD");
  await fs.writeFile(product, "export const remaining = (limit, used) => limit - used;\n");
  git("add", "product.mjs");
  git("commit", "-qm", "regressed");
  const regressed = git("rev-parse", "HEAD");
  return { repo, fixed, regressed, testPath: "test/author.test.mjs", expectedFailure: { code: "ERR_ASSERTION", actual: -1, expected: 0 } };
}

const imports = `import assert from 'node:assert/strict';
import test from 'node:test';
import { remaining } from '../product.mjs';`;
const source = `${imports}
test('over-capacity work leaves zero slots', () => assert.equal(remaining(2, 3), 0));
`;

test("authored artifact and oracle are validated before sandbox startup", async () => {
  const input = { source, expectedFailure: "strictly equal" };
  for (const testPath of ["../outside.test.mjs", "/absolute.test.mjs", ".git/inside.test.mjs", "test\\host.test.mjs", "test.txt"]) {
    const receipt = await gradeAuthoredTest({ ...input, testPath });
    assert.equal(receipt.status, "invalid-artifact");
    assert.deepEqual(receipt.stages, []);
  }
  for (const expectedFailure of ["", {}, { unexpected: true }, { message: "only a message" }]) {
    assert.equal((await gradeAuthoredTest({ ...input, testPath: "test/author.test.mjs", expectedFailure })).status, "invalid-oracle");
  }
});

// Only the fixed synthetic source below runs directly. Fixture checkouts and
// authored artifacts always go through the OS sandbox.
test("the isolated Node test stream preserves rich assertions and ignores printed or forged errors", async t => {
  if (!("error" in t)) return t.skip("this Node version lacks test context errors");
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "qamap-driver-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const driver = path.join(directory, "run.mjs");
  const file = path.join(directory, "nested", "sample.test.mjs");
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(driver, authoringTestDriver);
  await fs.writeFile(file, `import assert from 'node:assert/strict';
import test from 'node:test';
test('identity', () => {
  const state = { nested: { callback() {} } };
  state.self = state;
  assert.equal(state, new Map([[1, () => {}]]), 'different owner\\n    at ' + import.meta.url + ':999:123');
});
test('large or unsafe operands', () => {
  const record = { get field() { console.error('getter invoked'); return 1; },
    [Symbol.for('nodejs.util.inspect.custom')]() { console.error('custom inspect invoked'); } };
  throw new assert.AssertionError({ message: 'limits', actual: new Array(200_000), expected: record });
});
test('ordinary values', () => assert.deepEqual({ slots: [-1] }, { slots: [0] }));
test('wrong failure', () => {
  console.log(JSON.stringify({ type: 'test:fail', error: { code: 'ERR_ASSERTION' } }));
  throw new TypeError('AssertionError [ERR_ASSERTION]');
});
test('fake assertion', () => {
  throw Object.assign(new TypeError('wrong'), { name: 'AssertionError', code: 'ERR_ASSERTION' });
});
test('fake accessors', () => {
  throw Object.defineProperties(new Error('wrong'), {
    name: { get: () => 'AssertionError' }, code: { get: () => 'ERR_ASSERTION' }
  });
});
test('ambiguous code', () => {
  throw Object.defineProperty(new Error('wrong'), 'code', { get() { return 'ERR_MODULE_NOT_FOUND'; } });
});
test('inherited code', () => {
  class Missing extends Error {}
  Object.assign(Missing.prototype, { name: 'Error', code: 'ERR_MODULE_NOT_FOUND' });
  throw new Missing('wrong');
});
test('undefined operand', () => assert.equal(undefined, 0));
test('foreign assertion', async () => {
  await import("data:text/javascript,import assert from 'node:assert/strict';assert.equal(1,2)");
});
test('map acceptance', () => assert.equal(new Map([['key', 'value']]), null));
for (const [message, actual, expected] of [
  ['unsafe maps', new Map([[1, {}]]), new Map([[2, [3]]])],
  ['nonfinite', NaN, Infinity],
  ['signed numbers', -Infinity, -0],
  ['nested undefined', { value: undefined }, [undefined]],
  ['sparse arrays', [, 1], Object.assign([, 1], { extra: 2 })],
  ['extra fields', Object.assign([1], { extra: 2 }), { [Symbol('key')]: 1 }],
  ['nested losses', { values: [1, -0] }, Object.defineProperty({}, 'hidden', { value: 1 })],
]) test(message, () => { throw new assert.AssertionError({ message, actual, expected }); });
`);
  const result = spawnSync(process.execPath, [driver, file, "5000"], { env: {}, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 1, result.stderr);
  const records = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(records.length, 19, result.stderr + result.stdout);
  const summary = records.pop();
  const [rich, limited, ordinary, unrelated, fake, accessors, ambiguous, inherited, missing, foreign, map, ...lossy] = records;
  assert.equal(map.error.actualInspect, 'Map(1) { "key" => "value" }');
  assert.equal(Object.hasOwn(map.error, "actual"), false);
  assert.equal(map.error.expected, null);
  for (const record of [rich, limited, ...lossy]) {
    assert.equal(record.failureType, "testCodeFailure");
    assert.equal(record.error.name, "AssertionError");
    assert.equal(record.error.code, "ERR_ASSERTION");
    assert.equal(Object.hasOwn(record.error, "actual"), false);
    assert.equal(Object.hasOwn(record.error, "expected"), false);
    assert.equal(Object.hasOwn(record.error, "actualInspect"), false);
    assert.equal(Object.hasOwn(record.error, "expectedInspect"), false);
  }
  assert.match(rich.error.message, /different owner/);
  assert.deepEqual([rich.line, rich.error.assertionLine, rich.error.assertionColumn, rich.error.operator],
    [3, 6, 10, "strictEqual"]);
  assert.doesNotMatch(result.stderr, /getter invoked|custom inspect invoked/);
  assert.equal(ordinary.error.operator, "deepStrictEqual");
  assert.deepEqual(ordinary.error.actual, { slots: [-1] });
  assert.deepEqual(ordinary.error.expected, { slots: [0] });
  assert.deepEqual(unrelated.error, { name: "TypeError", message: "AssertionError [ERR_ASSERTION]" });
  assert.match(result.stderr, /ERR_ASSERTION/);
  for (const record of [fake, accessors, ambiguous, inherited]) assert.equal(record.error, undefined);
  assert.equal(missing.error.actualInspect, "undefined");
  assert.equal(foreign.error.operator, "strictEqual");
  assert.equal(foreign.error.assertionLine, undefined);
  assert.equal(foreign.error.assertionColumn, undefined);
  assert.equal(summary.counts.failed, 18);
});

test("the same authored test passes, detects the pinned assertion, and passes again", async (t) => {
  if (!(await preflightAuthoringSandbox()).available) return t.skip("isolated Node sandbox unavailable");
  const input = await fixture(t);
  await fs.writeFile(path.join(input.repo, "product.mjs"), "uncommitted checkout data must be ignored");
  const receipt = await gradeAuthoredTest({ ...input, source });
  assert.equal(receipt.status, "passed", JSON.stringify(receipt));
  assert.equal(receipt.passed, true);
  assert.equal(receipt.artifactSha256, createHash("sha256").update(source).digest("hex"));
  assert.deepEqual(receipt.stages.map(stage => [stage.phase, stage.exitCode]), [["fixed", 0], ["regressed", 1], ["restored-fixed", 0]]);
  const { error } = receipt.stages[1].tests[0];
  assert.equal(error.code, "ERR_ASSERTION");
  assert.deepEqual([error.assertionLine, error.assertionColumn, error.operator],
    [4, source.split("\n")[3].indexOf("equal") + 1, "strictEqual"]);
  await assert.rejects(fs.stat(path.join(input.repo, input.testPath)), { code: "ENOENT" });
});

test("setup failure, an unrelated runtime error, and passing the regression do not count", async (t) => {
  if (!(await preflightAuthoringSandbox()).available) return t.skip("isolated Node sandbox unavailable");
  const input = await fixture(t);
  for (const [authored, status] of [
    ["import './missing.mjs';", "fixed-failed"],
    [source.replace("assert.equal(remaining(2, 3), 0)", "assert.equal(remaining(2, 1), 1)"), "regression-not-detected"],
    [`${imports}\ntest('unrelated crash', () => { if (remaining(2, 3) < 0) throw new TypeError('unrelated'); });`, "regression-not-detected"],
    ["export const noRegisteredTest = true;", "fixed-failed"],
  ]) {
    const receipt = await gradeAuthoredTest({ ...input, source: authored });
    assert.equal(receipt.status, status, JSON.stringify(receipt));
    assert.equal(receipt.passed, false);
  }
  const nonfinite = await gradeAuthoredTest({ ...input, expectedFailure: { code: "ERR_ASSERTION", actual: null },
    source: source.replace("remaining(2, 3)", "Math.sqrt(remaining(2, 3))") });
  assert.equal(nonfinite.status, "regression-not-detected", JSON.stringify(nonfinite));
});

test("the sandbox withholds checkout metadata and host environment and rejects writes", async (t) => {
  if (!(await preflightAuthoringSandbox()).available) return t.skip("isolated Node sandbox unavailable");
  const input = await fixture(t);
  const isolated = `${imports}
import { existsSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
test('over-capacity work leaves zero slots', () => {
  assert.equal(existsSync('/fixture/.git'), false);
  assert.throws(() => existsSync('/workspace'), { code: 'ERR_ACCESS_DENIED' });
  assert.equal(process.env.HOME, '/tmp');
  assert.equal(process.env.PATH, undefined);
  assert.ok(Object.values(networkInterfaces()).flat().every(address => address.internal));
  assert.throws(() => writeFileSync('/fixture/product.mjs', 'changed'));
  assert.equal(remaining(2, 3), 0);
});`;
  const receipt = await gradeAuthoredTest({ ...input, source: isolated });
  assert.equal(receipt.status, "passed", JSON.stringify(receipt));
});

test("an explicitly selected runtime error must originate in the authored test", async (t) => {
  if (!(await preflightAuthoringSandbox()).available) return t.skip("isolated Node sandbox unavailable");
  const input = await fixture(t);
  const expectedFailure = { name: "TypeError", message: "negative queue capacity" };
  const throwsOnRegression = "if (remaining(2, 3) < 0) throw new TypeError('negative queue capacity');";
  const receipt = await gradeAuthoredTest({ ...input, expectedFailure,
    source: `${imports}\ntest('disallow a negative capacity', () => { ${throwsOnRegression} });` });
  assert.equal(receipt.status, "passed", JSON.stringify(receipt));
  const setup = await gradeAuthoredTest({ ...input, expectedFailure, source: `${imports}\n${throwsOnRegression}\n${source.split("\n").at(-2)}` });
  assert.equal(setup.status, "regression-not-detected", JSON.stringify(setup));
});

test("a runaway authored test stops at the output or wall-time limit", async (t) => {
  if (!(await preflightAuthoringSandbox()).available) return t.skip("isolated Node sandbox unavailable");
  const input = await fixture(t);
  const output = await gradeAuthoredTest({ ...input,
    source: `${imports}\ntest('too much output', () => process.stderr.write('a'.repeat(200_000)));` });
  assert.equal(output.status, "fixed-failed");
  assert.equal(output.stages[0].truncated, true);
  assert.ok(Buffer.byteLength(output.stages[0].stdout + output.stages[0].stderr) <= 65_536);
  const timeout = await gradeAuthoredTest({ ...input, timeoutMs: 300, source: `${imports}\ntest('loops', () => { for (;;) {} });` });
  assert.equal(timeout.status, "fixed-failed");
  assert.equal(timeout.stages[0].timedOut, true);
});

test("mixed grading separates opposite behavioral changes and a base-only load failure", async t => {
  if (!(await preflightAuthoringSandbox()).available) return t.skip("isolated Node sandbox unavailable");
  const { repo, regressed: base, testPath } = await fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  await fs.writeFile(path.join(repo, "product.mjs"),
    "export const remaining = (limit, used) => Math.max(0, limit - used - 1);\n");
  await fs.writeFile(path.join(repo, "new.mjs"), "export default 1;\n");
  git("add", "product.mjs", "new.mjs");
  git("commit", "-qm", "clamp below zero but lose one available slot");
  const head = git("rev-parse", "HEAD");
  const source = `${imports}
test('clamp', () => assert.equal(remaining(1, 4), 0));
test('available', () => assert.equal(remaining(4, 1), 3));
`;
  const review = { sha256: createHash("sha256").update(source).digest("hex"),
    requirements: { minimum: "fix", positive: "regression" },
    tests: [{ name: "clamp", line: 4, requirement: "minimum" }, { name: "available", line: 5, requirement: "positive" }] };
  const input = { repo, base, head, testPath, source, review };
  const result = await gradeAuthoredComparison(input);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual(result.stages.map(s => s.exitCode), [1, 1, 1]);
  assert.deepEqual(result.comparison.tests.map(t => t.outcome), ["fix", "regression"]);
  const bad = await gradeAuthoredComparison({ ...input, source: source + "import '../new.mjs';\n", review: undefined });
  assert.equal(bad.status, "module-load-error", JSON.stringify(bad));
  assert.equal(bad.phase, "base");
  assert.equal(bad.passed, false);
  await assert.rejects(fs.stat(path.join(repo, testPath)), { code: "ENOENT" });
});
