import { compareAuthoredTests, stageProblem } from "./authoring-comparison.mjs";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { isDeepStrictEqual, promisify } from "node:util";

const exec = promisify(execFile);
const maxArtifactBytes = 65_536;
const maxTreeBytes = 16 * 1024 * 1024;
const maxTreeFiles = 256;
const maxOutputBytes = 65_536;
const cleanEnv = { PATH: "/usr/bin:/bin", LANG: "C" };
const gitEnv = { ...cleanEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" };
const relativePath = /^(?:[\w.-]+\/)*[\w.-]+$/;
const failureFields = new Set(["name", "code", "message", "actual", "expected"]);
const safePath = (file) => typeof file === "string" && relativePath.test(file)
  && file.split("/").every((part) => ![".", "..", ".git"].includes(part.toLowerCase()));

// The trusted parent consumes Node test events. Authored code runs in Node's
// separate test child, inside the same OS sandbox and without child permissions.
// A function anywhere in an assertion operand can make Node serialize the
// entire cause as inspection text. Preserve the native assertion fields before
// IPC, without inspecting getters or turning diagnostic strings into evidence.
const assertionPreload = `import { AssertionError } from 'node:assert';
import { afterEach } from 'node:test';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
const { getOwnPropertyDescriptor, getPrototypeOf, hasOwn, is } = Object;
const { isFinite } = Number;
const { isNativeError, isProxy, isMap } = types;
const own = (object, key) => getOwnPropertyDescriptor(object, key)?.value;
const file = process.argv[1], url = pathToFileURL(file).href;
const stackGetter = getOwnPropertyDescriptor(new Error(), 'stack')?.get;
const { apply, ownKeys } = Reflect;
function assertionSite(cause, message) {
  try {
    if (typeof message !== 'string' || typeof stackGetter !== 'function'
        || getOwnPropertyDescriptor(cause, 'stack')?.get !== stackGetter) return;
    const stack = apply(stackGetter, cause, []);
    // Discard the entire message, including any frame-like lines it contains.
    const header = 'AssertionError [ERR_ASSERTION]: ' + message + '\\n';
    if (typeof stack !== 'string' || !stack.startsWith(header)) return;
    for (const frame of stack.slice(header.length).split('\\n', 20)) {
      const match = /^    at (?:.* \\(|(?:async )?)([^()]+):([1-9]\\d*):([1-9]\\d*)\\)?$/.exec(frame);
      if (!match) return;
      if (match[1].startsWith('node:')) continue;
      // Do not attribute a helper's failure to the authored caller.
      if (match[1] !== file && match[1] !== url) return;
      const assertionLine = Number(match[2]), assertionColumn = Number(match[3]);
      if (Number.isSafeInteger(assertionLine) && Number.isSafeInteger(assertionColumn))
        return { assertionLine, assertionColumn };
      return;
    }
  } catch {}
}
// Preserve common non-JSON controls without invoking repository getters,
// iterators or inspection hooks. These strings never satisfy a value oracle.
const eachEntry = Map.prototype.forEach, encode = JSON.stringify;
function diagnosticOperand(error, key) {
  const field = getOwnPropertyDescriptor(error, key);
  if (!field || !hasOwn(field, 'value')) return;
  const value = field.value;
  if (value === undefined) return 'undefined';
  if (!isMap(value) || isProxy(value) || ownKeys(value).length) return;
  try {
    const pairs = [];
    const scalar = v => {
      if (v === null || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 2048)
          || (isFinite(v) && !is(v, -0))) return encode(v);
      throw new TypeError();
    };
    apply(eachEntry, value, [(v, k) => {
      if (pairs.length >= 32) throw new RangeError();
      pairs.push(scalar(k) + ' => ' + scalar(v));
    }]);
    const text = 'Map(' + pairs.length + ') { ' + pairs.join(', ') + ' }';
    if (text.length <= 2048) return text;
  } catch {}
}
function operand(value) {
  let remaining = 2048;
  const seen = new WeakSet();
  function copy(item, depth) {
    if (--remaining < 0 || depth > 64) throw new RangeError();
    if (typeof item === 'string' && (remaining -= item.length) < 0) throw new RangeError();
    // Omit the entire operand if JSON would silently drop or change a value.
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (isFinite(item) && !is(item, -0)) return item;
    if (typeof item !== 'object' || isProxy(item) || seen.has(item)) throw new TypeError();
    const array = Array.isArray(item);
    if (array ? item.length > remaining : ![null, Object.prototype].includes(getPrototypeOf(item))) throw new TypeError();
    const fields = ownKeys(item);
    // Array indices precede "length", then any extra own fields.
    if (array && (fields.length !== item.length + 1 || fields.pop() !== 'length')) throw new TypeError();
    seen.add(item);
    const result = array ? new Array(item.length) : Object.create(null);
    for (const key of fields) {
      if (typeof key !== 'string') throw new TypeError();
      if (key.length > 2048 || (!array && (remaining -= key.length) < 0)) throw new RangeError();
      const field = getOwnPropertyDescriptor(item, key);
      if (!field?.enumerable || !hasOwn(field, 'value')) throw new TypeError();
      Object.defineProperty(result, key, { value: copy(field.value, depth + 1), enumerable: true });
    }
    seen.delete(item);
    return result;
  }
  try { return copy(value, 0); } catch {}
}
afterEach(({ error }) => {
  if (error?.failureType !== 'testCodeFailure') return;
  const cause = own(error, 'cause');
  if (!isNativeError(cause)) { error.cause = undefined; return; }
  const prototype = getPrototypeOf(cause);
  // An ambiguous identity must never become a code-free reviewed exception.
  const code = own(cause, 'code');
  const name = hasOwn(cause, 'name') ? own(cause, 'name')
    : prototype && !isProxy(prototype) && own(prototype, 'name');
  if (typeof name !== 'string' || isProxy(prototype)
      || ('code' in cause && typeof code !== 'string')) {
    error.cause = undefined;
    return;
  }
  if ((name === 'AssertionError' || code === 'ERR_ASSERTION') &&
      (prototype !== AssertionError.prototype || name !== 'AssertionError' || code !== 'ERR_ASSERTION')) {
    error.cause = undefined;
    return;
  }
  const message = own(cause, 'message');
  const operator = own(cause, 'operator');
  error.cause = { name, code, message: typeof message === 'string' ? message.slice(0, 2048) : undefined,
    ...(code === 'ERR_ASSERTION' && { ...assertionSite(cause, message),
      operator: typeof operator === 'string' && operator.length <= 64 && operator.trim() ? operator : undefined,
      actualInspect: diagnosticOperand(cause, 'actual'), expectedInspect: diagnosticOperand(cause, 'expected') }),
    actual: operand(own(cause, 'actual')), expected: operand(own(cause, 'expected')) };
});
`;
const driver = `import { run } from 'node:test';
const [file, timeout] = process.argv.slice(2);
const publish = (record) => process.stdout.write(JSON.stringify(record) + '\\n');
const boundedValue = (value) => {
  try {
    const text = JSON.stringify(value);
    if (text && Buffer.byteLength(text) <= 2048) return JSON.parse(text);
  } catch {}
};
let summary;
const stream = run({ files: [file], isolation: 'process', concurrency: 1, timeout: Number(timeout),
  execArgv: ['--permission', '--allow-fs-read=/fixture/*',
    '--import=data:text/javascript;base64,${Buffer.from(assertionPreload).toString("base64")}'] });
for await (const { type, data } of stream) {
  if (type === 'test:summary' && !data.file) summary = data.counts;
  if (type === 'test:pass' || type === 'test:fail') {
    const error = data.details?.error;
    const cause = error?.cause;
    publish({ type, name: data.name, line: data.line, failureType: error?.failureType,
      error: cause && { name: cause.name, code: cause.code, message: typeof cause.message === 'string' ? cause.message.slice(0, 2048) : undefined,
        assertionLine: cause.assertionLine, assertionColumn: cause.assertionColumn, operator: cause.operator,
        actualInspect: cause.actualInspect, expectedInspect: cause.expectedInspect,
        actual: boundedValue(cause.actual), expected: boundedValue(cause.expected) } });
  }
  if (type === 'test:stdout' || type === 'test:stderr') process.stderr.write(data.message);
}
publish({ type: 'summary', counts: summary });
process.exitCode = !summary || summary.failed || summary.cancelled ? 1 : 0;
`;

function runBounded(args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn("bwrap", args, { env: cleanEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: [], stderr: [] };
    let remaining = maxOutputBytes;
    let timedOut = false;
    let truncated = false;
    let spawnFailed = false;
    const stop = () => {
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
          if (error.code !== "ESRCH") child.kill("SIGKILL");
        }
      }
    };
    const deadline = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    for (const channel of ["stdout", "stderr"]) child[channel].on("data", (chunk) => {
      const kept = Math.min(remaining, chunk.length);
      if (kept) output[channel].push(chunk.subarray(0, kept));
      remaining -= kept;
      if (kept < chunk.length) { truncated = true; stop(); }
    });
    child.once("error", () => { spawnFailed = true; });
    child.once("close", (exitCode, signal) => {
      clearTimeout(deadline);
      resolve({ exitCode, signal, timedOut, truncated, spawnFailed,
        stdout: Buffer.concat(output.stdout).toString("utf8"), stderr: Buffer.concat(output.stderr).toString("utf8") });
    });
  });
}

