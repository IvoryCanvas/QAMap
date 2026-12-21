import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { authoringOutputSchema, parseAuthoringAnswer, summarizeAuthoringPairs } from "./authoring-answer.mjs";
import { authoringCases, materializeAuthoringCase } from "./authoring-cases.mjs";
import { gradeAuthoredTest, preflightAuthoringSandbox } from "./authoring-test-runner.mjs";
import { codexArguments, summarizeCodexRun } from "./codex-review-host.mjs";
import { executedTests, ranQamap } from "./external-review.mjs";
import { armOrder, prepareReviewOutput, runHost } from "./review-host.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = path.join(root, "dist", "cli.js");
const schemaName = "qamap.authoring-host-run";
const arms = ["standalone", "qamap"];
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
const digest = (value) => createHash("sha256").update(value).digest("hex");

const taskPrompt = (entry) => [
  "QA the public PR in this checkout (base main, head HEAD). Use only this checkout for repository evidence.",
  entry.request,
  `Return the structured QA report and the complete source for one new ${entry.testPath} file in testSource.`,
  "Keep the report specific to the requested evidence and contracts. Record any unresolved uncertainty.",
  "Author the test in your response. Do not run tests, install dependencies, edit files, or use remote tools.",
  "Use imports that resolve on both revisions. Separate the intended change from new regressions in named tests.",
  "The independent grader runs the exact test bytes later. Use execution not-run in your report.",
].join("\n");

async function engineDetails() {
  const dist = path.dirname(cli);
  const entries = (await fs.readdir(dist, { recursive: true })).filter(file => file.endsWith(".js")).sort();
  const inputs = [];
  for (const name of entries) inputs.push([name, digest(await fs.readFile(path.join(dist, name)))]);
  const lockSha256 = digest(await fs.readFile(path.join(root, "pnpm-lock.yaml")));
  const { stdout } = await exec(process.execPath, [cli, "--version"], { timeout: 10_000 });
  return { version: stdout.trim(), implementationSha256: digest(JSON.stringify(inputs)), lockSha256 };
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

async function ensureFreshOutput(out, dryRun) {
  if (inside(await fs.realpath(root), path.join(await fs.realpath(path.dirname(out)), path.basename(out)))) {
    throw new Error("Use a new --out directory outside the QAMap checkout");
  }
  // Fresh results are never resumed across another model, candidate, or trial mode.
  await fs.mkdir(out, { mode: 0o700 });
  await prepareReviewOutput(out, { dryRun, schema: schemaName });
}

async function gitState(repo) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  const git = async (...args) => (await exec("git", ["-C", repo, ...args], { env, timeout: 10_000 })).stdout;
  return { refs: await git("rev-parse", "main", "HEAD"), branch: await git("rev-parse", "--abbrev-ref", "HEAD"),
    index: await git("write-tree"), working: await git("status", "--porcelain", "--untracked-files=all", "--ignored") };
}

