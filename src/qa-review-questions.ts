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
function owner(node: ts.Node, propertyFunctions = false): string | undefined {
  const names: string[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) {
      const name = (parent as ts.FunctionDeclaration).name;
      if (name) names.unshift(name.getText());
      else if ((ts.isArrowFunction(parent) || ts.isFunctionExpression(parent))
        && ts.isVariableDeclaration(parent.parent) && ts.isIdentifier(parent.parent.name)) names.unshift(parent.parent.name.text);
      else if (propertyFunctions && ts.isPropertyAssignment(parent.parent) && ts.isIdentifier(parent.parent.name))
        names.unshift(parent.parent.name.text);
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

// Compare direct accesses on the same named parameter, not property names from
// unrelated objects. Only flag a predicate guarding the fallback of a return.
function fallbackRead(file: string, before: BriefSnapshot, after: BriefSnapshot, added: Set<number>): ReviewQuestionDraft | undefined {
  const prior = new Map<string, Set<string>>();
  const visitFunctions = ({ source, checker }: BriefSnapshot, base: boolean): ReviewQuestionDraft | undefined => {
    for (const statement of source.statements) {
      const declaration = ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1
        ? statement.declarationList.declarations[0] : undefined;
      const fn = ts.isFunctionDeclaration(statement) ? statement : declaration?.initializer;
      const name = declaration?.name ?? (ts.isFunctionDeclaration(statement) ? statement.name : undefined);
      if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isFunctionDeclaration(fn)) || !fn.body
        || !name || !ts.isIdentifier(name) || checker.getSymbolAtLocation(name)?.declarations?.length !== 1) continue;
      const params = new Map<ts.Symbol, Set<string>>();
      for (const [i, parameter] of fn.parameters.entries()) {
        if (!ts.isIdentifier(parameter.name)) continue;
        const symbol = checker.getSymbolAtLocation(parameter.name);
        if (symbol?.declarations?.length !== 1) continue;
        const key = JSON.stringify([name.text, i, parameter.name.text]);
        if (base) prior.set(key, new Set());
        const accesses = prior.get(key);
        if (accesses) params.set(symbol, accesses);
      }
      if (!params.size) continue;
      const visit = (node: ts.Node): ReviewQuestionDraft | undefined => {
        if (!base && ts.isFunctionLike(node)) return;
        if ((!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) || !ts.isIdentifier(node.expression))
          return ts.forEachChild(node, visit);
        const symbol = checker.getSymbolAtLocation(node.expression);
        const reads = symbol && params.get(symbol);
        if (!reads) return ts.forEachChild(node, visit);
        if (base) {
          const parent = node.parent;
          if (ts.isDeleteExpression(parent) || (ts.isBinaryExpression(parent) && parent.left === node
            && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)) return ts.forEachChild(node, visit);
          reads.add(ts.isPropertyAccessExpression(node) ? node.name.text
            : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : "*");
          return ts.forEachChild(node, visit);
        }
        if (!ts.isPropertyAccessExpression(node) || node.questionDotToken || reads.has("*") || reads.has(node.name.text)) return;
        const line = source.getLineAndCharacterOfPosition(node.name.getStart(source)).line + 1;
        const call = node.parent, gate = call.parent;
        if (!added.has(line) || !ts.isCallExpression(call) || call.arguments.length !== 1 || call.arguments[0] !== node
          || !ts.isIdentifier(call.expression) || !ts.isBinaryExpression(gate) || gate.left !== call
          || gate.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) return;
        let current: ts.Node = gate;
        while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
        const fallback = current.parent;
        if (!ts.isBinaryExpression(fallback) || fallback.right !== current || fallback.operatorToken.kind !== ts.SyntaxKind.BarBarToken) return;
        current = fallback;
        while (ts.isParenthesizedExpression(current.parent) || (ts.isBinaryExpression(current.parent)
          && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(current.parent.operatorToken.kind)))
          current = current.parent;
        if (!ts.isReturnStatement(current.parent) && current !== fn.body) return;
        const member = excerpt(`${node.expression.text}.${node.name.text}`);
        return { key: ["fallback-read", file, name.text, member, String(line)],
          observation: `A new fallback condition reads ${member} at ${file}:${line} before evaluating the rest of the condition.`,
          question: "Could a getter cause side effects or throw on an input that previously skipped this read?",
          next: "Compare base and head for that input. Test any new failure separately from the intended fix.",
        };
      };
      const question = visit(fn.body);
      if (question) return question;
    }
  };
  visitFunctions(before, true);
  return visitFunctions(after, false);
}

interface ProductExit { key: string; line: number; product: number; division: number; end: number }

