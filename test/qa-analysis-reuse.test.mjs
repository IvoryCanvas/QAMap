import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { collectProjectFiles, withProjectScanMemo } from "../dist/fs.js";
import { collectSourceStructure } from "../dist/source-structure.js";
import { collectAddedDiffEvidence, collectTestPlanComparison, generateTestPlan } from "../dist/test-plan.js";

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qamap-analysis-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("project reads overlap within the sorted prefix without opening files beyond the cap", async t => {
  const root = await project(t);
  const names = Array.from({ length: 36 }, (_, i) => `item-${String(i).padStart(2, "0")}.ts`);
  await Promise.all(names.map(name => fs.writeFile(path.join(root, name), name)));
  const stat = fs.stat;
  let active = 0, peak = 0;
  const calls = t.mock.method(fs, "stat", async file => {
    peak = Math.max(peak, ++active);
    try { return await stat(file); } finally { active--; }
  });
  const files = await collectProjectFiles(root, 33);
  assert.ok(peak > 1 && peak < files.length);
  assert.deepEqual(calls.mock.calls.map(call => path.basename(call.arguments[0])), names.slice(0, 33));
  assert.deepEqual(files.map(file => [file.path, file.text]), names.slice(0, 33).map(name => [name, name]));
});

test("one run shares matching comparisons and hunks while separating working trees and packages", async t => {
  const root = await project(t);
  const git = (...args) => execFileSync("git", args, { cwd: root });
  const pkg = path.join(root, "pkg");
  await fs.mkdir(pkg);
  await fs.writeFile(path.join(pkg, "value.ts"), "export const value = 1;\n");
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "initial");
  await fs.writeFile(path.join(pkg, "value.ts"), "export const value = 2;\n");
  const options = { base: "HEAD", head: "HEAD", includeWorkingTree: true };
  await withProjectScanMemo(async () => {
    const comparison = await collectTestPlanComparison(root, options);
    const plan = await generateTestPlan(root, options);
    assert.equal(plan.changedFiles, comparison.changedFiles);
    const evidence = await collectAddedDiffEvidence(root, options);
    assert.equal(await collectAddedDiffEvidence(root, options), evidence);
    assert.deepEqual(Object.keys(evidence), ["pkg/value.ts"]);
    assert.deepEqual(await collectAddedDiffEvidence(root, { ...options, includeWorkingTree: false }), {});
    assert.deepEqual(Object.keys(await collectAddedDiffEvidence(pkg, { ...options, workspaceRoot: root })), ["value.ts"]);
  });
  await fs.writeFile(path.join(pkg, "value.ts"), "export const value = 3;\n");
  const updated = await withProjectScanMemo(() => collectAddedDiffEvidence(root, options));
  assert.equal(updated["pkg/value.ts"][0].lines[0].text, "export const value = 3;");
});

test("deferred reference resolution sees later local bindings and preserves registration order", () => {
  const result = collectSourceStructure("routes.ts", [
    "import { handle } from './handler';",
    "router.get('/initial', handle);",
    "function local() { router.get('/local', handle); function handle() {} }",
    "router.post('/next', handle);",
  ].join("\n"));
  assert.deepEqual(result.routes.map(route => route.handler), ["handle", undefined, "handle"]);
  assert.deepEqual(result.references.filter(ref => ref.name === "handle").map(ref => [ref.line, ref.registration]),
    [[2, true], [4, true]]);
});

test("binding a fresh parse matches a caller's read-only tree for nested scopes and dynamic imports", () => {
  const file = "routes.ts";
  const text = [
    "import { handle } from './handler';",
    "export const load = (target: string) => import(target);",
    "function render() { if (ready) { var handle = local; } return handle(); }",
    "router.post('/next', handle);",
    "load('./route.js');",
  ].join("\n");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const expected = collectSourceStructure(file, source);
  assert.deepEqual(expected.declarations.find(item => item.name === "load").runtimeLoads, [{ line: 2, parameter: 0 }]);
  assert.deepEqual(expected.references.filter(item => item.name === "handle").map(item => item.line), [4]);
  // A pre-parsed tree may already belong to another analysis.
  for (const statement of source.statements) Object.freeze(statement);
  assert.deepEqual(collectSourceStructure(file, source), expected);
  assert.deepEqual(collectSourceStructure(file, text), expected);
});
