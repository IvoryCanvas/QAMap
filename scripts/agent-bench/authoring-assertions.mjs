import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect, isDeepStrictEqual, parseArgs } from "node:util";
import ts from "typescript";
import { compareAuthoredTests } from "./authoring-comparison.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const nonempty = text => typeof text === "string" && !!text.trim();
const sameTest = (a, b) => a.line === b.line && a.name === b.name;
const strict = new Map([["equal", "strictEqual"], ["deepEqual", "deepStrictEqual"],
  ["notEqual", "notStrictEqual"], ["notDeepEqual", "notDeepStrictEqual"]]);
const loose = new Map([["equal", "=="], ["notEqual", "!="]]);

// Pass events have no per-assertion trace. Offer only complete, direct,
// synchronous checks in straight-line tests for independent source review.
const controlMethods = new Set(["ok", "equal", "notEqual", "strictEqual", "notStrictEqual",
  "deepEqual", "notDeepEqual", "deepStrictEqual", "notDeepStrictEqual", "match", "doesNotMatch",
  "throws", "doesNotThrow", "ifError"]);

function hasBranch(node) {
  return ts.isOptionalChain(node) || ts.isConditionalExpression(node) || ts.isBlock(node)
    || (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken,
      ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken].includes(node.operatorToken.kind))
    || ts.forEachChild(node, hasBranch);
}

function controlCalls(registration, callback) {
  const calls = new Set();
  if (!ts.isExpressionStatement(registration.parent) || !ts.isSourceFile(registration.parent.parent)
    || registration.arguments.length !== 2 || callback.asteriskToken || callback.parameters.length) return calls;
  if (!ts.isBlock(callback.body)) return hasBranch(callback.body) ? calls : calls.add(callback.body);
  for (const statement of callback.body.statements) {
    if (hasBranch(statement)) break;
    if (ts.isVariableStatement(statement)) continue;
    if (ts.isExpressionStatement(statement)) calls.add(statement.expression);
    else {
      if (ts.isReturnStatement(statement)) calls.add(statement.expression);
      break;
    }
  }
  return calls;
}

// Parse one in-memory file only. No module resolution, imports or execution.
// Limit source attribution to direct Node assertions in a named test.
function assertionSites(source, controls = false) {
  const file = ts.createSourceFile("/qa.test.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const program = ts.createProgram([file.fileName], { allowJs: true, noLib: true, noResolve: true }, {
    getSourceFile: name => name === file.fileName ? file : undefined,
    getCurrentDirectory: () => "/", getDefaultLibFileName: () => "", getDirectories: () => [],
    getCanonicalFileName: name => name, getNewLine: () => "\n", useCaseSensitiveFileNames: () => true,
    fileExists: name => name === file.fileName, readFile: name => name === file.fileName ? source : undefined,
    writeFile: () => {},
  });
  const location = offset => file.getLineAndCharacterOfPosition(offset);
  const tests = new Set(), imports = new Map(), sites = [];
  const registrations = new Map();
  if (program.getSyntacticDiagnostics(file).length) return sites;
  const checker = program.getTypeChecker();
  const symbol = node => ts.isIdentifier(node) ? checker.getSymbolAtLocation(node) : undefined;
  for (const stmt of file.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
    const module = stmt.moduleSpecifier.text;
    const { name, namedBindings } = stmt.importClause;
    const add = (node, original) => {
      const local = symbol(node);
      if (!local) return;
      if (module === "node:test" && ["default", "test", "it"].includes(original)) tests.add(local);
      if (/^(?:node:)?assert(?:\/strict)?$/.test(module)) {
        imports.set(local, { original, strict: module.endsWith("/strict") || original === "strict" });
      }
    };
    if (name) add(name, "default");
    if (namedBindings && ts.isNamespaceImport(namedBindings)) add(namedBindings.name, "default");
    else for (const binding of namedBindings?.elements ?? []) add(binding.name, (binding.propertyName ?? binding.name).text);
  }
  function visit(node, test) {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const { line, character } = location(expr.getStart(file));
      if (tests.has(symbol(expr))) {
        const title = node.arguments[0];
        if (!title || !(ts.isStringLiteralLike(title) || ts.isTemplateExpression(title))) return;
        const name = ts.isTemplateExpression(title)
          ? [title.head.text, ...title.templateSpans.map(span => span.literal.text)] : title.text;
        const callback = node.arguments.at(-1);
        const registration = { line: line + 1, name };
        if (controls) {
          registrations.set(line, (registrations.get(line) ?? 0) + 1);
          if (typeof name !== "string") return;
        }
        if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
          if (controls) registration.calls = controlCalls(node, callback);
          visit(callback.body, registration);
        }
        return;
      }
      const member = ts.isPropertyAccessExpression(expr);
      const binding = imports.get(symbol(member ? expr.expression : expr));
      if (test && binding) {
        const method = member ? expr.name.text : ["default", "strict"].includes(binding.original) ? "ok" : binding.original;
        if (controls && (!test.calls.has(node) || !controlMethods.has(method)
          || node.getWidth(file) > 1024)) return;
        const operator = method === "ok" ? "==" : (binding.strict ? strict : loose).get(method) ?? method;
        const start = location((member ? expr.name : expr).getStart(file));
        sites.push({ test, line: line + 1, column: character + 1, start, operator,
          excerpt: node.getText(file).slice(0, 1024) });
      }
    }
    ts.forEachChild(node, child => visit(child, test));
  }
  visit(file);
  return controls ? sites.filter(site => registrations.get(site.test.line - 1) === 1) : sites;
}

