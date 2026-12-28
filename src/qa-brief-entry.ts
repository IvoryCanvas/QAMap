import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";

interface Snapshot {
  read(file: string): Promise<string[] | undefined>;
  size(file: string): Promise<number>;
}

const sourcePath = /^(?!.*\.d\.m?ts$)[\w./-]{1,140}\.m?[jt]s$/;
function importName(name: string): boolean {
  return /^[A-Za-z_$][\w$]{0,63}$/.test(name) && name !== "eval" && name !== "arguments"
    && ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, name).scan() === ts.SyntaxKind.Identifier;
}

// Read only pinned blobs. A direct path is evidence for a test author, not a
// guarantee about the loader, transitive dependencies or behavior at runtime.
async function inspect(file: string, snapshot: Snapshot) {
  if (!(await snapshot.size(file) <= 128 * 1024)) return;
  const lines = await snapshot.read(file);
  if (!lines) return;
  const source = ts.createSourceFile(file, lines.join("\n"), ts.ScriptTarget.Latest, true);
  if ((source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length) return;
  const local = new Map<string, string>();
  const names = new Map<string, string>();
  const imports = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isImportEqualsDeclaration(statement)) return;
    if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause, bindings = clause?.namedBindings;
        if (clause?.isTypeOnly || (!clause?.name && bindings && ts.isNamedImports(bindings)
          && bindings.elements.length && bindings.elements.every(item => item.isTypeOnly))) continue;
      } else {
        if (statement.isTypeOnly) continue;
        if (!statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          for (const item of statement.exportClause.elements) {
            if (!item.isTypeOnly && ts.isIdentifier(item.name)) names.set(item.name.text, (item.propertyName ?? item.name).text);
          }
        }
      }
      if (!statement.moduleSpecifier) continue;
      if (!ts.isStringLiteral(statement.moduleSpecifier)) return;
      const spec = statement.moduleSpecifier.text;
      if (spec.startsWith("node:") && isBuiltin(spec)) continue;
      // Deliberately avoid guessing extensions, package exports or build aliases.
      if (!/^\.{1,2}\//.test(spec) || !sourcePath.test(spec)) return;
      const target = path.posix.join(path.posix.dirname(file), spec);
      if (target.startsWith("../") || imports.size >= 16) return;
      imports.add(target);
      continue;
    }
    if (!ts.isFunctionDeclaration(statement) && !ts.isVariableStatement(statement)) continue;
    const modifiers = ts.getModifiers(statement);
    if (modifiers?.some(token => token.kind === ts.SyntaxKind.DefaultKeyword || token.kind === ts.SyntaxKind.DeclareKeyword)) continue;
    const add = (name: string, node: ts.Node) => {
      local.set(name, node.getText(source));
      if (modifiers?.some(token => token.kind === ts.SyntaxKind.ExportKeyword)) names.set(name, name);
    };
    if (ts.isFunctionDeclaration(statement)) {
      if (statement.name && statement.body) add(statement.name.text, statement);
    } else if (statement.declarationList.flags & ts.NodeFlags.Const) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name) && initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
          add(name.text, initializer);
        }
      }
    }
  }
  const dynamic = (node: ts.Node): boolean => ts.isCallExpression(node)
    && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")
    || Boolean(ts.forEachChild(node, dynamic));
  if (!local.size || dynamic(source)) return;
  for (const target of imports) if (!Number.isFinite(await snapshot.size(target))) return;
  const functions = new Map<string, string>();
  for (const [name, binding] of names) {
    const declaration = local.get(binding);
    if (declaration && importName(name)) functions.set(name, declaration);
  }
  return { functions, imports: imports.size };
}

export async function sharedTestEntry(files: string[], base: Snapshot, head: Snapshot): Promise<string> {
  let best: { cost: number; text: string } | undefined;
  const candidates = files.filter(file => sourcePath.test(file) && !file.startsWith("../")
    && path.posix.normalize(file) === file && !path.posix.isAbsolute(file));
  for (const file of candidates.slice(0, 24)) {
    const after = await inspect(file, head).catch(() => undefined);
    if (!after?.functions.size) continue;
    const before = await inspect(file, base).catch(() => undefined);
    if (!before) continue;
    for (const [name, declaration] of after.functions) {
      const original = before.functions.get(name);
      if (!original || original === declaration) continue;
      const cost = before.imports + after.imports;
      if (!best || cost < best.cost) {
        best = { cost, text: `Base + head (static, repo root): import { ${name} } from './${file}' // Check other imports on both\n` };
      }
      if (!cost) return best.text;
    }
  }
  return best?.text ?? "";
}
