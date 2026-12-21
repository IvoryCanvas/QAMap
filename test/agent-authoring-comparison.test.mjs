import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { compareAuthoredTests } from "../scripts/agent-bench/authoring-comparison.mjs";

function fixture({ duplicate = false } = {}) {
  const tests = [
    { name: "zero", line: 4, requirement: "a" },
    { name: duplicate ? "zero" : "one", line: 4, requirement: "b" },
    { name: "two", line: 5, requirement: "c" },
  ];
  const declarations = tests.map(({ name }, index) =>
    `test("${name}", () => assert.equal(value(${index}), ${index}));`);
  const source = [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'import { value } from "./value.mjs";',
    declarations.slice(0, 2).join(" "),
    declarations[2],
  ].join("\n");
  const sha256 = createHash("sha256").update(source).digest("hex");
  const review = { sha256, requirements: { a: "fix", b: "regression", c: "stable" }, tests };
  function stage(phase, ...failures) {
    return {
      phase, exitCode: failures.length ? 1 : 0, signal: null, timedOut: false, truncated: false,
      spawnFailed: false, malformedReceipt: false, stderr: "",
      counts: {
        tests: 3, failed: failures.length, passed: 3 - failures.length,
        cancelled: 0, skipped: 0, todo: 0, topLevel: 3, suites: 0,
      },
      tests: tests.map(({ name, line }, index) => failures.includes(index) ? {
        type: "test:fail", name, line, failureType: "testCodeFailure",
        error: { name: "AssertionError", code: "ERR_ASSERTION", message: "values differ" },
      } : { type: "test:pass", name, line }),
    };
  }
  const stages = [stage("head", 1), stage("base", 0), stage("head", 1)];
  return { input: { source, review, receipt: { sha256, stages } }, stage };
}

test("matches mixed outcomes by name and line across reordered runs with equal failure counts", () => {
  const { input } = fixture();
  input.receipt.stages[1].tests.reverse();
  input.receipt.stages[2].tests.reverse();
  const result = compareAuthoredTests(input);
  assert.equal(result.passed, true);
  assert.equal(result.status, "passed");
  assert.deepEqual(result.tests.map(({ name, line, outcome }) => [name, line, outcome]).sort(), [
    ["one", 4, "regression"], ["two", 5, "stable"], ["zero", 4, "fix"],
  ]);
});

test("requires unambiguous identities and review coverage of failures and obligations", () => {
  assert.equal(compareAuthoredTests(fixture({ duplicate: true }).input).passed, false);
  for (const change of [
    (input) => delete input.review,
    ({ review }) => {
      review.tests.splice(1, 1);
      delete review.requirements.b;
    },
    ({ review }) => review.requirements.d = "fix",
    ({ review }) => review.tests[0].requirement = "unknown",
    ({ review }) => review.requirements.a = "regression",
    ({ receipt }) => receipt.stages[1].tests[0].error.code = "ERR_UNKNOWN",
    ({ receipt }) => receipt.stages[0].tests[1].name = "unreviewed",
    ({ receipt }) => receipt.stages[1].tests[0].line++,
  ]) {
    const { input } = fixture();
    change(input);
    assert.equal(compareAuthoredTests(input).passed, false, String(change));
  }
});

test("accepts a thrown exception only when explicitly reviewed by exact name and message", () => {
  const { input } = fixture();
  const error = { name: "TypeError", message: "invalid value" };
  input.receipt.stages[1].tests[0].error = error;
  assert.equal(compareAuthoredTests(input).passed, false);
  input.review.tests[0].exception = { ...error };
  assert.equal(compareAuthoredTests(input).passed, true);
  error.message += " in another operation";
  assert.equal(compareAuthoredTests(input).passed, false);
  Object.assign(error, { name: "RangeError", message: "invalid value" });
  assert.equal(compareAuthoredTests(input).passed, false);
});

test("a base import error cannot stand in for an individual failing test", () => {
  const { input } = fixture();
  const base = input.receipt.stages[1];
  base.stderr = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './value.mjs'";
  base.tests = [];
  Object.assign(base.counts, { tests: 0, failed: 0, passed: 0, topLevel: 0 });
  const result = compareAuthoredTests(input);
  assert.equal(result.passed, false);
  assert.equal(result.status, "module-load-error");
});

test("accepts explicitly reviewed stable controls with all three runs passing", () => {
  const { input, stage } = fixture();
  input.review.requirements = { a: "stable", b: "stable", c: "stable" };
  input.receipt.stages = [stage("head"), stage("base"), stage("head")];
  assert.equal(compareAuthoredTests(input).passed, true);
});

test("rejects unstable head results and a control that fails on every run", () => {
  const { input, stage } = fixture();
  input.receipt.stages[2] = stage("head", 0);
  assert.equal(compareAuthoredTests(input).passed, false);
  input.receipt.stages = [stage("head", 1, 2), stage("base", 0, 2), stage("head", 1, 2)];
  assert.equal(compareAuthoredTests(input).passed, false);
});

test("rejects incomplete runs and mismatched source digests", () => {
  for (const change of [
    (input) => input.source += "\n",
    ({ review }) => review.sha256 = "0".repeat(64),
    ({ receipt }) => receipt.sha256 = "0".repeat(64),
    ({ receipt }) => receipt.stages.pop(),
    ({ receipt }) => receipt.stages[1].phase = "head",
    ({ receipt }) => receipt.stages[2].tests[1].error.message = "different failure",
    ({ receipt }) => receipt.stages[0].malformedReceipt = true,
    ({ receipt }) => receipt.stages[1].truncated = true,
    ({ receipt }) => receipt.stages[2].timedOut = true,
    ({ receipt }) => receipt.stages[1].counts.skipped++,
    ({ receipt }) => receipt.stages[1].tests.pop(),
    ({ receipt }) => receipt.stages[0].exitCode = 0,
  ]) {
    const { input } = fixture();
    change(input);
    assert.equal(compareAuthoredTests(input).passed, false, String(change));
  }
});

test("preserves early module-load diagnostics offline, including missing named exports", () => {
  const { input } = fixture();
  input.receipt.stages.pop();
  const failure = input.receipt.stages[1].tests[0];
  failure.error = { name: "SyntaxError", message: "The requested module does not provide an export named 'value'" };
  const result = compareAuthoredTests(input);
  assert.equal(result.status, "module-load-error");
  assert.equal(result.phase, "base");
  assert.equal(result.passed, false);
  failure.error = { name: "Error", code: "MODULE_NOT_FOUND", message: "Missing module" };
  assert.equal(compareAuthoredTests(input).status, "module-load-error");
});

test("does not approve an exception when its diagnostic may have been truncated", () => {
  const { input } = fixture();
  const error = { name: "Error", message: "x".repeat(2048) };
  input.receipt.stages[1].tests[0].error = error;
  input.review.tests[0].exception = { ...error };
  assert.equal(compareAuthoredTests(input).status, "unexpected-outcome");
});