async function recordRun(entry, options) {
  const { arm, run, out, study, workspace, briefCommand, outputSchema, dryRun } = options;
  const label = `${entry.id}.${arm}.run${run}`;
  const directory = path.join(out, label);
  await fs.mkdir(directory);
  const temporary = await fs.mkdtemp(path.join(workspace, "case-"));
  const common = { schema: { name: schemaName, version: 1 }, case: entry.id, run, arm, runKey: null,
    usage: null, totalTokens: null, wallMs: null, reportQuality: null, testQuality: null };
  let record;
  try {
    const home = path.join(temporary, "home");
    await fs.mkdir(home);
    const { repo, base, head } = await materializeAuthoringCase(entry, { directory: temporary, home });
    const request = taskPrompt(entry);
    const prompt = arm === "qamap" ? `Run this exact command once in the checkout: ${briefCommand}\nUse its brief as the starting point.\n${request}` : request;
    const before = await gitState(repo);
    common.runKey = digest(JSON.stringify([study, base, head, before.index, run]));
    const pinned = { ...common, base, head, testPath: entry.testPath, promptSha256: digest(prompt) };
    if (dryRun) record = { ...pinned, status: "dry-run" };
    else {
      const transcript = path.join(directory, "transcript.jsonl");
      const response = await runHost({ cwd: repo, home, prompt, transcript, host: "codex", model: study.model,
        outputSchema, reasoningEffort: study.reasoningEffort, timeoutMs: study.timeoutMs, maxOutputBytes: 8 * 1024 * 1024 });
      const summary = summarizeCodexRun(response.stdout, arm === "qamap"
        ? { requireQamapBrief: true, expectedBriefCommand: briefCommand,
          isQamapCommand: command => typeof command === "string" && ranQamap([command], { includeDirectNode: true }) } : {});
      const changed = JSON.stringify(before) !== JSON.stringify(await gitState(repo));
      const parsed = parseAuthoringAnswer(summary.answer, entry.expected);
      const commands = summary.commands.filter(command => typeof command === "string");
      const hostTestOrInstallObserved = executedTests(commands, { includeDirectNode: true });
      const standaloneQamapObserved = arm === "standalone" && ranQamap(commands, { includeDirectNode: true });
      record = { ...pinned, status: "ineligible", exitCode: response.code, wallMs: response.wallMs, hostStopReason: response.stopReason,
        stderrTail: response.stderr, usage: summary.usage, totalTokens: summary.totalTokens, policyViolations: summary.policyViolations,
        receiptScope: summary.receiptScope, modelIdentity: summary.modelIdentity, qamapBriefObserved: summary.qamapBriefObserved,
        workingTreeChanged: changed,
        hostTestOrInstallObserved, standaloneQamapObserved, answerAccepted: !!parsed };
      await fs.writeFile(path.join(directory, "answer.txt"), summary.answer, { flag: "wx" });
      if (parsed) {
        record.reportQuality = parsed.reportQuality;
        await writeJson(path.join(directory, "report.json"), parsed.report);
        await fs.writeFile(path.join(directory, "authored-test.mjs"), parsed.testSource, { flag: "wx" });
        if (!changed) record.testQuality = await gradeAuthoredTest({
          repo, fixed: entry.fixedAt === "head" ? head : base, regressed: entry.fixedAt === "head" ? base : head,
          testPath: entry.testPath, source: parsed.testSource, expectedFailure: entry.expectedFailure,
        });
      }
      if (response.code === 0 && !response.stopReason && summary.completed && !changed && !standaloneQamapObserved && !hostTestOrInstallObserved
        && record.reportQuality?.passed && record.testQuality?.passed) record.status = "completed";
    }
  } catch (error) {
    record = { ...(record ?? common), status: "harness-error", error: String(error.message ?? error).slice(0, 500) };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
  await writeJson(path.join(directory, "result.json"), record);
  return { label, record };
}

async function main() {
  const { values } = parseArgs({ options: {
    out: { type: "string" }, case: { type: "string", default: "shared-capacity" }, model: { type: "string" },
    "reasoning-effort": { type: "string", default: "medium" }, "timeout-ms": { type: "string", default: "120000" },
    runs: { type: "string", default: "1" }, "dry-run": { type: "boolean", default: false },
    "fail-fast": { type: "boolean", default: false },
  } });
  if (!values.out || !values.model) throw new Error("--out and --model are required");
  if (!Object.hasOwn(authoringCases, values.case)) throw new Error("Unknown authoring case");
  const entry = authoringCases[values.case];
  const out = path.resolve(values.out);
  const dryRun = values["dry-run"];
  const runs = Number(values.runs);
  const timeoutMs = Number(values["timeout-ms"]);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 1_800_000) {
    throw new Error("--timeout-ms must be between 1 and 1800000");
  }
  const reasoningEffort = values["reasoning-effort"];
  codexArguments({ model: values.model, reasoningEffort });
  const engine = await engineDetails();
  await ensureFreshOutput(out, dryRun);
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "qamap-authoring-"));
  try {
    const outputSchema = path.join(workspace, "response-schema.json");
    const schema = authoringOutputSchema(entry.expected);
    await writeJson(outputSchema, schema);
    const hostVersion = dryRun ? null : (await exec("codex", ["--version"], { timeout: 10_000 })).stdout.trim();
    const sandbox = dryRun ? null : await preflightAuthoringSandbox();
    const study = { case: entry.id, model: values.model, reasoningEffort, host: "codex", hostVersion, node: process.version,
      engine, sandbox, timeoutMs, taskSha256: digest(taskPrompt(entry)), schemaSha256: digest(JSON.stringify(schema)),
      oracleSha256: digest(JSON.stringify([entry.expected, entry.expectedFailure, entry.fixedAt])) };
    await writeJson(path.join(out, "study.json"), study);
    if (!dryRun && !sandbox.available) {
      await writeJson(path.join(out, "summary.json"), { plannedPairs: runs, dryRun, blocked: "sandbox-unavailable", ...summarizeAuthoringPairs([]) });
      process.exitCode = 1;
      return;
    }
    const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    const wrapper = path.join(workspace, "qamap");
    await fs.writeFile(wrapper, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`, { mode: 0o700 });
    const briefBinary = /[^/\w.-]/.test(wrapper) ? quote(wrapper) : wrapper;
    const briefCommand = `${briefBinary} qa brief --no-report --base main --head HEAD`;
    const records = [];
    runLoop: for (let run = 1; run <= runs; run++) for (const arm of armOrder(arms, 0, run)) {
      const { label, record } = await recordRun(entry, { arm, run, out, study, workspace, briefCommand, outputSchema, dryRun });
      records.push(record);
      process.stdout.write(JSON.stringify({ label, status: record.status, totalTokens: record.totalTokens, wallMs: record.wallMs }) + "\n");
      if (values["fail-fast"] && !["completed", "dry-run"].includes(record.status)) break runLoop;
    }
    const summary = summarizeAuthoringPairs(records);
    await writeJson(path.join(out, "summary.json"), { plannedPairs: runs, dryRun, ...summary });
    if (!dryRun && summary.eligiblePairs !== runs) process.exitCode = 1;
    if (dryRun && records.some(record => record.status !== "dry-run")) process.exitCode = 1;
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
