import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { reviewAssertions } from "../scripts/agent-bench/authoring-assertions.mjs";

function example() {
  const source = [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "throw new Error('source must never execute');",
    "test('capacity', () => {",
    "  assert.deepEqual(queue(1), [1]);",
    "  assert.equal(queue(2), null);",
    "});",
    "test('guard', () => assert.ok(enabled()));",
  ].join("\n");
  const sha256 = createHash("sha256").update(source).digest("hex");
  function stage(phase) {
    const tests = [{ type: "test:pass", name: "capacity", line: 4 }, { type: "test:pass", name: "guard", line: 8 }];
    Object.assign(tests[phase === "base" ? 0 : 1], {
      type: "test:fail", failureType: "testCodeFailure",
      error: { name: "AssertionError", code: "ERR_ASSERTION", message: "mismatch",
        ...phase === "base" ? { expected: null } : { actual: false, expected: true } },
    });
    return { phase, exitCode: 1, signal: null, timedOut: false, truncated: false, spawnFailed: false, malformedReceipt: false,
      tests, counts: { tests: 2, failed: 1, passed: 1, cancelled: 0, skipped: 0, todo: 0, topLevel: 2, suites: 0 } };
  }
  const receipt = { sha256, stages: ["head", "base", "head"].map(stage) };
  const replay = structuredClone(receipt);
  for (const stage of replay.stages) {
    Object.assign(stage.tests.find(t => t.error).error, stage.phase === "base"
      ? { assertionLine: 6, assertionColumn: 10, operator: "strictEqual", actualInspect: "Map(1) { 2 => 1 }", expectedInspect: "null" }
      : { assertionLine: 8, assertionColumn: 28, operator: "==" });
    stage.tests.reverse();
  }
  const report = JSON.stringify({ findings: "The guard broke. Base accepts requests above capacity." });
  return { source, receipt, replay, report };
}

function decisions(input) {
  return { events: reviewAssertions(input).events.map(({ id, phase }) => ({
    id, alignment: "aligned", field: "findings", quote: phase === "base" ? "Base accepts requests above capacity." : "The guard broke.",
    reason: phase === "base" ? "The queue accepted the second item." : "The guard is disabled on head.",
  })) };
}

test("archived test declarations show candidates and never substitute for a recorded assertion", () => {
  const input = example();
  delete input.replay;
  const { events, status } = reviewAssertions(input);
  assert.equal(status, "review-required");
  assert.equal(events[0].location, "candidate");
  assert.equal(events[1].location, "ambiguous");
  assert.deepEqual(events[1].candidates.map(c => c.line), [5, 6]);
  assert.deepEqual(events[1].missingOperands, ["actual"]);
  assert.equal("actual" in events[1].error, false);
  assert.equal(events[1].error.expected, null);
  assert.equal(reviewAssertions({ ...input, review: decisions(input) }).status, "unverified-site");
});

test("binds each failure to its repeated stages, exact assertion and independent report decision", () => {
  const input = example();
  const review = decisions(input);
  const { status, events: [head, base] } = reviewAssertions({ ...input, review });
  assert.equal(status, "aligned");
  assert.deepEqual(head.stageIndices, [0, 2]);
  assert.deepEqual(base.stageIndices, [1]);
  assert.equal(base.line, 4);
  assert.equal(base.error.actualInspect, "Map(1) { 2 => 1 }");
  assert.deepEqual(base.candidates, [{ line: 6, column: 3, operator: "strictEqual", excerpt: "assert.equal(queue(2), null)" }]);
  input.report = JSON.stringify({ findings: "The guard broke. Base rejects requests within capacity." });
  const mismatch = decisions(input);
  Object.assign(mismatch.events[1], { alignment: "mismatch", quote: "Base rejects requests within capacity.",
    reason: "The failed assertion concerns acceptance above capacity, not rejection within it." });
  assert.equal(reviewAssertions({ ...input, review: mismatch }).status, "not-aligned");
});

