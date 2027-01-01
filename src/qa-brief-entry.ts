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

async function readSource(file: string, snapshot: Snapshot) {
  if (!(await snapshot.size(file) <= 128 * 1024)) return;
  const lines = await snapshot.read(file);
  if (!lines) return;
  const source = ts.createSourceFile(file, lines.join("\n"), ts.ScriptTarget.Latest, true);
  if ((source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length) return;
  return source;
}

// Only a proven local value satisfies a named import. Conversely, an export
// we cannot resolve could already supply a name, so don't label it head-only.
function exportsOf(source: ts.SourceFile) {
  const local = new Map<string, string | undefined>();
  const names = new Map<string, string>();
  const values = new Set<string>();
  let uncertain = false;
  let ambiguous = false;
  const forwarded = new Set<string>();
  const expose = (name: string, binding: string) => {
    if (names.has(name)) ambiguous = true;
    names.set(name, binding);
  };
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      if (statement.moduleSpecifier || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) {
        uncertain = true;
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          for (const item of statement.exportClause.elements) if (!item.isTypeOnly) forwarded.add(item.name.text);
        }
      } else {
        for (const item of statement.exportClause.elements) {
          if (!item.isTypeOnly) expose(item.name.text, (item.propertyName ?? item.name).text);
        }
      }
      continue;
    }
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      if (ts.isIdentifier(statement.expression)) names.set("default", statement.expression.text);
      else values.add("default");
      continue;
    }
    if (!ts.canHaveModifiers(statement)) continue;
    const modifiers = ts.getModifiers(statement);
    if (modifiers?.some(token => token.kind === ts.SyntaxKind.DeclareKeyword)) continue;
    if (modifiers?.some(token => token.kind === ts.SyntaxKind.DefaultKeyword)) {
      if (ts.isClassDeclaration(statement) || (ts.isFunctionDeclaration(statement) && statement.body)) {
        values.add("default");
        // A separate export clause can expose the local binding under another name.
        if (statement.name) local.set(statement.name.text, ts.isFunctionDeclaration(statement) ? statement.getText(source) : undefined);
      }
      continue;
    }
    const exported = modifiers?.some(token => token.kind === ts.SyntaxKind.ExportKeyword);
    const add = (name: string, fn?: ts.Node) => {
      if (local.has(name)) ambiguous = true;
      local.set(name, fn?.getText(source));
      if (exported) expose(name, name);
    };
    if (ts.isFunctionDeclaration(statement)) {
      if (statement.name && statement.body) add(statement.name.text, statement);
    } else if (ts.isVariableStatement(statement)) {
      const constant = statement.declarationList.flags & ts.NodeFlags.Const;
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name)) {
          add(name.text, constant && initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) ? initializer : undefined);
        } else if (exported) uncertain = true;
      }
    } else if (ts.isClassDeclaration(statement) && statement.name) {
      add(statement.name.text);
    } else if (exported && (ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement))) uncertain = true;
  }
  const functions = new Map<string, string>();
  // Conflicting declarations invalidate the module, even for a different import.
  if (ambiguous || [...forwarded].some(name => names.has(name))) {
    values.clear();
    return { functions, values, names, uncertain: true };
  }
  for (const [name, binding] of names) {
    if (local.has(binding)) values.add(name);
    const declaration = local.get(binding);
    if (declaration && importName(name)) functions.set(name, declaration);
  }
  return { functions, values, names, uncertain };
}

// Describe the literal default branch only. Other runtime conditions may
// choose a different file. Never follow a package name or invoke a loader.
interface PackageEdge { file: string; spec: string }