// Only connect adjacent statements using the same binding. In particular an
// ordinary zero check on one input is not evidence of a rounded product.
function productExit(node: ts.IfStatement, { source, checker }: BriefSnapshot): ProductExit | undefined {
  const condition = node.expression;
  if (node.elseStatement || !ts.isBlock(node.parent) || !ts.isBinaryExpression(condition)
    || condition.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return;
  const branch = ts.isBlock(node.thenStatement) && node.thenStatement.statements.length === 1
    ? node.thenStatement.statements[0] : node.thenStatement;
  if (!ts.isReturnStatement(branch)) return;
  const [name, zero] = ts.isIdentifier(condition.left) ? [condition.left, condition.right] : [condition.right, condition.left];
  if (!ts.isIdentifier(name) || !ts.isNumericLiteral(zero) || zero.text !== "0") return;
  const symbol = checker.getSymbolAtLocation(name);
  const declaration = symbol?.valueDeclaration;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)
    || !ts.isVariableDeclarationList(declaration.parent) || declaration.parent.declarations.length !== 1) return;
  let value = declaration.initializer;
  if (value && ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression)
    && value.expression.name.text === "sqrt" && ts.isIdentifier(value.expression.expression)
    && value.expression.expression.text === "Math" && !checker.getSymbolAtLocation(value.expression.expression)
    && value.arguments.length === 1) value = value.arguments[0];
  if (!value || !ts.isBinaryExpression(value) || value.operatorToken.kind !== ts.SyntaxKind.AsteriskToken) return;
  for (let factor of [value.left, value.right]) {
    while (ts.isParenthesizedExpression(factor) || (ts.isPrefixUnaryExpression(factor)
      && (factor.operator === ts.SyntaxKind.MinusToken || factor.operator === ts.SyntaxKind.PlusToken))) {
      factor = ts.isParenthesizedExpression(factor) ? factor.expression : factor.operand;
    }
    // Scaling a nonzero number by a magnitude >= 1 cannot round it to zero.
    if (ts.isBigIntLiteral(factor) || (ts.isNumericLiteral(factor) && !(Number(factor.text) > 0 && Number(factor.text) < 1))) return;
  }
  const scope = owner(node, true);
  if (scope === undefined) return;
  const statements = node.parent.statements, index = statements.indexOf(node);
  if (index < 1 || statements[index - 1] !== declaration.parent.parent) return;
  const next = statements[index + 1];
  if (!next) return;
  const quotient = ts.isVariableStatement(next) && next.declarationList.declarations.length === 1
    ? next.declarationList.declarations[0].initializer : ts.isReturnStatement(next) ? next.expression : undefined;
  if (!quotient || !ts.isBinaryExpression(quotient) || quotient.operatorToken.kind !== ts.SyntaxKind.SlashToken
    || !ts.isIdentifier(quotient.right) || checker.getSymbolAtLocation(quotient.right) !== symbol) return;
  const line = (n: ts.Node) => source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1;
  return { key: JSON.stringify([scope, name.text]), line: line(node), product: line(value), division: line(quotient), end: line(branch) };
}

function exits(snapshot: BriefSnapshot, changed: ReadonlySet<number>): { guards: Exit[]; throws: Exit[]; products: ProductExit[] } {
  const { source } = snapshot;
  const guards: Exit[] = [], throws: Exit[] = [], products: ProductExit[] = [];
  const printer = ts.createPrinter({ removeComments: true });
  const text = (node: ts.Node): string => printer.printNode(ts.EmitHint.Unspecified, node, source).trim();
  const visit = (node: ts.Node): void => {
    if (ts.isIfStatement(node)) {
      const product = productExit(node, snapshot);
      if (product) products.push(product);
    }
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
  return { guards, throws, products };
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

function unmatched<T extends { key: string }>(previous: T[], current: T[]): T[] {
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
  const hasExits = hunks.some(hunk => hunk.lines.some(line => /^[+-]/.test(line) && /\b(?:if|throw)\b/.test(line)))
    || (hunks.some(hunk => hunk.lines.some(line => line.startsWith("+") && /\breturn\b/.test(line)))
      && head.some(line => /\bif\b.*===\s*0\b|\bif\b.*\b0\s*===/.test(line)));
  const hasDeferredWrite = hunks.some(hunk => hunk.lines.some(line => line.startsWith("+") && /\.\s*[\w$]+\s*=\s*true\b/.test(line)));
  // The predicate, its argument and the operators can span several lines.
  const hasFallback = hunks.some(hunk => hunk.lines.some(line => line.startsWith("+") && /\.\s*[\w$]+/.test(line)))
    && head.some(line => line.includes("&&")) && head.some(line => line.includes("||"));
  if (!hasExits && !hasDeferredWrite && !hasFallback) return [];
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
  if (!hasExits && !hasFallback) return questions;
  const before = bindBriefSource(file, base.map(row => row.text));
  if (!before) return questions;
  if (hasFallback) {
    const read = fallbackRead(file, before, after, added);
    if (read) questions.push(read);
  }
  if (!hasExits) return questions;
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
  for (const guard of unmatched(newExits.products, oldExits.products)) {
    if (!added.has(guard.line) && !added.has(guard.end)) continue;
    questions.push({ key: ["product-zero-exit", file, guard.key, String(guard.line)],
      observation: `A return guarded by equality to zero at ${file}:${guard.line} follows a product on line ${guard.product} and skips division on line ${guard.division}.`,
      question: "Could floating-point underflow reach this branch with nonzero factors?",
      next: "For exact zero, trace the final result in base and head even if a diagnostic is logged. Separately compare tiny nonzero and ordinary inputs.",
    });
  }
  return questions.slice(0, 2);
}
