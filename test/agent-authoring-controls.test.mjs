import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { reviewAssertions, reviewPassingControls } from "../scripts/agent-bench/authoring-assertions.mjs";

function example(body = "const value = queue(1); assert.ok(value); assert.deepEqual(value, [1]);") {
  const source = [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { queue } from './must-not-load.mjs';",
    "test('capacity', () => {",
    "  " + body,
    "});",
    "test('overflow', () => assert.equal(queue(2), null));",
  ].join("\n");
  const sha256 = createHash("sha256").update(source).digest("hex");
  function stage(phase) {
    const failed = Number(phase === "base");
    const tests = [{ type: "test:pass", name: "capacity", line: 4 }, { type: "test:pass", name: "overflow", line: 7 }];
    if (failed) Object.assign(tests[1], { type: "test:fail", failureType: "testCodeFailure",
      error: { name: "AssertionError", code: "ERR_ASSERTION", message: "mismatch", actual: 2, expected: null } });
    return { phase, exitCode: failed, signal: null, timedOut: false, truncated: false, spawnFailed: false, malformedReceipt: false,
      tests, counts: { tests: 2, failed, passed: 2 - failed, cancelled: 0, skipped: 0, todo: 0, topLevel: 2, suites: 0 } };
  }
  const receipt = { sha256, stages: ["head", "base", "head"].map(stage) };
  const report = JSON.stringify({ findings: "Base rejects one item. Head accepts one item." });
  return { source, receipt, report };
}

function decision(input) {
  const [control] = reviewPassingControls(input).controls;
  return { id: control.id, alignment: "contradiction", field: "findings", quote: "Base rejects one item.",
    phase: "base", assertion: control.candidates[1], reason: "The one-item check passed on base and both heads." };
}

test("a passing control can contradict a base claim independently of a real fix", () => {
  const input = example();
  const { status, controls } = reviewPassingControls(input);
  assert.equal(status, "review-required");
  assert.equal(controls.length, 1);
  const [control] = controls;
  assert.equal(control.name, "capacity");
  assert.equal(control.line, 4);
  assert.equal(control.outcome, "stable");
  assert.deepEqual(control.stageIndices, [0, 1, 2]);
  assert.deepEqual(control.candidates, [
    { line: 5, column: 27, excerpt: "assert.ok(value)" },
    { line: 5, column: 45, excerpt: "assert.deepEqual(value, [1])" },
  ]);
  const rule = decision(input);
  input.review = { controls: [rule] };
  const reviewed = reviewPassingControls(input);
  assert.equal(reviewed.status, "contradiction");
  assert.deepEqual(reviewed.controls[0].review, rule);
  assert.deepEqual(reviewAssertions({ ...input, review: undefined }).events.map(event => event.outcome), ["fix"]);
  Object.assign(rule, { phase: "head", alignment: "consistent", quote: "Head accepts one item.",
    reason: "Both head runs passed the one-item check." });
  assert.equal(reviewPassingControls(input).status, "consistent");
});

test("decisions bind the exact test, receipt, claim, revision and complete source call", () => {
  for (const change of [
    input => input.report += "\n",
    input => input.receipt.stages[1].tests[1].error.actual = 3,
    input => {
      input.source += "\n";
      input.receipt.sha256 = createHash("sha256").update(input.source).digest("hex");
    },
    input => input.review.controls.pop(),
    (input, rule) => input.review.controls.push(rule),
    (_, rule) => rule.id = "another",
    (_, rule) => rule.phase = "fix",
    (_, rule) => rule.field = "impact",
    (_, rule) => rule.quote = "base rejects one item.",
    (_, rule) => rule.reason = " ",
    (_, rule) => rule.assertion = { line: 7, column: 24, excerpt: "assert.equal(queue(2), null)" },
    (_, rule) => rule.assertion.column = 27,
    (_, rule) => rule.assertion.excerpt = "assert.deepEqual(value",
  ]) {
    const input = example();
    const rule = decision(input);
    input.review = { controls: [rule] };
    change(input, rule);
    assert.equal(reviewPassingControls(input).status, "invalid-review");
  }
});

test("a passing test cannot attest to conditional, deferred, skipped or shadowed calls", () => {
  const call = "assert.equal(queue(1), 1)";
  for (const body of [
    "if (enabled) " + call, "enabled && " + call, "return; " + call, "if (disabled) return; " + call,
    "const verify = () => " + call, "try { " + call + " } catch {}", "const assert = fake; " + call,
    "assert.equal(flag ? queue(1) : 1, 1)", "assert.ok(flag || queue(1))",
    "let flag = true; assert.ok(flag ||= queue(1))",
    "let flag = false; assert.equal(flag &&= queue(1), false)",
    "let flag = 1; assert.equal(flag ??= queue(1), 1)",
    "const value = flag ? queue(1) : 1; assert.equal(value, 1)",
    "assert.equal?.(queue(1), 1)", "assert.rejects(queue(1))", "assert.fail('never')",
    "assert.equal(queue(1), '" + "x".repeat(1024) + "')",
  ]) {
    const input = example(body);
    const [control] = reviewPassingControls(input).controls;
    assert.deepEqual(control.candidates, [], body);
    input.review = { controls: [{ ...decision(input), assertion: { line: 5, column: 3, excerpt: call } }] };
    assert.equal(reviewPassingControls(input).status, "invalid-review");
    input.review.controls = [{ id: control.id, alignment: "unclear", reason: "No unconditional check." }];
    assert.equal(reviewPassingControls(input).status, "unclear");
  }
});

test("incomplete or unstable receipts cannot establish stable controls", () => {
  for (const change of [
    input => input.receipt.stages.pop(),
    input => input.receipt.stages[1].counts.skipped++,
    input => input.receipt.stages[1].tests[0].skip = true,
    input => input.receipt.stages[2].tests[0].line++,
    input => input.receipt.stages[0].phase = "base",
    input => input.source += " ",
    input => input.report = "[]",
  ]) {
    const input = example();
    change(input);
    assert.deepEqual(reviewPassingControls(input).controls, []);
  }
  const input = example();
  input.receipt.stages[1] = { ...input.receipt.stages[0], phase: "base" };
  const { controls } = reviewPassingControls(input);
  assert.equal(controls.length, 2);
  input.review = { controls: controls.map(({ id }) => ({ id, alignment: "unreported", reason: "No matching claim." })) };
  assert.equal(reviewPassingControls(input).status, "unreported");
  input.review.controls[1] = input.review.controls[0];
  assert.equal(reviewPassingControls(input).status, "invalid-review");
});