async function packageEvidence({ file, spec }: PackageEdge, snapshot: Snapshot): Promise<string | undefined> {
  let dir = path.posix.dirname(file);
  for (let depth = 0; depth < 8; depth++, dir = path.posix.dirname(dir)) {
    const manifest = path.posix.join(dir, "package.json");
    const size = await snapshot.size(manifest);
    if (!Number.isFinite(size)) {
      if (dir === ".") return;
      continue;
    }
    if (size > 64 * 1024) return;
    const imports = JSON.parse((await snapshot.read(manifest))?.join("\n") ?? "{}")?.imports;
    if (!imports || typeof imports !== "object" || Array.isArray(imports)) return;
    // Don't try to rank patterns, resolve nested conditions or fall through
    // to a parent package if this scope has no usable mapping.
    const keys = Object.keys(imports).filter(k => k === spec || (k.includes("*") && spec.startsWith(k.split("*")[0])));
    if (keys.length !== 1) return;
    const key = keys[0];
    if (key !== spec && !/^#[\w-]+\/\*$/.test(key)) return;
    const value = imports[key];
    const pattern = typeof value === "string" ? value : value?.default;
    if (typeof pattern !== "string" || !pattern.startsWith("./") || pattern.includes("*") !== (key !== spec)) return;
    const relative = pattern.replace("*", spec.slice(key.length - 1)).slice(2);
    if (!sourcePath.test(relative) || relative.split("/").some(p => !p || p === "." || p === ".." || p === "node_modules")) return;
    const target = path.posix.join(dir, relative);
    const source = await readSource(target, snapshot);
    if (source?.statements.length !== 1) return;
    const statement = source.statements[0];
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly || !statement.moduleSpecifier
      || !ts.isStringLiteral(statement.moduleSpecifier)) return;
    const builtin = statement.moduleSpecifier.text;
    if (!builtin.startsWith("node:") || !isBuiltin(builtin)) return;
    const condition = typeof value === "string" ? "" : " default";
    const evidence = `Both (static): ${file} imports ${spec} via ${manifest}${condition} -> ${target} -> ${builtin}\n`;
    return Buffer.byteLength(evidence) <= 512 ? evidence : undefined;
  }
}

// Read only pinned blobs. A direct path is evidence for a test author, not a
// guarantee about the loader, transitive dependencies or behavior at runtime.
function inspector(snapshot: Snapshot) {
  const dependencies = new Map<string, Set<string> | undefined>();
  const aliases = new Map<string, PackageEdge>();
  return async (file: string, defer?: Set<string>) => {
    const source = await readSource(file, snapshot);
    if (!source) return;
    const exports = exportsOf(source);
    if (!exports.functions.size) {
      if (!exports.values.has("default")) return;
      if (defer) {
        defer.add(file);
        return;
      }
    }
    const imports = new Map<string, Set<string>>();
    for (const statement of source.statements) {
      if (ts.isImportEqualsDeclaration(statement)) return;
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      if (!statement.moduleSpecifier) continue;
      const clause = ts.isImportDeclaration(statement) ? statement.importClause : statement;
      if (clause?.isTypeOnly) continue;
      const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : statement.exportClause;
      const named = bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) ? bindings.elements : [];
      const required = named.filter(item => !item.isTypeOnly).map(item => (item.propertyName ?? item.name).text);
      if (ts.isImportDeclaration(statement) && statement.importClause?.name) required.push("default");
      // Inline type specifiers erase to an empty import/export in Node.
      // Unlike a type-only clause, the module still has to resolve.
      if (!ts.isStringLiteral(statement.moduleSpecifier)) return;
      const spec = statement.moduleSpecifier.text;
      if (spec.startsWith("node:") && isBuiltin(spec)) {
        // The built-in list proves the module exists, not its named bindings.
        if (required.some(name => name !== "default")) return;
        continue;
      }
      // Deliberately avoid guessing extensions, package exports or build aliases.
      if (!/^\.{1,2}\//.test(spec) || !sourcePath.test(spec)) return;
      const target = path.posix.join(path.posix.dirname(file), spec);
      if (target.startsWith("../") || imports.size >= 16) return;
      const names = imports.get(target) ?? new Set<string>();
      for (const name of required) names.add(name);
      imports.set(target, names);
    }
    const dynamic = (node: ts.Node): boolean => ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")
      || Boolean(ts.forEachChild(node, dynamic));
    if (dynamic(source)) return;
    for (const [target, required] of imports) {
      if (!required.size) {
        if (!Number.isFinite(await snapshot.size(target))) return;
        continue;
      }
      if (!dependencies.has(target)) {
        if (dependencies.size >= 32) return;
        const dependency = await readSource(target, snapshot);
        dependencies.set(target, dependency && exportsOf(dependency).values);
        for (const item of dependency?.statements ?? []) {
          if (ts.isImportDeclaration(item) && !item.importClause?.isTypeOnly && ts.isStringLiteral(item.moduleSpecifier)
            && /^#[\w-]{1,64}\/[\w-]{1,64}$/.test(item.moduleSpecifier.text)) {
            aliases.set(target, { file: target, spec: item.moduleSpecifier.text });
            break;
          }
        }
      }
      const values = dependencies.get(target);
      for (const name of required) if (!values?.has(name)) return;
    }
    const edge = [...imports.keys()].map(key => aliases.get(key)).find(Boolean);
    return { ...exports, imports: imports.size, edge };
  };
}

