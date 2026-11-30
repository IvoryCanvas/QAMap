import ts from "typescript";
import { deferredUpdate } from "./qa-review-deferred.js";
import { bindBriefSource, comparedBaseLines, hasPlainParameters, type BriefHunk, type BriefSnapshot } from "./qa-brief-syntax.js";

export interface GuardBoundary { symbol: string; valueIndex: number; arrayIndex: number }
export interface ReviewQuestionDraft {
  key: string[];
  observation: string;
  question: string;
  next: string;
  boundary?: GuardBoundary;
  assertionNext?: string;
}
interface Exit { key: string; line: number; text: string; kind: "return" | "throw"; guard?: LengthGuard }
interface LengthGuard {
  boundary: GuardBoundary;
  operator: ts.SyntaxKind;
  context: string;
  declaration: ts.FunctionDeclaration;
  alias?: string;
  synchronous: boolean;
}
const relational = new Set([
  ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
]);
const excerpt = (value: string): string => Array.from(value).length > 140 ? `${Array.from(value).slice(0, 137).join("")}...` : value;

// Only named lexical owners establish identity; do not equate unrelated callbacks.
function owner(node: ts.Node): string | undefined {
  const names: string[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) {
      const name = (parent as ts.FunctionDeclaration).name;
      if (name) names.unshift(name.getText());
      else if ((ts.isArrowFunction(parent) || ts.isFunctionExpression(parent))
        && ts.isVariableDeclaration(parent.parent) && ts.isIdentifier(parent.parent.name)) names.unshift(parent.parent.name.text);
      else return undefined;
    } else if (ts.isClassDeclaration(parent)) {
      if (!parent.name) return undefined;
      names.unshift(parent.name.text);
    }
  }
  return JSON.stringify(names);
}

function lengthGuard(node: ts.IfStatement, { source, checker }: BriefSnapshot, text: (node: ts.Node) => string): LengthGuard | undefined {
  if (!ts.isExternalModule(source) && !/\.[m][jt]s$/.test(source.fileName)) return undefined;
  const body = node.parent;
  const fn = body.parent;
  if (!ts.isBlock(body) || !ts.isFunctionDeclaration(fn) || fn.body !== body || fn.parent !== source || !fn.name
    || checker.getSymbolAtLocation(fn.name)?.declarations?.length !== 1 || !hasPlainParameters(fn)) return undefined;
  const condition = node.expression;
  if (!ts.isBinaryExpression(condition) || !relational.has(condition.operatorToken.kind)) return undefined;
  const parameterIndex = (expression: ts.Expression): number => {
    if (!ts.isIdentifier(expression)) return -1;
    const declarations = checker.getSymbolAtLocation(expression)?.declarations;
    return declarations?.length === 1 && ts.isParameter(declarations[0]) ? fn.parameters.indexOf(declarations[0]) : -1;
  };
  const valueIndex = parameterIndex(condition.left);
  if (valueIndex < 0) return undefined;
  let length = condition.right;
  let alias: string | undefined;
  const first = body.statements[0];
  if (first !== node) {
    // Before the first guard a getter cannot change the left parameter through
    // a closure the function has handed out, even though the property read moves.
    if (body.statements[1] !== node || !ts.isVariableStatement(first) || first.modifiers?.length
      || !ts.isIdentifier(length) || (first.declarationList.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const
      || first.declarationList.declarations.length !== 1) return undefined;
    const local = first.declarationList.declarations[0];
    if (!local.initializer || !ts.isIdentifier(local.name) || /^(?:eval|arguments)$/.test(local.name.text)
      || checker.getSymbolAtLocation(length)?.valueDeclaration !== local) return undefined;
    alias = local.name.text;
    length = local.initializer;
  }
  if (!ts.isPropertyAccessExpression(length) || length.questionDotToken || length.name.text !== "length") return undefined;
  const arrayIndex = parameterIndex(length.expression);
  if (arrayIndex < 0) return undefined;
  // The branches, signature and remaining code must agree after removing the
  // extraction. Compare the statements separately to ignore outer block layout.
  const signature = ts.factory.updateFunctionDeclaration(fn, fn.modifiers, fn.asteriskToken, fn.name, fn.typeParameters, fn.parameters, fn.type, undefined);
  const context = JSON.stringify([text(signature), text(node.thenStatement), node.elseStatement && text(node.elseStatement),
    body.statements.slice(alias ? 2 : 1).map(text)]);
  return { boundary: { symbol: fn.name.text, valueIndex, arrayIndex }, operator: condition.operatorToken.kind,
    context, declaration: fn, alias, synchronous: !fn.asteriskToken && !fn.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) };
}