export { driver as authoringTestDriver };

let sandboxSetup;
function configureSandbox() {
  return sandboxSetup ??= (async () => {
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (process.platform !== "linux" || major < 22 || major === 22 && minor < 18) return undefined;
    // ldd inspects our own trusted Node executable, never a fixture or artifact.
    const node = await fs.realpath(process.execPath);
    const { stdout } = await exec("ldd", [node], { env: cleanEnv, timeout: 3000, maxBuffer: 65_536 });
    if (stdout.includes("not found")) return undefined;
    const libraries = [...new Set([...stdout.matchAll(/(?:=>\s+|^\s*)(\/[^\s]+)\s+\(/gm)].map(match => match[1]))];
    if (!libraries.length) return undefined;
    const args = ["--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL", "--die-with-parent", "--new-session",
      "--clearenv", "--setenv", "HOME", "/tmp", "--setenv", "CI", "1", "--setenv", "LANG", "C", "--dev", "/dev",
      "--size", "16777216", "--tmpfs", "/tmp", "--ro-bind", node, "/runtime/node",
      ...libraries.flatMap(library => ["--ro-bind", library, library])];
    const probe = await runBounded([...args, "--remount-ro", "/", "--", "/runtime/node", "--version"], 3000);
    return probe.exitCode === 0 && !probe.signal && !probe.truncated && !probe.timedOut
      && probe.stdout.trim() === process.version ? args : undefined;
  })().catch(() => undefined);
}

export async function preflightAuthoringSandbox() {
  return { available: Boolean(await configureSandbox()) };
}

async function stageCommit(repo, ref, directory, testPath, source) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ref)) throw new Error("Fixture commit must be a full object ID.");
  const git = (args, maxBuffer = maxTreeBytes) => exec("git", args, { cwd: repo, env: gitEnv, encoding: "buffer", timeout: 5000, maxBuffer });
  const { stdout: commit } = await git(["rev-parse", "--verify", `${ref}^{commit}`]);
  if (commit.toString().trim() !== ref) throw new Error("Fixture revision is not a commit.");
  const { stdout } = await git(["ls-tree", "--full-tree", "-r", "-z", ref]);
  const entries = stdout.toString().split("\0").filter(Boolean);
  if (!entries.length || entries.length > maxTreeFiles) throw new Error("Fixture exceeds the tracked file limit.");
  let bytes = source.length;
  for (const entry of entries) {
    const match = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/.exec(entry);
    if (!match || !safePath(match[3]) || match[3] === testPath) throw new Error("Fixture must have regular files and the authored test must use a new path.");
    const { stdout: contents } = await git(["cat-file", "blob", match[2]], maxTreeBytes - bytes);
    bytes += contents.length;
    if (bytes >= maxTreeBytes) throw new Error("Fixture exceeds the byte limit.");
    const file = path.join(directory, match[3]);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents, { flag: "wx", mode: Number.parseInt(match[1].slice(-3), 8) });
  }
  const artifact = path.join(directory, testPath);
  await fs.mkdir(path.dirname(artifact), { recursive: true });
  await fs.writeFile(artifact, source, { flag: "wx" });
}

