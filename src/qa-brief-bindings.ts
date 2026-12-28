import ts from "typescript";
import { bindBriefSource } from "./qa-brief-syntax.js";
import { collectSourceStructure, type SourceStructure, type SymbolImport } from "./source-structure.js";

export interface BriefReferenceBinding {
  name: string;
  member?: string;
  defaultObjectCall?: boolean;
  line: number;
  start: number;
  owner?: string;
  call: boolean;
  declaration?: { name: string; line: number; endLine: number; start: number; topLevel: boolean; callable: boolean; factoryResult?: boolean };
  imported?: SymbolImport;
  typeOnly?: true;
}

export interface BriefTestBody {
  title: string;
  titleLine: number;
  start: number;
  end: number;
  firstLine: number;
  lastLine: number;
  asyncThrowAssertions: Set<number>;
}

interface BriefTestCall {
  start: number;
  end: number;
  firstLine: number;
  lastLine: number;
  body?: BriefTestBody;
}

export interface BriefBindings {
  structure: SourceStructure;
  esExports: SourceStructure["exports"];
  defaultObjectMembers?: Set<string>;
  references: BriefReferenceBinding[];
  assertionLines: Set<number>;
  staticModules: string[];
  testRunner?: { calls: BriefTestCall[]; node: boolean };
}

const nodeAssertionMethods = new Set([
  "deepEqual", "deepStrictEqual", "doesNotMatch", "doesNotReject", "doesNotThrow", "equal", "fail", "ifError",
  "match", "notDeepEqual", "notDeepStrictEqual", "notEqual", "notStrictEqual", "ok", "rejects", "strictEqual", "throws",
]);

// Follow assignment patterns to their target without treating obj.fn = ...
// as a write to obj, or a value in a destructuring default as a target.
function writesBinding(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isBinaryExpression(parent)) return parent.left === node
    && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  if (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) return parent.initializer === node;
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
  }
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node
    || ts.isPropertyAssignment(parent) && parent.initializer === node
    || ts.isObjectLiteralExpression(parent) || ts.isArrayLiteralExpression(parent)
    || ts.isSpreadAssignment(parent) || ts.isSpreadElement(parent)
    || ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent)
    || ts.isTypeAssertionExpression(parent) || ts.isNonNullExpression(parent)) return writesBinding(parent);
  return false;
}

