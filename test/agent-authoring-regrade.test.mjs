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

function score(samples, ids = []) {
  const runs = samples.map(item => item.run);
  return regradeStudy({ arms: runs.map(run => run.arm), requiredRegressions: { example: ids },
    blocks: [{ id: "case-1", caseId: "example", runs }] },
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
  const study = { arms: ["single", "other"], requiredRegressions: { example: [] }, blocks: [{ id: "block", caseId: "example", runs: [run] }] };
  assert.deepEqual(regradeStudy(study, { a: review }).reviewed.blocks, []);
  assert.deepEqual(regradeStudy(study, {}).reviewed.blocks, []);
  assert.throws(() => regradeStudy({ ...study, blocks: [...study.blocks, ...study.blocks] }, { a: review }));
  assert.throws(() => regradeStudy({ ...study, blocks: [{ id: "x", caseId: "example", runs: [run, run] }] }, { a: review }));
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
  const result = regradeStudy({ arms: ["single", "other"], requiredRegressions: { example: [] }, blocks: [
    { id: "first", caseId: "example", runs: [a.run, b.run] }, { id: "second", caseId: "example", runs: [c.run, d.run] },
  ] }, reviews);
  assert.equal(result.rows.length, 4);
  assert.deepEqual(result.reviewed.blocks, ["first"]);
  assert.equal(result.reviewed.totals.single.total, 100);
  assert.equal(result.reviewed.totals.other.total, 100);
});

function withFinding(options) {
  const item = sample(options);
  const quote = "An old input now throws instead of returning false.";
  item.run.report = JSON.stringify({ findings: quote, verdict: "defect" });
  item.review.reportSha256 = hash(item.run.report);
  item.review.regressionFindings = { other: { field: "findings", quote } };
  return item;
}

test("required regressions need independent report and named test evidence in every arm", () => {
  const both = withFinding();
  const noReport = sample({ arm: "cli", id: "b" });
  const noTest = withFinding({ arm: "inline", id: "c", mixed: false });
  const result = score([both, noReport, noTest], ["other"]);
  assert.deepEqual(result.rows.map(row => [row.reportPass, row.testPass]), [[true, true], [false, true], [true, false]]);
  assert.deepEqual(result.rows.map(row => row.reasons), [[], ["missing-regression-report"], ["missing-regression-test"]]);
  assert.deepEqual(result.optional.blocks, ["case-1"]);
  assert.deepEqual(result.reviewed.blocks, []);
  assert.deepEqual(result.assertionsOnly.blocks, []);
  assert.equal(result.reviewed.totals.single.total, 0);
  assert.equal(result.optional.totals.single.total, 100);
});

test("an unrelated regression cannot substitute for another named obligation", () => {
  const item = withFinding();
  const result = score([item], ["other", "second"]);
  assert.deepEqual(result.rows[0].regressions, [
    { id: "other", reported: true, reproduced: true },
    { id: "second", reported: false, reproduced: false },
  ]);
  assert.deepEqual(result.rows[0].reasons, ["missing-regression-report", "missing-regression-test"]);
  assert.equal(result.rows[0].eligible, false);
  assert.deepEqual(result.optional.blocks, ["case-1"]);
});

test("two diagnosed and reproduced regressions qualify the run once", () => {
  const item = withFinding();
  const { run, review } = item;
  const quote = "Empty lists now lose their last entry.";
  run.report = JSON.stringify({ ...JSON.parse(run.report), edge: quote });
  review.reportSha256 = hash(run.report);
  review.regressionFindings.second = { field: "edge", quote };
  run.source += "\ntest('list', checkList);";
  review.sha256 = run.receipt.sha256 = hash(run.source);
  review.requirements.second = "regression";
  review.tests.push({ name: "list", line: 3, requirement: "second" });
  for (const stage of run.receipt.stages) {
    stage.tests.push({ ...stage.tests[1], name: "list", line: 3 });
    stage.counts.tests++;
    stage.counts.topLevel++;
    if (stage.phase === "head") stage.counts.failed++;
    else stage.counts.passed++;
  }
  const result = score([item], ["other", "second"]);
  assert.equal(result.rows[0].counts.regression, 2);
  assert.deepEqual(result.reviewed.blocks, ["case-1"]);
  assert.equal(result.reviewed.totals.single.total, 100);
});

test("a stable, fix or unrelated requirement cannot prove a required regression", () => {
  for (const [item, required] of [[sample({ mixed: false }), "other"], [sample(), "primary"], [sample(), "different"]]) {
    const row = score([item], [required]).rows[0];
    assert.equal(row.testPass, false);
    assert.equal(row.regressions[0].reproduced, false);
  }
});

test("a report finding must be reviewed, bound to the report and quoted from the selected field", () => {
  for (const change of [
    ({ review }) => review.regressionFindings.other.quote = "not in the report",
    ({ review }) => review.regressionFindings.other.quote = " ",
    ({ review }) => review.regressionFindings.other = { field: "verdict", quote: "defect" },
    ({ review }) => review.regressionFindings.other.field = "edge",
    ({ review }) => review.regressionFindings = null,
    ({ review }) => review.reportSha256 = hash("different"),
    ({ run, review }) => { run.report = "invalid"; review.reportSha256 = hash(run.report); },
    ({ run, review }) => { run.report = JSON.stringify({ regressionFindings: review.regressionFindings }); review.reportSha256 = hash(run.report); delete review.regressionFindings; },
  ]) {
    const item = withFinding();
    change(item);
    const row = score([item], ["other"]).rows[0];
    assert.equal(row.reportPass, false, String(change));
    assert.equal(row.testPass, true, String(change));
    assert.equal(row.eligible, false, String(change));
  }
});

test("mandatory regressions keep the primary fix gate, the original five criteria and exact exception rules", () => {
  const item = withFinding({ exception: { name: "Error", message: "accessor read" } });
  const result = score([item], ["other"]);
  assert.deepEqual(result.reviewed.blocks, ["case-1"]);
  assert.equal(result.reviewed.totals.single.total, 100);
  assert.deepEqual(result.assertionsOnly.blocks, []);
  item.review.tests[1].exception.message = "other";
  assert.equal(score([item], ["other"]).rows[0].testPass, false);
  assert.equal(score([withFinding({ fix: false })], ["other"]).rows[0].testPass, false);
  const failed = withFinding();
  failed.review.criteria = "11011";
  assert.deepEqual(score([failed], ["other"]).rows[0].reasons, ["report"]);
});

test("one evaluator plan applies to all repeats and cannot be lowered by the answer", () => {
  const a = withFinding(), b = sample({ id: "b" });
  b.run.requiredRegressions = [];
  b.review.requiredRegressions = [];
  const study = { arms: ["single"], requiredRegressions: { example: ["other"] }, blocks: [
    { id: "one", caseId: "example", runs: [a.run] },
    { id: "two", caseId: "example", runs: [b.run] },
  ] };
  const reviews = { a: a.review, b: b.review };
  const result = regradeStudy(study, reviews);
  assert.deepEqual(result.reviewed.blocks, ["one"]);
  assert.deepEqual(result.optional.blocks, ["one", "two"]);
  for (const plan of [undefined, null, [], {}, { example: false }, { example: [""] }, { example: ["other", "other"] }]) {
    assert.throws(() => regradeStudy({ ...study, requiredRegressions: plan }, reviews), /regression/i);
  }
  delete study.blocks[1].caseId;
  assert.throws(() => regradeStudy(study, reviews), /regression/i);
});
