import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const identity = test => JSON.stringify([test.line, test.name]);
const validIdentity = test => Number.isSafeInteger(test?.line) && test.line > 0
  && typeof test.name === "string" && !!test.name.trim();
const moduleError = /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_PACKAGE_IMPORT_NOT_DEFINED|ERR_UNKNOWN_FILE_EXTENSION)\b|does not provide an export named/;

// Node can report a file failure with no individual test event. Diagnostics
// explain exclusion only. Repository output must never authorize a pass.
export function stageProblem(stage) {
  if (!stage || stage.signal !== null || ![0, 1].includes(stage.exitCode)
    || [stage.timedOut, stage.spawnFailed, stage.truncated, stage.malformedReceipt].some(flag => flag !== false)
    || !Array.isArray(stage.tests)) return "invalid-stage";
  const { counts, tests } = stage;
  const failures = tests.filter(test => test?.type === "test:fail");
  if (stage.exitCode === 1 && ((!tests.length && moduleError.test(stage.stderr ?? ""))
    || failures.some(test => moduleError.test(test.error?.code ?? "")
      || (test.error?.name !== "AssertionError" && moduleError.test(test.error?.message ?? ""))))) return "module-load-error";
  if (!counts || !tests.length || counts.tests !== tests.length || counts.failed !== failures.length
    || counts.passed !== tests.length - failures.length || stage.exitCode !== Number(failures.length > 0)
    || [counts.skipped, counts.todo, counts.cancelled, counts.suites].some(n => n !== 0)
    || counts.topLevel !== tests.length) return "invalid-counts";
  if (tests.some(test => !validIdentity(test) || (test.type !== "test:pass" && test.type !== "test:fail")
    || (test.type === "test:pass" && (test.error || test.failureType)))
    || failures.some(test => test.failureType !== "testCodeFailure" || !test.error
      || typeof test.error.name !== "string" || typeof test.error.message !== "string")) return "invalid-test-event";
  if (new Set(tests.map(identity)).size !== tests.length) return "ambiguous-test";
}

function expectedFailure(error, exception) {
  if (exception === undefined) return error.name === "AssertionError" && error.code === "ERR_ASSERTION";
  // Only a separately reviewed, exact exception signature may stand in for
  // an assertion. Never accept arbitrary execution errors or loader failures.
  return typeof exception?.message === "string" && !!exception.message.trim()
    // The runner bounds diagnostic messages at 2048 characters. A prefix
    // at that limit cannot prove an exact match.
    && exception.message.length < 2048
    && ["Error", "TypeError", "RangeError"].includes(exception.name)
    && error.code === undefined && exception.name === error.name && exception.message === error.message
    && !moduleError.test(error.message);
}

// review is evaluator-owned, never a field supplied by the authoring agent.
// It binds semantic obligations to named tests in one exact source artifact.
export function compareAuthoredTests({ source, receipt, review } = {}) {
  const tests = [];
  const finish = (status, details = {}) => ({ passed: status === "passed", status, tests, ...details });
  if (typeof source !== "string" || !source.trim() || createHash("sha256").update(source).digest("hex") !== receipt?.sha256)
    return finish("artifact-mismatch");
  const stages = receipt.stages;
  const phases = ["head", "base", "head"];
  if (!Array.isArray(stages) || stages.length > phases.length
    || stages.some((stage, i) => stage?.phase !== phases[i]))
    return finish("invalid-stage-order");
  // An isolated run may stop at an invalid stage. Preserve its diagnostic
  // when the same partial receipt is inspected offline.
  for (const [index, stage] of stages.entries()) {
    const problem = stageProblem(stage);
    if (problem) return finish(problem, { phase: stage.phase, index });
  }
  if (stages.length !== phases.length) return finish("invalid-stage-order");
  const [head, base, restored] = stages.map(stage => new Map(stage.tests.map(t => [identity(t), t])));
  if (head.size !== base.size || [...head.keys()].some(key => !base.has(key))) return finish("different-tests");
  if (!isDeepStrictEqual(head, restored)) return finish("unstable-head");
  for (const [key, after] of head) {
    const before = base.get(key);
    const headFails = after.type === "test:fail", baseFails = before.type === "test:fail";
    const outcome = headFails ? (baseFails ? "both-failed" : "regression") : (baseFails ? "fix" : "stable");
    tests.push({ name: after.name, line: after.line, outcome });
  }
  if (tests.some(test => test.outcome === "both-failed")) return finish("both-failed");
  if (!review) return finish("review-required");
  if (review.sha256 !== receipt.sha256 || !review.requirements || typeof review.requirements !== "object"
    || Array.isArray(review.requirements) || !Array.isArray(review.tests)) return finish("invalid-review");
  const missing = new Set(Object.keys(review.requirements));
  if (!missing.size || [...missing].some(key => !key.trim() || !["fix", "regression", "stable"].includes(review.requirements[key])))
    return finish("invalid-review");
  const reviewed = new Map();
  for (const rule of review.tests) {
    if (!validIdentity(rule) || typeof rule.requirement !== "string" || !Object.hasOwn(review.requirements, rule.requirement)
      || !head.has(identity(rule)) || reviewed.has(identity(rule))) return finish("invalid-review");
    reviewed.set(identity(rule), rule);
  }
  for (const test of tests) {
    const key = identity(test), rule = reviewed.get(key);
    if (!rule && test.outcome === "stable") continue;
    if (!rule) return finish("unreviewed-failure");
    const failure = test.outcome === "fix" ? base.get(key) : head.get(key);
    if (review.requirements[rule.requirement] !== test.outcome
      || (test.outcome === "stable" ? rule.exception !== undefined : !expectedFailure(failure.error, rule.exception))) {
      return finish("unexpected-outcome", { requirement: rule.requirement });
    }
    missing.delete(rule.requirement);
  }
  return missing.size ? finish("missing-obligation", { missing: [...missing] }) : finish("passed");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , sourceFile, receiptFile, reviewFile] = process.argv;
  if (!sourceFile || !receiptFile || process.argv.length > 5)
    throw new Error("Usage: node authoring-comparison.mjs TEST_SOURCE RECEIPT_JSON [REVIEW_JSON]");
  const read = file => readFile(file, "utf8");
  const result = compareAuthoredTests({ source: await read(sourceFile), receipt: JSON.parse(await read(receiptFile)),
    review: reviewFile ? JSON.parse(await read(reviewFile)) : undefined });
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 1;
}