// Bind only the supplied snapshot. Imports, compiler configuration and repository
// code are never loaded or evaluated to resolve a name.
export function collectBriefBindings(file: string, lines: string[]): BriefBindings | undefined {
  const bound = bindBriefSource(file, lines);
  if (!bound) return undefined;
  const { source, checker } = bound;
  const structure = collectSourceStructure(file, lines.join("\n"));
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  // Index coordinates identify eligible module declarations, but only their
  // actual AST nodes identify bindings. A parameter or local can share a name
  // and line with a module declaration without belonging to that declaration.
  const moduleDeclarations = new Set<ts.Node>();
  const staticModules: string[] = [];
  for (const statement of source.statements) {
    if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier
      && ts.isStringLiteral(statement.moduleSpecifier)) staticModules.push(statement.moduleSpecifier.text);
    const declarations = ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [statement];
    for (const declaration of declarations) if ((ts.isVariableDeclaration(declaration) || ts.isFunctionDeclaration(declaration)
      || ts.isClassDeclaration(declaration) || ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration))
      && declaration.name && ts.isIdentifier(declaration.name) && structure.declarations.some(entry =>
        entry.name === declaration.name!.getText(source) && entry.line === lineOf(declaration))) moduleDeclarations.add(declaration);
  }
  // TypeScript may synthesize a CommonJS alias at `exports.member`. Such a
  // property declaration is not a lexical binding that shadows the global.
  const unshadowed = (node: ts.Identifier): boolean => !checker.getSymbolAtLocation(node)?.declarations?.some(declaration =>
    !ts.isPropertyAccessExpression(declaration) && !ts.isElementAccessExpression(declaration) && !ts.isSourceFile(declaration));
  const requireOf = (node: ts.Expression | undefined): string | undefined => node && ts.isCallExpression(node)
    && ts.isIdentifier(node.expression) && node.expression.text === "require" && unshadowed(node.expression)
    && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) ? node.arguments[0].text : undefined;
  const importedOf = (declaration: ts.Declaration, name: string): SymbolImport | undefined => {
    const statement = ts.findAncestor(declaration, ts.isImportDeclaration);
    if (statement && ts.isStringLiteral(statement.moduleSpecifier)) {
      const imported = ts.isImportSpecifier(declaration) ? (declaration.propertyName ?? declaration.name).text
        : ts.isNamespaceImport(declaration) ? "*" : ts.isImportClause(declaration) ? "default" : undefined;
      if (imported) return { module: statement.moduleSpecifier.text, imported, local: name, line: lineOf(declaration) };
    }
    const variable = ts.isVariableDeclaration(declaration) ? declaration : ts.findAncestor(declaration, ts.isVariableDeclaration);
    const module = variable && requireOf(variable.initializer);
    if (!variable || !module) return undefined;
    const imported = ts.isIdentifier(variable.name) ? "*" : ts.isBindingElement(declaration) && declaration.parent === variable.name
      && (!declaration.propertyName || ts.isIdentifier(declaration.propertyName)) ? (declaration.propertyName ?? declaration.name).getText(source) : undefined;
    return imported ? { module, imported, local: name, line: lineOf(declaration) } : undefined;
  };
  // Preserve the ES exports separately. CommonJS properties can have different import semantics.
  const esExports = structure.exports.slice();
  // Literal CommonJS bindings use the same local/imported identities as ES imports.
  for (const statement of source.statements) if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      const names = ts.isIdentifier(declaration.name) ? [declaration.name]
        : ts.isObjectBindingPattern(declaration.name) ? declaration.name.elements.filter(element => !element.dotDotDotToken).map(element => element.name).filter(ts.isIdentifier) : [];
      for (const name of names) {
        const symbol = checker.getSymbolAtLocation(name);
        const value = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
        const imported = value && importedOf(value, name.text);
        if (imported && !structure.imports.some(entry => entry.local === imported.local && entry.line === imported.line)) structure.imports.push(imported);
      }
    }
  }
  const exportIdentifiers = new Set<ts.Node>();
  const exportTarget = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) exportIdentifiers.add(node);
    ts.forEachChild(node, exportTarget);
  };
  const exportName = (expression: ts.Expression): string | undefined => ts.isPropertyAccessExpression(expression)
    && (ts.isIdentifier(expression.expression) && expression.expression.text === "exports" && unshadowed(expression.expression)
      || ts.isPropertyAccessExpression(expression.expression) && ts.isIdentifier(expression.expression.expression)
        && expression.expression.expression.text === "module" && unshadowed(expression.expression.expression)
        && expression.expression.name.text === "exports") ? expression.name.text : undefined;
  for (const statement of source.statements) if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)
    && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const { left, right } = statement.expression;
    const name = exportName(left);
    if (name && ts.isIdentifier(right)) {
      structure.exports.push({ local: right.text, exported: name, line: lineOf(statement) });
      exportTarget(left); exportIdentifiers.add(right);
    }
    else if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === "module"
      && unshadowed(left.expression) && left.name.text === "exports") {
      exportTarget(left);
      if (ts.isIdentifier(right)) { structure.exports.push({ local: right.text, exported: "default", line: lineOf(statement) }); exportIdentifiers.add(right); }
      else if (ts.isObjectLiteralExpression(right)) for (const property of right.properties) {
        if (ts.isShorthandPropertyAssignment(property)) { structure.exports.push({ local: property.name.text, exported: property.name.text, line: lineOf(property) }); exportIdentifiers.add(property.name); }
        else if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && ts.isIdentifier(property.initializer)) {
          structure.exports.push({ local: property.initializer.text, exported: property.name.text, line: lineOf(property) });
          exportIdentifiers.add(property.initializer);
        }
      }
    }
  }
  // An object exported as a default does not introduce named exports. Keep
  // shorthand members separate, and reject any key that could be overwritten.
  const reassigned = new Set<ts.Declaration>();
  const defaultObjectMembers = (): Set<string> | undefined => {
    const assignments = source.statements.filter(ts.isExportAssignment);
    if (assignments.length !== 1 || assignments[0].isExportEquals || structure.exports.some(entry => entry.exported === "default")
      || structure.gaps.some(gap => gap.kind.startsWith("metadata-limit:"))) return undefined;
    const object = assignments[0].expression;
    if (!ts.isObjectLiteralExpression(object)) return undefined;
    const keys = new Set<string>(), members = new Set<string>();
    for (const property of object.properties) {
      if (!property.name || !ts.isIdentifier(property.name) || keys.has(property.name.text)) return undefined;
      keys.add(property.name.text);
      if (!ts.isShorthandPropertyAssignment(property) || property.objectAssignmentInitializer || property.name.text === "__proto__") continue;
      const declarations = checker.getShorthandAssignmentValueSymbol(property)?.declarations;
      if (declarations?.length !== 1 || !moduleDeclarations.has(declarations[0]) || reassigned.has(declarations[0])) continue;
      const declaration = declarations[0];
      if (ts.isFunctionDeclaration(declaration) && declaration.body || ts.isVariableDeclaration(declaration)
        && (declaration.parent.flags & ts.NodeFlags.Const) && declaration.initializer
        && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) members.add(property.name.text);
    }
    return members.size ? members : undefined;
  };
  const references: BriefReferenceBinding[] = [];
  const exposedDefaults = new Map<string, Set<string | undefined>>();
  const assertionLines = new Set<number>();
  const immutableCallImport = (declaration: ts.Declaration): boolean => {
    const clause = ts.findAncestor(declaration, ts.isImportClause);
    if (clause) return !clause.isTypeOnly && !ts.isNamespaceImport(declaration)
      && !(ts.isImportSpecifier(declaration) && declaration.isTypeOnly);
    const variable = ts.findAncestor(declaration, ts.isVariableDeclaration);
    return !!variable && (variable.parent.flags & ts.NodeFlags.Const) !== 0
      && !(ts.isBindingElement(declaration) && (declaration.initializer || declaration.dotDotDotToken));
  };
  const boundAssertion = (declaration: ts.Declaration | undefined, imported: SymbolImport | undefined): boolean => {
    if (declaration && imported && /^(?:node:)?assert(?:\/strict)?$/.test(imported.module)) {
      return immutableCallImport(declaration) && (nodeAssertionMethods.has(imported.imported) || imported.imported === "strict"
        || imported.imported === "default" && !!ts.findAncestor(declaration, ts.isImportClause));
    }
    // A destructured method of a known assertion factory is still a specific
    // binding. A same-named local function provides no such evidence.
    if (!declaration || !ts.isBindingElement(declaration) || !ts.isObjectBindingPattern(declaration.parent)
      || declaration.initializer || declaration.dotDotDotToken || !nodeAssertionMethods.has((declaration.propertyName ?? declaration.name).getText(source))) return false;
    const variable = declaration.parent.parent;
    if (!ts.isVariableDeclaration(variable) || !(variable.parent.flags & ts.NodeFlags.Const)
      || !variable.initializer || !ts.isCallExpression(variable.initializer) || !ts.isIdentifier(variable.initializer.expression)) return false;
    const factory = variable.initializer.expression;
    const binding = checker.getSymbolAtLocation(factory)?.declarations?.[0];
    const origin = binding && immutableCallImport(binding) ? importedOf(binding, factory.text) : undefined;
    if (origin?.module !== "@matteo.collina/tspl" || origin.imported !== "tspl") return false;
    const context = variable.initializer.arguments[0];
    const parameter = context && ts.isIdentifier(context) ? checker.getSymbolAtLocation(context)?.valueDeclaration : undefined;
    if (!parameter || !ts.isParameter(parameter)) return false;
    const callback = parameter.parent;
    if (!(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) || callback.parameters[0] !== parameter) return false;
    const test = callback.parent;
    if (!ts.isCallExpression(test) || test.arguments.at(-1) !== callback || !ts.isIdentifier(test.expression)) return false;
    const runner = checker.getSymbolAtLocation(test.expression)?.declarations?.[0];
    const testImport = runner && immutableCallImport(runner) ? importedOf(runner, test.expression.text) : undefined;
    return testImport?.module === "node:test" && ["test", "it", "default", "*"].includes(testImport.imported);
  };
  const ownerOf = (node: ts.Node): string | undefined => {
    for (let parent: ts.Node | undefined = node; parent; parent = parent.parent) {
      if ((ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isVariableDeclaration(parent)) && parent.name && ts.isIdentifier(parent.name)
        && moduleDeclarations.has(parent)) return parent.name.text;
    }
    return undefined;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && !exportIdentifiers.has(node)) {
      const parent = node.parent;
      const declarationName = (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent)
        || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent) || ts.isClassExpression(parent)
        || ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) || ts.isBindingElement(parent)) && parent.name === node;
      const propertyName = ts.isPropertyAccessExpression(parent) && parent.name === node
        || (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node;
      if (!declarationName && !propertyName && !ts.isImportSpecifier(parent) && !ts.isImportClause(parent)
        && !ts.isNamespaceImport(parent) && !ts.isExportSpecifier(parent)) {
        const symbol = ts.isShorthandPropertyAssignment(parent) ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
        const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
        const imported = declaration && importedOf(declaration, node.text);
        const member = ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent.name.text : undefined;
        let expression: ts.Node = member ? parent : node;
        while ((ts.isParenthesizedExpression(expression.parent) || ts.isAsExpression(expression.parent)
          || ts.isTypeAssertionExpression(expression.parent) || ts.isNonNullExpression(expression.parent)
          || ts.isSatisfiesExpression(expression.parent)) && expression.parent.expression === expression) expression = expression.parent;
        const callExpression = expression.parent;
        const call = (ts.isCallExpression(callExpression) || ts.isNewExpression(callExpression)) && callExpression.expression === expression;
        if (call && !member && ts.isCallExpression(callExpression) && boundAssertion(declaration, imported)
          && source.getLineAndCharacterOfPosition(callExpression.getEnd() - 1).line + 1 === lineOf(node)) assertionLines.add(lineOf(node));
        const topLevel = declaration && moduleDeclarations.has(declaration);
        if (topLevel && writesBinding(node)) reassigned.add(declaration);
        const defaultImport = imported?.imported === "default" && declaration
          && (ts.isImportClause(declaration) || ts.isImportSpecifier(declaration)) && !ts.isTypeOnlyImportDeclaration(declaration);
        // Default imports of the same module share the object across aliases.
        // An undefined member means the whole object may have escaped.
        if (defaultImport && !call) {
          const exposed = exposedDefaults.get(imported.module) ?? new Set<string | undefined>();
          exposed.add(member);
          exposedDefaults.set(imported.module, exposed);
        }
        references.push({ name: node.text, line: lineOf(node), start: node.getStart(source), owner: ownerOf(node), call, ...(member ? { member } : {}), ...(imported ? { imported } : {}),
          ...(imported && declaration && ts.isTypeOnlyImportDeclaration(declaration) ? { typeOnly: true as const } : {}),
          ...(defaultImport && call && member ? { defaultObjectCall: true } : {}),
          ...(declaration && !imported ? { declaration: { name: node.text, line: lineOf(declaration), endLine: source.getLineAndCharacterOfPosition(declaration.getEnd() - 1).line + 1,
            start: declaration.getStart(source), topLevel: !!topLevel,
            ...(topLevel && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent)
              && (declaration.parent.flags & ts.NodeFlags.Const) && declaration.initializer && ts.isCallExpression(declaration.initializer)
              ? { factoryResult: true } : {}),
            callable: ts.isFunctionDeclaration(declaration) || ts.isClassDeclaration(declaration) || ts.isVariableDeclaration(declaration) && !!declaration.initializer
              && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer)) } } : {}) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (exposedDefaults.size) for (const ref of references) {
    if (!ref.defaultObjectCall || !ref.imported) continue;
    const exposed = exposedDefaults.get(ref.imported.module);
    if (exposed?.has(undefined) || exposed?.has(ref.member)) delete ref.defaultObjectCall;
  }
  const testRunner = collectTestRunner(source, checker, lineOf);
  return { structure, esExports, staticModules, defaultObjectMembers: defaultObjectMembers(), references, assertionLines, ...(testRunner ? { testRunner } : {}) };
}

