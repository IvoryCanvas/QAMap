import assert from "node:assert/strict";
import test from "node:test";
import { authoringOutputSchema, parseAuthoringAnswer, summarizeAuthoringPairs } from "../scripts/agent-bench/authoring-answer.mjs";

const expected = {
  evidence: [{ file: "src/retry.mjs", line: 17 }],
  contracts: { equalityLimit: 1019, preserved: true, outcome: "known-outcome", fallback: null },
  uncertainties: ["The service configuration is unavailable."],
  execution: "not-run",
};
const example = { report: expected, testSource: "test('retry boundary', () => assert.equal(result, null));\n" };

test("the authoring schema requires the exact report and test shapes without exposing oracle values", () => {
  const schema = authoringOutputSchema(expected);
  assert.deepEqual(schema.required, ["report", "testSource"]);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.report.additionalProperties, false);
  assert.equal(schema.properties.report.properties.evidence.items.additionalProperties, false);
  assert.deepEqual(schema.properties.report.properties.contracts, {
    type: "object", properties: { equalityLimit: { type: "number" }, preserved: { type: "boolean" },
      outcome: { type: "string" }, fallback: { type: "null" } },
    required: ["equalityLimit", "preserved", "outcome", "fallback"], additionalProperties: false,
  });
  assert.doesNotMatch(JSON.stringify(schema), /1019|known-outcome|src\/retry|service configuration|not-run/);
  assert.throws(() => authoringOutputSchema({ contracts: { outcome: {} } }), /JSON primitives/);
});

test("the authoring answer grades exact evidence and retains well-shaped disagreements", () => {
  const parsed = parseAuthoringAnswer(JSON.stringify(example), expected);
  assert.equal(parsed.testSource, example.testSource);
  assert.deepEqual(parsed.report, expected);
  assert.equal(parsed.reportQuality.passed, true);

  const wrong = structuredClone(example);
  wrong.report.evidence[0].line = 18;
  wrong.report.contracts.equalityLimit++;
  wrong.report.execution = "passed";
  const parsedWrong = parseAuthoringAnswer(JSON.stringify(wrong), expected);
  assert.equal(parsedWrong.reportQuality.passed, false);
  assert.equal(parsedWrong.reportQuality.evidenceRecall, 0);
  assert.equal(parsedWrong.reportQuality.contractCompleteness, 0.75);
  assert.equal(parsedWrong.reportQuality.executionCorrect, false);
});

test("malformed and oversized authoring answers fail closed", () => {
  const invalid = [
    "{", example, JSON.stringify(example) + " trailing", " ".repeat(65537) + JSON.stringify(example),
    JSON.stringify({ ...example, more: true }), JSON.stringify({ ...example, testSource: "   " }),
    JSON.stringify({ ...example, testSource: "é".repeat(16385) }),
  ];
  for (const mutate of [
    value => { value.report.extra = true; },
    value => { delete value.report.contracts.equalityLimit; },
    value => { value.report.contracts.preserved = "true"; },
    value => { value.report.evidence[0].file = "../outside.mjs"; },
    value => { value.report.evidence[0].line = 1.2; },
    value => { value.report.evidence[0].note = "example"; },
    value => { value.report.uncertainties = [1]; },
    value => { value.report.execution = "maybe"; },
  ]) {
    const answer = structuredClone(example);
    mutate(answer);
    invalid.push(JSON.stringify(answer));
  }
  for (const answer of invalid) assert.equal(parseAuthoringAnswer(answer, expected), null);
});

const arm = (name, overrides = {}) => ({
  case: "retry-boundary", run: 1, arm: name, status: "completed", runKey: "matched-digest",
  totalTokens: name === "qamap" ? 90 : 130, wallMs: name === "qamap" ? 1100 : 1000,
  usage: { input: name === "qamap" ? 40 : 80, cacheRead: 30, cacheWrite: null, output: 20 },
  reportQuality: { passed: true }, testQuality: { passed: true }, qamapBriefObserved: name === "qamap",
  ...overrides,
});
const pairs = (...arms) => summarizeAuthoringPairs(arms);

test("paired authoring metrics count uncached and cached input once and ignore unpaired runs", () => {
  const summary = pairs(arm("qamap"), arm("standalone", { run: 2 }), arm("standalone"));
  assert.equal(summary.totalPairs, 2);
  assert.equal(summary.eligiblePairs, 1);
  assert.equal(summary.standaloneTokens, 130);
  assert.equal(summary.qamapTokens, 90);
  assert.equal(summary.tokenDifference, -40);
  assert.equal(summary.wallTimeDifference, 100);
  assert.deepEqual(summary.pairs[0], { case: "retry-boundary", run: 1, status: "eligible", reason: null,
    standaloneTokens: 130, qamapTokens: 90, tokenDifference: -40, wallTimeDifference: 100 });
  assert.equal(summary.pairs[1].status, "ineligible");
  assert.equal(summary.pairs[1].reason, "missing-arm");
});

test("both arms need matching run keys, quality, real brief evidence and reconciled usage", () => {
  for (const [override, reason] of [
    [{ runKey: "different-model" }, "run-key-mismatch"],
    [{ status: "dry-run" }, "run-incomplete"],
    [{ reportQuality: { passed: 1 } }, "quality-failed"],
    [{ testQuality: undefined }, "quality-failed"],
    [{ qamapBriefObserved: false }, "brief-mismatch"],
    [{ qamapBriefObserved: undefined }, "brief-mismatch"],
    [{ totalTokens: 91 }, "usage-incomplete"],
    [{ usage: { input: 40, cacheRead: 30, cacheWrite: 0, output: 20 } }, "usage-incomplete"],
    [{ usage: { input: 40, cacheRead: -1, cacheWrite: null, output: 51 } }, "usage-incomplete"],
    [{ wallMs: Infinity }, "timing-incomplete"],
  ]) {
    const summary = pairs(arm("standalone"), arm("qamap", override));
    assert.equal(summary.eligiblePairs, 0);
    assert.equal(summary.tokenDifference, null);
    assert.equal(summary.pairs[0].reason, reason);
  }
  assert.equal(pairs(arm("standalone", { qamapBriefObserved: true }), arm("qamap")).pairs[0].reason, "brief-mismatch");
  assert.equal(pairs(arm("standalone"), arm("qamap"), arm("qamap")).pairs[0].reason, "duplicate-or-unknown-arm");
  assert.equal(pairs(arm("standalone"), arm("qamap"), arm("other")).eligiblePairs, 0);
});