// The runtime name is already compared across all stages. Never evaluate an
// interpolation or infer a location from its fragments alone.
function matchesRegistration(site, test, recorded) {
  if (typeof site.name === "string") return sameTest(site, test);
  if (!recorded || site.line !== test.line) return false;
  const [prefix, ...fragments] = site.name;
  const suffix = fragments.pop();
  if (!test.name.startsWith(prefix) || !test.name.endsWith(suffix)) return false;
  let offset = prefix.length;
  for (const part of fragments) {
    const start = test.name.indexOf(part, offset);
    if (start < 0) return false;
    offset = start + part.length;
  }
  return offset <= test.name.length - suffix.length;
}

// The archived line is a test registration. An unambiguous source candidate
// is still only a hint. A recorded position must land on the call's callee.
function locate(sites, test) {
  const { name, code, operator, assertionLine: line, assertionColumn: column } = test.error;
  if (name !== "AssertionError" || code !== "ERR_ASSERTION") return { location: "non-assertion" };
  if (operator === "fail") return { location: "explicit-failure" };
  const recorded = line !== undefined || column !== undefined;
  const candidates = sites.filter(site => matchesRegistration(site.test, test, recorded) && (!operator || site.operator === operator)
    && (!recorded || (site.line === line && site.column === column)
      || (site.start.line + 1 === line && site.start.character + 1 === column)))
    .map(({ line, column, operator, excerpt }) => ({ line, column, operator, excerpt }));
  if (recorded && (candidates.length !== 1 || !nonempty(operator))) return { location: "unverified-site" };
  return { location: recorded ? "recorded" : candidates.length === 1 ? "candidate"
    : candidates.length ? "ambiguous" : "unknown", candidates };
}

// Check all three stages, including both head runs and every passing control.
// A replay may add metadata but must reproduce every original error field.
function sameRun(receipt, replay) {
  return receipt.stages.every((stage, i) => {
    const { tests } = replay.stages[i];
    return tests.length === stage.tests.length && stage.tests.every(test => {
      const other = tests.find(item => sameTest(item, test));
      return other?.type === test.type && Object.entries(test.error ?? {}).every(([key, value]) =>
        isDeepStrictEqual(value, other.error?.[key]));
    });
  });
}

function readReport(report) {
  if (!nonempty(report)) return;
  try {
    const fields = JSON.parse(report);
    if (fields && typeof fields === "object" && !Array.isArray(fields)) return fields;
  } catch { /* A malformed report cannot support a decision. */ }
}

function quoted(rule, fields) {
  return ["intent", "impact", "findings", "edge"].includes(rule.field)
    && nonempty(rule.quote) && typeof fields[rule.field] === "string" && fields[rule.field].includes(rule.quote);
}

function validDecision(rule, report) {
  if (!nonempty(rule?.reason)) return false;
  if (rule.alignment === "unreported" || rule.alignment === "unclear") return true;
  return ["aligned", "mismatch"].includes(rule.alignment) && quoted(rule, report);
}

// The same operand may have JSON data and a renderer-supplied diagnostic.
// Reject conflicting values. Unrecognized diagnostic-only text is insufficient.
function operandStatus(error, key) {
  const text = error[key + "Inspect"];
  if (Object.hasOwn(error, key)) {
    if (text === undefined) return "present";
    const actual = inspect(error[key], { customInspect: false, getters: false, colors: false,
      depth: 10, maxArrayLength: 100, maxStringLength: 2048 });
    return actual === text ? "present" : "conflict";
  }
  return text === "undefined" || (typeof text === "string" && text.length <= 2048
    && /^(Map|Set)\(\d+\) \{[\s\S]*\}$/.test(text)) ? "present" : "missing";
}