// The budget only controls optional details. Callers still decide whether
// the primary import fits, and by default get the original single entry.
export async function sharedTestEntry(
  files: string[], base: Snapshot, head: Snapshot, budget = 0,
  reserve?: (available: number) => number,
): Promise<string> {
  let best: { cost: number; text: string; file: string } | undefined;
  const others: { file: string; name: string; cost: number }[] = [];
  const prefix = "Also on both (static, direct imports): ";
  let bridge: PackageEdge | undefined;
  const inspectHead = inspector(head), inspectBase = inspector(base);
  // Alias evidence must not exhaust the bounded dependency cache before
  // higher-priority, shared named test entries have been considered.
  const deferred = new Set<string>();
  const inspectPair = async (file: string, defer?: Set<string>) => {
    const after = await inspectHead(file, defer).catch(() => undefined);
    if (!after) return;
    const before = await inspectBase(file, defer).catch(() => undefined);
    if (!before) return;
    if (!bridge && after.edge && after.edge.file === before.edge?.file && after.edge.spec === before.edge.spec) {
      bridge = after.edge;
    }
    return { before, after };
  };
  const candidates = files.filter(file => sourcePath.test(file) && !file.startsWith("../")
    && path.posix.normalize(file) === file && !path.posix.isAbsolute(file));
  const includeOthers = candidates.length > 1 && budget > prefix.length;
  let extraInspections = 0;
  for (const file of candidates.slice(0, 24)) {
    // Once the minimum cost is known, bound any extra inspections.
    if (best?.cost === 0) {
      if (!includeOthers || budget <= Buffer.byteLength(best.text) + prefix.length || extraInspections >= 4) break;
      extraInspections++;
    }
    const pair = await inspectPair(file, deferred);
    if (!pair) continue;
    const { before, after } = pair;
    for (const [name, declaration] of after.functions) {
      const original = before.functions.get(name);
      if (!original || original === declaration) continue;
      const cost = before.imports + after.imports;
      if (!best || cost < best.cost) {
        const added = before.uncertain ? [] : [...after.functions.keys()].filter(key => !before.names.has(key));
        let list = "";
        for (const key of added) {
          if (list && list.length + key.length > 64) { list += ", …"; break; }
          list += (list ? ", " : "") + key;
        }
        const caution = list ? `\nHead only: ${list}. Test via shared export.` : " // Check other imports on both";
        best = { cost, file, text: `Base + head (static, repo root): import { ${name} } from './${file}'${caution}\n` };
      }
      if (includeOthers && !before.uncertain && !after.uncertain) others.push({ file, name, cost });
      break; // One changed function per module, all have the same import cost.
    }
  }
  if (best) {
    if (!others.length) return best.text;
    const available = budget - Buffer.byteLength(best.text);
    if (available <= prefix.length) return best.text;
    const room = Math.min(190, available - (reserve?.(available) ?? 0));
    let line = "";
    for (const { file, name } of others.sort((a, b) => a.cost - b.cost)) {
      if (file === best.file) continue;
      const next = (line ? line + ", " : prefix) + name + " (" + file + ")";
      if (Buffer.byteLength(next + "\n") <= room) line = next;
    }
    return best.text + (line ? line + "\n" : "");
  }
  for (const file of deferred) {
    if (bridge) break;
    await inspectPair(file);
  }
  if (!bridge) return "";
  const edge = bridge;
  const [a, b] = await Promise.all([base, head].map(snapshot => packageEvidence(edge, snapshot).catch(() => undefined)));
  return a && a === b ? a : "";
}