function exits(snapshot: BriefSnapshot, changed: ReadonlySet<number>): { guards: Exit[]; throws: Exit[] } {
  const { source } = snapshot;
  const guards: Exit[] = [], throws: Exit[] = [];
  const printer = ts.createPrinter({ removeComments: true });
  const text = (node: ts.Node): string => printer.printNode(ts.EmitHint.Unspecified, node, source).trim();
  const visit = (node: ts.Node): void => {
    const scope = ts.isIfStatement(node) || ts.isThrowStatement(node) ? owner(node) : undefined;
    if (scope !== undefined && ts.isIfStatement(node)) {
      const last = ts.isBlock(node.thenStatement) ? node.thenStatement.statements.at(-1) : node.thenStatement;
      if (last && (ts.isReturnStatement(last) || ts.isThrowStatement(last))) {
        const kind = ts.isReturnStatement(last) ? "return" : "throw";
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        guards.push({ key: JSON.stringify([scope, text(node.expression), kind]),
          line, text: text(node.expression), kind, guard: changed.has(line) ? lengthGuard(node, snapshot, text) : undefined });
      }
    }
    if (scope !== undefined && ts.isThrowStatement(node)) {
      throws.push({ key: JSON.stringify([scope, text(node)]),
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, text: text(node), kind: "throw" });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { guards, throws };
}

function sameGuardContext(before: LengthGuard, after: LengthGuard): boolean {
  return before.boundary.symbol === after.boundary.symbol && before.boundary.valueIndex === after.boundary.valueIndex
    && before.boundary.arrayIndex === after.boundary.arrayIndex && before.context === after.context;
}

function canExtract(before: LengthGuard, after: LengthGuard): boolean {
  if (before.alias || !after.alias || before.operator !== after.operator) return false;
  // An introduced binding can capture a previously free reference. Direct eval
  // can observe the new binding without mentioning its name in the syntax.
  const mentionsAlias = (node: ts.Node): boolean => ts.isIdentifier(node) && (node.text === after.alias || node.text === "eval")
    || !!ts.forEachChild(node, child => mentionsAlias(child) || undefined);
  return !mentionsAlias(before.declaration);
}

function inclusivityChanged(before: ts.SyntaxKind, after: ts.SyntaxKind): boolean {
  const greater = [ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken];
  const less = [ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken];
  return before !== after && [greater, less].some(pair => pair.includes(before) && pair.includes(after));
}

function unmatched(previous: Exit[], current: Exit[]): Exit[] {
  const counts = new Map<string, number>();
  for (const item of current) counts.set(item.key, (counts.get(item.key) ?? 0) + 1);
  return previous.filter(item => {
    const count = counts.get(item.key) ?? 0;
    if (count) { counts.set(item.key, count - 1); return false; }
    return true;
  });
}

/** Bounded syntax evidence, not product requirements or control-flow proof. */
export function controlFlowQuestions(file: string, hunks: Array<BriefHunk & { oldStart: number }>, head: string[]): ReviewQuestionDraft[] {
  if (!/\.[cm]?[jt]sx?$/.test(file)) return [];
  const hasExits = hunks.some(hunk => hunk.lines.some(line => /^[+-]/.test(line) && /\b(?:if|throw)\b/.test(line)));
  const hasDeferredWrite = hunks.some(hunk => hunk.lines.some(line => line.startsWith("+") && /\.\s*[\w$]+\s*=\s*true\b/.test(line)));
  if (!hasExits && !hasDeferredWrite) return [];
  const removed = new Set<number>(), added = new Set<number>();
  for (const hunk of hunks) {
    let oldLine = hunk.oldStart, newLine = hunk.newStart;
    for (const line of hunk.lines) {
      if (line.startsWith("-")) removed.add(oldLine++);
      else if (line.startsWith("+")) added.add(newLine++);
      else { oldLine++; newLine++; }
    }
  }
  if (!removed.size && !added.size) return [];
  const base = comparedBaseLines(hunks, head);
  if (!base) return [];
  const after = bindBriefSource(file, head);
  if (!after) return [];
  const questions: ReviewQuestionDraft[] = [];
  if (hasDeferredWrite) {
    const unchanged = new Set(base.flatMap(row => row.headLine === undefined ? [] : [row.headLine]));
    const update = deferredUpdate(after, added, unchanged);
    if (update) {
      const at = (line: number): string => `${file}:${line}`;
      const consumers = update.consumers.map(({ guard, call }) => `${at(call)} (guard ${at(guard)})`).join(" and ");
      questions.push({ key: ["deferred-state-update", file, update.pending, update.helper, String(update.opened)],
        observation: `New pending flag ${update.pending} at ${at(update.opened)} precedes callback registration at ${at(update.registered)}. Existing branches gated by ${update.companion} call ${update.helper} at ${consumers}. The helper writes state at ${at(update.write)}.`,
        question: "Could an existing branch update the same state before the deferred callback runs?",
        next: "Check whether the receivers can be the same object and exercise an update while the callback is pending.",
      });
    }
  }
  if (!hasExits) return questions;
  const before = bindBriefSource(file, base.map(row => row.text));
  if (!before) return questions;
  const oldExits = exits(before, removed), newExits = exits(after, added);
  const replacements = new Map(unmatched(newExits.guards, oldExits.guards).filter(item => item.guard && added.has(item.line))
    .map(item => [item.guard!.boundary.symbol, item.guard!] as const));
  for (const guard of unmatched(oldExits.guards, newExits.guards).filter(item => removed.has(item.line))) {
    const old = guard.guard;
    const replacement = old && replacements.get(old.boundary.symbol);
    let boundary: GuardBoundary | undefined;
    if (old && replacement && sameGuardContext(old, replacement)) {
      if (canExtract(old, replacement)) continue;
      if (old.synchronous && !old.alias && !replacement.alias && inclusivityChanged(old.operator, replacement.operator)) boundary = replacement.boundary;
    }
    questions.push({ key: ["changed-exit-guard", file, guard.key],
      observation: `Base guard at ${file}:${guard.line} (base): if (${excerpt(guard.text)}); its branch ended in ${guard.kind}. This guard or its exit changed.`,
      question: `Should inputs matching this base guard still ${guard.kind === "return" ? "return" : "raise an error"} before the remaining work?`,
      next: "Find the reviewed policy for these inputs; record its source and input -> expected result before proposing a check. Tests remain not-run.",
      ...(boundary ? { boundary } : {}),
    });
  }
  for (const item of unmatched(newExits.throws, oldExits.throws).filter(item => added.has(item.line))) {
    questions.push({ key: ["new-throw", file, item.key], observation: `Added throw at ${file}:${item.line} (head): ${excerpt(item.text)}`,
      question: "Which caller-visible outcome is intended for this new error path?",
      next: "Read the callers and their error handling, then record the reviewed outcome and policy source. Existing assertions are unexecuted evidence.",
    });
  }
  return questions.slice(0, 2);
}