test("rejects changed receipts, unresolved sites, stale and incomplete decisions", () => {
  for (const change of [
    replay => replay.sha256 = "changed",
    replay => replay.stages[1].phase = "head",
    replay => replay.stages[1].tests[1].name = "different",
    replay => replay.stages[1].tests[1].error.expected = true,
    replay => delete replay.stages[1].tests[1].error,
    replay => replay.stages[2].tests[0].error.actual = true,
    replay => replay.stages[1].truncated = true,
  ]) {
    const input = example();
    change(input.replay);
    assert.equal(reviewAssertions(input).status, "replay-mismatch");
  }
  for (const position of [{ assertionLine: 4 }, { assertionLine: 5 }, { assertionColumn: 17 }, { operator: "deepStrictEqual" }]) {
    const input = example();
    Object.assign(input.replay.stages[1].tests[1].error, position);
    assert.equal(reviewAssertions({ ...input, review: decisions(input) }).status, "unverified-site");
  }
  for (const change of [
    input => input.report += "\n",
    input => input.review.events.pop(),
    input => input.review.events[1] = input.review.events[0],
    input => input.review.events[0].quote = "Guard never broke.",
    input => input.review.events[0].reason = "",
  ]) {
    const input = example();
    input.review = decisions(input);
    change(input);
    assert.equal(reviewAssertions(input).status, "invalid-review");
  }
});

test("an unavailable operand, an omitted finding or a failure on both sides cannot align", () => {
  const input = example();
  assert.equal(reviewAssertions({ ...input, report: undefined }).status, "invalid-report");
  delete input.replay.stages[1].tests[1].error.actualInspect;
  const review = decisions(input);
  assert.equal(reviewAssertions({ ...input, review }).status, "incomplete-operands");
  review.events[1] = { id: review.events[1].id, alignment: "unreported", reason: "No discussion of over-capacity input." };
  assert.equal(reviewAssertions({ ...input, review }).status, "not-aligned");
  for (const run of [input.receipt, input.replay]) run.stages[1] = { ...run.stages[0], phase: "base" };
  const result = reviewAssertions({ ...input, review: decisions(input) });
  assert.equal(result.status, "both-failed");
  assert.deepEqual(result.events.map(e => e.phase), ["head", "base"]);
});

test("non-strict aliases, shadowed names and explicit failures have distinct evidence", () => {
  const input = example();
  const change = (from, to) => {
    input.source = input.source.replace(from, to);
    input.receipt.sha256 = input.replay.sha256 = createHash("sha256").update(input.source).digest("hex");
  };
  change("node:assert/strict", "node:assert");
  const error = input.replay.stages[1].tests[1].error;
  error.operator = "==";
  assert.equal(reviewAssertions(input).events[1].location, "recorded");
  change("assert.equal(", "assert.notEqual(");
  error.operator = "!=";
  assert.equal(reviewAssertions(input).events[1].location, "recorded");
  change("assert.notEqual(", "assert.fail(");
  error.operator = "fail";
  assert.equal(reviewAssertions(input).events[1].location, "explicit-failure");
  change("assert.fail(", "assert.equal(");
  error.operator = "==";
  change("capacity', ()", "capacity', (assert)");
  assert.equal(reviewAssertions(input).events[1].location, "unverified-site");
});

test("contradictory diagnostics and unverifiable operand text cannot establish agreement", () => {
  const input = example();
  const error = input.replay.stages[1].tests[1].error;
  error.expectedInspect = "undefined";
  assert.equal(reviewAssertions(input).status, "conflicting-operands");
  error.expectedInspect = "null";
  error.actualInspect = "unknown";
  assert.equal(reviewAssertions({ ...input, review: decisions(input) }).status, "incomplete-operands");
});

test("a parameterized test needs a recorded site, stable name and matching literal fragments", () => {
  const input = example();
  input.source = input.source.replace("'capacity'", "`queue ${size} at ${limit} items`");
  input.replay.sha256 = input.receipt.sha256 = createHash("sha256").update(input.source).digest("hex");
  const rename = name => {
    for (const run of [input.receipt, input.replay]) {
      for (const stage of run.stages) stage.tests.find(t => t.line === 4).name = name;
    }
  };
  rename("queue 2 at 1 items");
  assert.equal(reviewAssertions({ ...input, review: decisions(input) }).status, "aligned");
  assert.equal(reviewAssertions({ ...input, replay: undefined }).events[1].location, "unknown");
  for (const name of ["stack 2 at 1 items", "queue 2 above 1 items", "queue 2 at 1 slots"]) {
    rename(name);
    assert.equal(reviewAssertions(input).events[1].location, "unverified-site");
  }
  rename("queue 2 at 1 items");
  input.replay.stages[2].tests[1].name = "queue 3 at 1 items";
  assert.equal(reviewAssertions(input).status, "replay-mismatch");
});