function failureOracle(value) {
  if (typeof value === "string") return value.trim() ? { code: "ERR_ASSERTION", message: value } : undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (!keys.length || keys.some(key => !failureFields.has(key))) return undefined;
  if (["name", "code", "message"].some(key => keys.includes(key) && (typeof value[key] !== "string" || !value[key].trim()))) return undefined;
  if (!value.name && !value.code) return undefined;
  return value;
}

function matchesFailure(test, expected) {
  return test.failureType === "testCodeFailure" && test.error && Object.entries(expected).every(([field, value]) =>
    field === "message" ? test.error.message?.includes(value) : isDeepStrictEqual(test.error[field], value));
}

async function executeStage(phase, args, directory, driverPath, testPath, timeoutMs) {
  const file = `/fixture/${testPath}`;
  const result = await runBounded([...args, "--ro-bind", directory, "/fixture", "--ro-bind", driverPath, "/harness/run.mjs",
    "--remount-ro", "/", "--chdir", "/fixture", "--", "/runtime/node", "/harness/run.mjs", file, String(timeoutMs)], timeoutMs);
  const tests = [];
  let counts;
  let malformedReceipt = false;
  if (!result.truncated && !result.timedOut) {
    for (const line of result.stdout.trim().split("\n")) {
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        if (event.type === "summary") counts = event.counts;
        else if (Number.isSafeInteger(event.line) && event.name !== file) tests.push(event);
      } catch {
        malformedReceipt = true;
      }
    }
  }
  return { phase, ...result, tests, counts, malformedReceipt };
}