// Recognize declarations through test runner imports and immutable aliases.
// A name or a call outside the callback cannot establish test ownership.
function collectTestRunner(source: ts.SourceFile, checker: ts.TypeChecker,
  lineOf: (node: ts.Node) => number): BriefBindings["testRunner"] {
  type Runner = "ava" | "node:test";
  const runners = new Map<ts.Symbol, Runner>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const kind = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if ((kind !== "ava" && kind !== "node:test") || !clause || clause.isTypeOnly) continue;
    const runner = clause.name && checker.getSymbolAtLocation(clause.name);
    if (runner) runners.set(runner, kind);
    if (kind === "node:test" && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const entry of clause.namedBindings.elements) {
        if (entry.isTypeOnly || !["test", "it", "default"].includes((entry.propertyName ?? entry.name).text)) continue;
        const symbol = checker.getSymbolAtLocation(entry.name);
        if (symbol) runners.set(symbol, kind);
      }
    }
  }
  if (!runners.size) return undefined;

  const runnerKind = (expression: ts.Expression): Runner | undefined => {
    let avaOnly = false;
    while (ts.isPropertyAccessExpression(expression)) {
      const modifier = expression.name.text;
      if (modifier === "serial" || modifier === "failing") avaOnly = true;
      else if (modifier !== "only" && modifier !== "skip") return undefined;
      expression = expression.expression;
    }
    const symbol = ts.isIdentifier(expression) ? checker.getSymbolAtLocation(expression) : undefined;
    const kind = symbol && runners.get(symbol);
    return avaOnly && kind !== "ava" ? undefined : kind;
  };
  const calls: BriefTestCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && ts.isVariableDeclarationList(node.parent)
      && (node.parent.flags & ts.NodeFlags.Const) !== 0 && node.initializer) {
      const value = node.initializer;
      const kind = runnerKind(ts.isConditionalExpression(value) ? value.whenTrue : value);
      if (kind && (!ts.isConditionalExpression(value) || runnerKind(value.whenFalse) === kind)) {
        const symbol = checker.getSymbolAtLocation(node.name);
        if (symbol) runners.set(symbol, kind);
      }
    }
    const statement = ts.isExpressionStatement(node) ? node.expression : undefined;
    const expression = statement && ts.isAwaitExpression(statement) ? statement.expression : statement;
    const call = expression && ts.isCallExpression(expression) ? expression : undefined;
    const kind = call && runnerKind(call.expression);
    if (call && kind) {
      // Even an unrecognised nested title or callback must not supply
      // evidence to an enclosing test through its title or options.
      const range: BriefTestCall = { start: call.getStart(source), end: call.getEnd(), firstLine: lineOf(call),
        lastLine: source.getLineAndCharacterOfPosition(call.getEnd() - 1).line + 1 };
      calls.push(range);
      const title = call.arguments[0], callback = call.arguments.at(-1);
      if ((call.arguments.length === 2 || (kind === "node:test" && call.arguments.length === 3))
        && title && ts.isStringLiteralLike(title) && callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
        const body = callback.body;
        const parameter = callback.parameters[0]?.name;
        const receiver = parameter && ts.isIdentifier(parameter) ? checker.getSymbolAtLocation(parameter) : undefined;
        const asyncThrowAssertions = new Set<number>();
        if (receiver && kind === "ava") {
          const collectAssertions = (child: ts.Node): void => {
            if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression)) {
              const access = child.expression;
              if ((access.name.text === "throwsAsync" || access.name.text === "notThrowsAsync")
                && ts.isIdentifier(access.expression) && checker.getSymbolAtLocation(access.expression) === receiver) {
                asyncThrowAssertions.add(lineOf(access));
              }
            }
            ts.forEachChild(child, collectAssertions);
          };
          collectAssertions(body);
        }
        // The brief stores use coordinates by line. Leave shared boundary
        // lines unassigned rather than attributing a neighboring statement.
        let firstLine = lineOf(body);
        let lastLine = source.getLineAndCharacterOfPosition(body.getEnd() - 1).line + 1;
        const statementStart = node.getStart(source);
        const statementEnd = node.getEnd();
        if (lineOf(node) === firstLine
          && source.text.slice(source.getPositionOfLineAndCharacter(firstLine - 1, 0), statementStart).trim()) firstLine++;
        if (source.getLineAndCharacterOfPosition(statementEnd).line + 1 === lastLine) {
          const newline = source.text.indexOf("\n", statementEnd);
          const after = source.text.slice(statementEnd, newline === -1 ? undefined : newline).trimStart();
          if (after && !after.startsWith("//")) lastLine--;
        }
        if (firstLine <= lastLine) range.body = { title: title.text, titleLine: lineOf(title), start: body.getStart(source), end: body.getEnd(),
          firstLine, lastLine, asyncThrowAssertions };
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  // The innermost containing call owns each position.
  return { calls: calls.reverse(), node: [...runners.values()].includes("node:test") };
}
