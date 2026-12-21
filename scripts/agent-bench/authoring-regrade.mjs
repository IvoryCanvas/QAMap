import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { compareAuthoredTests } from "./authoring-comparison.mjs";

const nonempty = value => typeof value === "string" && !!value.trim();
const natural = value => Number.isSafeInteger(value) && value >= 0;

// Raw Codex completion receipts include cached tokens in input_tokens.
function tokens(usage) {
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = usage ?? {};
  if (![input, cached, output, input + output].every(natural) || cached > input || !input || !output) return null;
  return { input, cached, output, total: input + output, uncached: input - cached + output };
}

// Fix tasks require a real base-side assertion. An independently reviewed
// extra regression may coexist with it, but cannot replace it.
function grade(block, run, review) {
  const comparison = compareAuthoredTests({ source: run.source, receipt: run.receipt, review });
  const counts = { fix: 0, regression: 0, stable: 0, "both-failed": 0 };
  for (const test of comparison.tests) counts[test.outcome]++;
  const verified = comparison.passed && review?.substantiveTest === true;
  const kind = !verified ? "invalid" : counts.fix ? (counts.regression ? "mixed" : "fix")
    : counts.regression ? "regression" : "stable";
  const exceptions = comparison.passed ? review.tests.filter(rule => rule.exception !== undefined) : [];
  const testPass = verified && counts.fix > 0
    && exceptions.every(rule => review.requirements[rule.requirement] === "regression");
  const reportPass = nonempty(run.report) && review?.criteria === "11111"
    && createHash("sha256").update(run.report).digest("hex") === review.reportSha256;
  const usage = tokens(run.usage);
  const reasons = [];
  if (!comparison.passed) reasons.push(comparison.status);
  else if (!verified) reasons.push("insufficient-test");
  else if (!testPass) reasons.push("missing-fix-assertion");
  if (!reportPass) reasons.push("report");
  if (run.compliant !== true) reasons.push("procedure");
  if (!usage) reasons.push("usage");
  const eligible = !reasons.length;
  return {
    block, id: run.id, arm: run.arm, kind, counts, tests: comparison.tests, status: comparison.status,
    testPass, reportPass, reasons, usage, eligible, original: eligible && !counts.regression,
    assertionsOnly: eligible && !exceptions.length,
  };
}

function summarize(arms, groups, field) {
  const blocks = [];
  const totals = Object.fromEntries(arms.map(arm => [arm, { input: 0, cached: 0, output: 0, total: 0, uncached: 0 }]));
  for (const [id, rows] of groups) {
    if (rows.length !== arms.length || !rows.every(row => row[field])) continue;
    blocks.push(id);
    for (const { arm, usage } of rows) {
      for (const key of Object.keys(usage)) {
        totals[arm][key] += usage[key];
        if (!natural(totals[arm][key])) throw new Error("Token sum exceeds safe integer precision.");
      }
    }
  }
  return { blocks, totals };
}

// Each block is one evaluator-pinned case and repetition in a single study.
// Reviews are supplied separately. Never let an answer supply its own grade.
export function regradeStudy({ arms, blocks }, reviews) {
  if (!Array.isArray(arms) || !arms.length || !arms.every(nonempty) || new Set(arms).size !== arms.length
    || !Array.isArray(blocks) || !blocks.length || !reviews || Array.isArray(reviews) || typeof reviews !== "object")
    throw new Error("Expected distinct arms, planned blocks and evaluator reviews.");
  const groups = new Map(), ids = new Set();
  for (const block of blocks) {
    if (!nonempty(block?.id) || groups.has(block.id) || !Array.isArray(block.runs)) throw new Error("Invalid or duplicate block.");
    const seen = new Set();
    const rows = block.runs.map(run => {
      if (!nonempty(run?.id) || ids.has(run.id) || !arms.includes(run.arm) || seen.has(run.arm))
        throw new Error("Invalid or duplicate run or arm.");
      ids.add(run.id);
      seen.add(run.arm);
      return grade(block.id, run, Object.hasOwn(reviews, run.id) ? reviews[run.id] : undefined);
    });
    groups.set(block.id, rows);
  }
  return {
    rows: [...groups.values()].flat(),
    original: summarize(arms, groups, "original"),
    reviewed: summarize(arms, groups, "eligible"),
    assertionsOnly: summarize(arms, groups, "assertionsOnly"),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4) throw new Error("Usage: node authoring-regrade.mjs STUDY_JSON REVIEWS_JSON");
  const read = async file => JSON.parse(await readFile(file, "utf8"));
  const result = regradeStudy(await read(process.argv[2]), await read(process.argv[3]));
  console.log(JSON.stringify(result, null, 2));
  if (!result.reviewed.blocks.length) process.exitCode = 1;
}