export function gradeAuthoredTest(input) {
  return runIsolated(input, false);
}

// The historical single-fix oracle keeps its original early exits. Mixed
// evaluation requires a separately supplied review, never an agent verdict.
export function gradeAuthoredComparison({ repo, head, base, testPath, source, review, timeoutMs }) {
  return runIsolated({ repo, fixed: head, regressed: base, testPath, source, review, timeoutMs }, true);
}

async function runIsolated({ repo, fixed, regressed, testPath, source, expectedFailure, review, timeoutMs = 10_000 }, mixed) {
  const stages = [];
  const artifactSha256 = typeof source === "string" && Buffer.byteLength(source) <= maxArtifactBytes
    ? createHash("sha256").update(source).digest("hex") : null;
  const finish = (status) => ({ passed: status === "passed", status, stages, artifactSha256 });
  if (!safePath(testPath) || !/\.[cm]?[jt]s$/.test(testPath) || !artifactSha256 || !source.trim()
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) return finish("invalid-artifact");
  const oracle = failureOracle(expectedFailure);
  if (!mixed && !oracle) return finish("invalid-oracle");
  const args = await configureSandbox();
  if (!args) return finish("sandbox-unavailable");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "qamap-authoring-grade-"));
  try {
    const fixedTree = path.join(directory, "fixed");
    const regressionTree = path.join(directory, "regressed");
    const driverPath = path.join(directory, "run.mjs");
    const artifact = Buffer.from(source);
    await fs.writeFile(driverPath, driver, { flag: "wx" });
    await stageCommit(repo, fixed, fixedTree, testPath, artifact);
    await stageCommit(repo, regressed, regressionTree, testPath, artifact);
    if (mixed) {
      const receipt = { sha256: artifactSha256, stages };
      for (const [phase, tree] of [["head", fixedTree], ["base", regressionTree], ["head", fixedTree]]) {
        const stage = await executeStage(phase, args, tree, driverPath, testPath, timeoutMs);
        stages.push(stage);
        const problem = stageProblem(stage);
        if (problem) return { ...finish(problem), phase, receipt };
      }
      const comparison = compareAuthoredTests({ source, receipt, review });
      return { ...finish(comparison.status), comparison, receipt };
    }
    const usable = (stage) => !stage.signal && !stage.timedOut && !stage.truncated && !stage.spawnFailed && !stage.malformedReceipt
      && stage.counts?.tests > 0 && !stage.counts.cancelled && !stage.counts.skipped && !stage.counts.todo;
    const passed = (stage) => usable(stage) && stage.exitCode === 0 && !stage.counts.failed
      && stage.tests.some(test => test.type === "test:pass");
    const fixedStage = await executeStage("fixed", args, fixedTree, driverPath, testPath, timeoutMs);
    stages.push(fixedStage);
    if (!passed(fixedStage)) return finish("fixed-failed");
    const regressedStage = await executeStage("regressed", args, regressionTree, driverPath, testPath, timeoutMs);
    stages.push(regressedStage);
    const failures = regressedStage.tests.filter(test => test.type === "test:fail");
    if (!usable(regressedStage) || regressedStage.exitCode !== 1 || !failures.length
      || failures.length !== regressedStage.counts.failed || !failures.every(test => matchesFailure(test, oracle))) return finish("regression-not-detected");
    const restored = await executeStage("restored-fixed", args, fixedTree, driverPath, testPath, timeoutMs);
    stages.push(restored);
    return finish(passed(restored) ? "passed" : "restored-fixed-failed");
  } catch {
    return finish("fixture-or-runner-error");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