export function reviewAssertions({ source, receipt, report, replay, review }) {
  const comparison = compareAuthoredTests({ source, receipt });
  if (!["review-required", "both-failed"].includes(comparison.status)) return { status: comparison.status, events: [] };
  if (replay !== undefined && (compareAuthoredTests({ source, receipt: replay }).status !== comparison.status
    || !sameRun(receipt, replay))) return { status: "replay-mismatch", events: [] };
  const fields = readReport(report);
  if (!fields) return { status: "invalid-report", events: [] };
  const reportSha256 = digest(report);
  const sites = assertionSites(source);
  const events = [];
  // The comparison already verified identical repeated head events.
  for (const [index, stage] of (replay ?? receipt).stages.slice(0, 2).entries()) {
    for (const test of stage.tests) {
      if (test.type !== "test:fail") continue;
      const { name, line, error } = test;
      const outcome = comparison.tests.find(item => sameTest(item, test)).outcome;
      const event = { phase: stage.phase, stageIndices: index ? [1] : [0, 2], name, line, outcome, error,
        ...locate(sites, test) };
      const keys = ["actual", "expected"];
      const states = keys.map(key => operandStatus(error, key));
      if (states.includes("conflict")) return { status: "conflicting-operands", events: [] };
      const missingOperands = keys.filter((_, i) => states[i] === "missing");
      const id = digest(JSON.stringify([receipt.sha256, reportSha256, event]));
      events.push({ id, ...event, missingOperands });
    }
  }
  const finish = status => ({ status, sha256: receipt.sha256, reportSha256, events });
  if (!events.length) return finish("no-failures");
  if (review === undefined) return finish(comparison.status);
  if (!Array.isArray(review?.events) || review.events.length !== events.length) return finish("invalid-review");
  for (const event of events) {
    const rule = review.events.find(item => item?.id === event.id);
    if (!validDecision(rule, fields)) return finish("invalid-review");
    if (rule.alignment === "aligned") {
      if (event.location !== "recorded") return finish("unverified-site");
      if (event.missingOperands.length) return finish("incomplete-operands");
    }
    event.review = rule;
  }
  if (comparison.status === "both-failed") return finish("both-failed");
  if (events.some(event => event.review.alignment !== "aligned")) return finish("not-aligned");
  return finish("aligned");
}

// These are judgments about a report, never evidence of a fix. The trusted
// evaluator keeps decisions separate from the authored report and source.
export function reviewPassingControls({ source, receipt, report, review }) {
  const comparison = compareAuthoredTests({ source, receipt });
  if (!["review-required", "both-failed"].includes(comparison.status)) return { status: comparison.status, controls: [] };
  if (receipt.stages.some(stage => stage.tests.some(test => test.skip || test.todo || test.cancelled)))
    return { status: "invalid-test-event", controls: [] };
  const fields = readReport(report);
  if (!fields) return { status: "invalid-report", controls: [] };
  const receiptSha256 = digest(JSON.stringify(receipt)), reportSha256 = digest(report);
  const sites = assertionSites(source, true);
  const controls = comparison.tests.filter(test => test.outcome === "stable").map(test => {
    const candidates = sites.filter(site => sameTest(site.test, test))
      .map(({ line, column, excerpt }) => ({ line, column, excerpt }));
    const control = { ...test, stageIndices: [0, 1, 2], candidates };
    const id = digest(JSON.stringify([receipt.sha256, receiptSha256, reportSha256, control]));
    return { id, ...control };
  });
  const finish = status => ({ status, sha256: receipt.sha256, receiptSha256, reportSha256, controls });
  if (!controls.length) return finish("no-controls");
  if (review === undefined) return finish("review-required");
  if (!Array.isArray(review?.controls) || review.controls.length !== controls.length) return finish("invalid-review");
  const decisions = new Map(review.controls.map(rule => [rule?.id, rule]));
  for (const control of controls) {
    const rule = decisions.get(control.id);
    if (!nonempty(rule?.reason)) return finish("invalid-review");
    if (["unreported", "unclear"].includes(rule.alignment)) {
      if (Object.keys(rule).length !== 3) return finish("invalid-review");
    } else if (Object.keys(rule).length !== 7 || !["consistent", "contradiction"].includes(rule.alignment)
      || !quoted(rule, fields)
      || !["base", "head", "both"].includes(rule.phase)
      || !control.candidates.some(site => isDeepStrictEqual(rule.assertion, site))) return finish("invalid-review");
  }
  for (const control of controls) control.review = decisions.get(control.id);
  return finish(["contradiction", "unclear", "consistent", "unreported"]
    .find(status => controls.some(control => control.review.alignment === status)));
}

async function read(file, max = 2 * 1024 * 1024) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > max) throw new Error("Expected a bounded regular file.");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true,
    options: { controls: { type: "boolean" }, replay: { type: "string" }, review: { type: "string" } } });
  if (positionals.length !== 1 || (values.controls && values.replay !== undefined))
    throw new Error("Usage: node authoring-assertions.mjs RUN_DIR [--controls | --replay FILE] [--review FILE]");
  const file = name => join(positionals[0], name);
  const json = async path => path === undefined ? undefined : JSON.parse(await read(path));
  const evaluate = values.controls ? reviewPassingControls : reviewAssertions;
  const result = evaluate({ source: await read(file("qa.test.mjs"), 65_536),
    report: await read(file("report.json")), receipt: await json(file("grade.json")),
    replay: await json(values.replay), review: await json(values.review) });
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== (values.controls ? "consistent" : "aligned")) process.exitCode = 1;
}
