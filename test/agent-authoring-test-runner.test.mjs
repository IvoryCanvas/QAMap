import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gradeAuthoredComparison, gradeAuthoredTest, preflightAuthoringSandbox } from "../scripts/agent-bench/authoring-test-runner.mjs";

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

test("the same authored test passes, detects the pinned assertion, and passes again", async (t) => {
  if (!(await preflightAuthoringSandbox()).available) return t.skip("isolated Node sandbox unavailable");
  const input = await fixture(t);
  await fs.writeFile(path.join(input.repo, "product.mjs"), "uncommitted checkout data must be ignored");
  const receipt = await gradeAuthoredTest({ ...input, source });
  assert.equal(receipt.status, "passed", JSON.stringify(receipt));
  assert.equal(receipt.passed, true);
  assert.equal(receipt.artifactSha256, createHash("sha256").update(source).digest("hex"));
  assert.deepEqual(receipt.stages.map(stage => [stage.phase, stage.exitCode]), [["fixed", 0], ["regressed", 1], ["restored-fixed", 0]]);
  assert.equal(receipt.stages[1].tests[0].error.code, "ERR_ASSERTION");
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
