import ts from "typescript";
import { bindBriefSource, hasPlainParameters } from "./qa-brief-syntax.js";
import type { GuardBoundary } from "./qa-review-questions.js";

function primitive(node: ts.Expression): boolean {
  return ts.isStringLiteral(node) || ts.isNumericLiteral(node) || node.kind === ts.SyntaxKind.NullKeyword
    || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword;
}

function literal(node: ts.Expression): boolean {
  return primitive(node) || ts.isArrayLiteralExpression(node) && node.elements.every(primitive)
    || ts.isObjectLiteralExpression(node) && node.properties.every(property => ts.isPropertyAssignment(property)
      && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && primitive(property.initializer));
}

interface BoundaryAssertion {
  line: number;
  assertLine: number;
  start: number;
  callee: string;
  assertStart: number;
  strictImportRequired: boolean;
  text: string;
}

/** Read literal equality assertions whose actual value is the boundary call itself. */
export function boundaryAssertions(file: string, lines: string[], sites: ReadonlySet<number>, boundary: GuardBoundary): BoundaryAssertion[] {
  const source = ts.createSourceFile(file, lines.join("\n"), ts.ScriptTarget.Latest, true);
  const printer = ts.createPrinter({ removeComments: true });
  const findings: BoundaryAssertion[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && !node.questionDotToken && ts.isPropertyAccessExpression(node.expression)
      && !node.expression.questionDotToken && ts.isIdentifier(node.expression.expression) && node.arguments.length === 2) {
      const method = node.expression.name.text;
      const strictImportRequired = method === "equal" || method === "deepEqual";
      const [actual, expected] = node.arguments;
      if ((strictImportRequired || method === "strictEqual" || method === "deepStrictEqual")
        && ts.isCallExpression(actual) && !actual.questionDotToken && ts.isIdentifier(actual.expression)) {
        const start = actual.expression.getStart(source);
        const line = source.getLineAndCharacterOfPosition(start).line + 1;
        const [index, array] = [actual.arguments[boundary.valueIndex], actual.arguments[boundary.arrayIndex]];
        if (sites.has(line) && index && array && ts.isNumericLiteral(index) && ts.isArrayLiteralExpression(array)
          && Number(index.text) === array.elements.length && actual.arguments.every(literal) && literal(expected)) {
          const text = printer.printNode(ts.EmitHint.Unspecified, node, source);
          if (text.length <= 150 && !/[\r\n\u2028\u2029]/.test(text)) {
            const assertStart = node.expression.expression.getStart(source);
            const assertLine = source.getLineAndCharacterOfPosition(assertStart).line + 1;
            findings.push({ line, assertLine, start, callee: actual.expression.text, assertStart, strictImportRequired, text });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

/** Require plain forwarding followed by a return that references the result. */
export function forwardedBoundaryCall(file: string, lines: string[], owner: string, line: number,
  boundary: GuardBoundary): { name: string; start: number } | undefined {
  const snapshot = bindBriefSource(file, lines);
  if (!snapshot) return undefined;
  const { source, checker } = snapshot;
  const declarations = source.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === owner && !!node.body);
  if (declarations.length !== 1) return undefined;
  const fn = declarations[0];
  if (!hasPlainParameters(fn) || fn.asteriskToken || fn.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) return undefined;
  const { body, parameters } = fn;
  const first = body!.statements[0];
  if (!first) return undefined;
  const local = ts.isVariableStatement(first) && (first.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const
    && first.declarationList.declarations.length === 1 ? first.declarationList.declarations[0] : undefined;
  const call = ts.isReturnStatement(first) ? first.expression : local?.initializer;
  if (!call || !ts.isCallExpression(call) || call.questionDotToken || !ts.isIdentifier(call.expression)
    || call.arguments.length !== parameters.length) return undefined;
  const start = call.expression.getStart(source);
  if (source.getLineAndCharacterOfPosition(start).line + 1 !== line) return undefined;
  const forwarded = call.arguments.every((arg, index) => {
    const declarations = ts.isIdentifier(arg) && checker.getSymbolAtLocation(arg)?.declarations;
    return declarations && declarations.length === 1 && declarations[0] === parameters[index];
  });
  if (!forwarded || parameters.length <= Math.max(boundary.valueIndex, boundary.arrayIndex)) return undefined;
  if (local) {
    if (!ts.isIdentifier(local.name)) return undefined;
    const result = checker.getSymbolAtLocation(local.name);
    const usesResult = (node: ts.Node): boolean => ts.isIdentifier(node) && checker.getSymbolAtLocation(node) === result
      || !ts.isFunctionLike(node) && !ts.isClassLike(node) && !!ts.forEachChild(node, child => usesResult(child) || undefined);
    const returns = (node: ts.Statement): boolean => ts.isReturnStatement(node)
      || ts.isBlock(node) && node.statements.some(ts.isReturnStatement);
    let affectsReturn = false;
    for (const statement of body!.statements.slice(1)) {
      if (ts.isReturnStatement(statement)) {
        affectsReturn = !!statement.expression && usesResult(statement.expression);
        break;
      }
      if (ts.isThrowStatement(statement)) break;
      if (ts.isIfStatement(statement) && usesResult(statement.expression)
        && (returns(statement.thenStatement) || statement.elseStatement && returns(statement.elseStatement))) {
        affectsReturn = true;
        break;
      }
    }
    if (!result || !affectsReturn) return undefined;
  }
  return { name: call.expression.text, start };
}
