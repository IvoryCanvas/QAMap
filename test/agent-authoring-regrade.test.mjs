import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { regradeStudy } from "../scripts/agent-bench/authoring-regrade.mjs";

const hash = text => createHash("sha256").update(text).digest("hex");
function sample({ mixed = true, fix = true, exception, id = "a", arm = "single" } = {}) {
  const source = "test('boundary', check);\ntest('compatibility', checkOld);";
  const report = JSON.stringify({ intent: "Check both paths", verdict: mixed ? "defect" : "fix" });
  const tests = [{ name: "boundary", line: 1, requirement: "primary" }, { name: "compatibility", line: 2, requirement: "other" }];
  const review = { sha256: hash(source), reportSha256: hash(report), substantiveTest: true, criteria: "11111",
    requirements: { primary: fix ? "fix" : "stable", other: mixed ? "regression" : "stable" }, tests };
  if (exception) tests[1].exception = { ...exception };
  const stages = ["head", "base", "head"].map(phase => {
    const failed = Number(phase === "base" ? fix : mixed);
    return { phase, signal: null, exitCode: failed, timedOut: false, spawnFailed: false, malformedReceipt: false, truncated: false,
      counts: { tests: 2, passed: 2 - failed, failed, cancelled: 0, skipped: 0, todo: 0, topLevel: 2, suites: 0 },
      tests: tests.map(({ name, line }, i) => failed && i === Number(phase === "head")
        ? { type: "test:fail", name, line, failureType: "testCodeFailure",
          error: i && exception ? { ...exception } : { name: "AssertionError", code: "ERR_ASSERTION", message: "unexpected" } }
        : { type: "test:pass", name, line }) };
  });
  const run = { id, arm, source, report, receipt: { sha256: hash(source), stages }, compliant: true,
    usage: { input_tokens: 90, cached_input_tokens: 85, output_tokens: 10 } };
  return { run, review };
}

function score(samples) {
  const runs = samples.map(item => item.run);
  return regradeStudy({ arms: runs.map(run => run.arm), blocks: [{ id: "case-1", runs }] },
    Object.fromEntries(samples.map(item => [item.run.id, item.review])));
}

test("a reviewed fix and regression qualify together, preserving the strict baseline and counting cache once", () => {
  const result = score([sample({ mixed: false }), sample({ arm: "cli", id: "b" }), sample({ arm: "inline", id: "c" })]);
  assert.deepEqual(result.original.blocks, []);
  assert.deepEqual(result.reviewed.blocks, ["case-1"]);
  assert.equal(result.reviewed.totals.cli.total, 100);
  assert.equal(result.reviewed.totals.cli.uncached, 15);
  assert.deepEqual(result.rows.map(row => row.kind), ["fix", "mixed", "mixed"]);
  assert.equal(result.rows[1].counts.regression, 1);
  assert.equal(result.rows[1].counts.fix, 1);
});

test("a regression alone or a stable control cannot discharge the required fix", () => {
  for (const mixed of [false, true]) {
    const result = score([sample({ fix: false, mixed })]);
    assert.equal(result.rows[0].testPass, false);
    assert.deepEqual(result.reviewed.blocks, []);
  }
});

test("a failed report stays excluded even when the test proves two distinct changes", () => {
  const input = sample();
  input.review.criteria = "11011";
  const result = score([input]);
  assert.equal(result.rows[0].testPass, true);
  assert.equal(result.rows[0].eligible, false);
  assert.deepEqual(result.reviewed.blocks, []);
});

test("only a reviewed, exact new exception qualifies and is reported separately", () => {
  const input = sample({ exception: { name: "Error", message: "unexpected read" } });
  const result = score([input]);
  assert.deepEqual(result.reviewed.blocks, ["case-1"]);
  assert.deepEqual(result.assertionsOnly.blocks, []);
  input.review.tests[1].exception.message = "different";
  assert.equal(score([input]).rows[0].testPass, false);
});

test("the benchmark remains closed on invalid evidence, missing usage or procedural problems", () => {
  for (const change of [
    ({ run }) => run.source += " ",
    ({ run }) => run.report += " ",
    ({ run }) => run.report = "",
    ({ run }) => run.compliant = false,
    ({ run }) => run.usage = null,
    ({ run }) => run.usage.cached_input_tokens = 91,
    ({ run }) => run.usage.input_tokens = -1,
    ({ run }) => run.receipt.stages[1].tests[0].error = { name: "Error", message: "failure" },
    ({ run }) => run.receipt.stages[0].tests[1].line++,
    ({ run }) => run.receipt.stages[0].timedOut = true,
    ({ review }) => review.tests.pop(),
    ({ review }) => review.substantiveTest = false,
    ({ review }) => review.criteria = "11110",
  ]) {
    const input = sample();
    change(input);
    assert.equal(score([input]).rows[0].eligible, false, String(change));
  }
});

test("missing arms never shrink a comparison and duplicate runs cannot inflate a total", () => {
  const { run, review } = sample();
  const study = { arms: ["single", "other"], blocks: [{ id: "block", runs: [run] }] };
  assert.deepEqual(regradeStudy(study, { a: review }).reviewed.blocks, []);
  assert.deepEqual(regradeStudy(study, {}).reviewed.blocks, []);
  assert.throws(() => regradeStudy({ ...study, blocks: [...study.blocks, ...study.blocks] }, { a: review }));
  assert.throws(() => regradeStudy({ ...study, blocks: [{ id: "x", runs: [run, run] }] }, { a: review }));
});

test("a reviewed exception on base cannot substitute for a fix assertion", () => {
  const input = sample({ mixed: false });
  const exception = { name: "Error", message: "unexpected read" };
  input.run.receipt.stages[1].tests[0].error = exception;
  input.review.tests[0].exception = { ...exception };
  const result = score([input]);
  assert.equal(result.rows[0].testPass, false);
  assert.deepEqual(result.rows[0].reasons, ["missing-fix-assertion"]);
});

test("even an approved exception cannot carry a malformed error code", () => {
  const input = sample({ exception: { name: "Error", message: "getter read" } });
  for (const stage of input.run.receipt.stages.filter(s => s.phase === "head")) stage.tests[1].error.code = false;
  assert.equal(score([input]).rows[0].status, "unexpected-outcome");
});

test("one ineligible arm removes only its own block from totals", () => {
  const a = sample(), b = sample({ id: "b", arm: "other" });
  const c = sample({ id: "c" }), d = sample({ id: "d", arm: "other" });
  d.review.criteria = "10111";
  const reviews = Object.fromEntries([a, b, c, d].map(({ run, review }) => [run.id, review]));
  const result = regradeStudy({ arms: ["single", "other"], blocks: [
    { id: "first", runs: [a.run, b.run] }, { id: "second", runs: [c.run, d.run] },
  ] }, reviews);
  assert.equal(result.rows.length, 4);
  assert.deepEqual(result.reviewed.blocks, ["first"]);
  assert.equal(result.reviewed.totals.single.total, 100);
  assert.equal(result.reviewed.totals.other.total, 100);
});
