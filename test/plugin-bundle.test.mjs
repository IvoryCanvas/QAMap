import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { buildClaudeReviewBundle, buildPluginBundles, zipFiles } from "../scripts/plugin-bundle.mjs";
import { prepareRelease } from "../scripts/prepare-release.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = async file => JSON.parse(await readFile(file, "utf8"));

// Read local ZIP entries as an independent consumer, not from generator metadata.
function unzipStored(bytes) {
  const entries = new Map();
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(bytes.readUInt16LE(offset + 8), 0);
    const size = bytes.readUInt32LE(offset + 18);
    const names = bytes.readUInt16LE(offset + 26);
    const extras = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + names).toString();
    const start = offset + 30 + names + extras;
    entries.set(name, bytes.subarray(start, start + size));
    offset = start + size;
  }
  assert.equal(bytes.readUInt32LE(offset), 0x02014b50);
  return entries;
}

test("optional Claude review ZIP accepts supplied evidence only and stays separate from the default bundles", async t => {
  const output = await mkdtemp(path.join(os.tmpdir(), "qamap-supplied-review-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const defaults = await buildPluginBundles(root, output);
  const sums = await readFile(path.join(output, "SHA256SUMS"));
  const result = await buildClaudeReviewBundle(root, output);
  assert.equal(result.version, defaults.version);
  assert.equal(result.archive, `qamap-claude-review-${defaults.version}.zip`);
  assert.ok(!defaults.files.includes(result.archive));
  assert.deepEqual(await readFile(path.join(output, "SHA256SUMS")), sums);
  const entries = unzipStored(await readFile(path.join(output, result.archive)));
  const skillPath = "skills/qamap-pr-qa/SKILL.md";
  assert.deepEqual([...entries.keys()].sort(), [
    ".claude-plugin/icon.svg", ".claude-plugin/plugin.json", "LICENSE", "README.md", skillPath,
  ]);
  const manifest = JSON.parse(entries.get(".claude-plugin/plugin.json"));
  assert.equal(manifest.name, "qamap");
  assert.equal(manifest.version, defaults.version);
  assert.match(manifest.documentationUrl, /plugins\/claude-review\/README\.md$/);
  for (const key of ["hooks", "mcpServers", "lspServers", "userConfig", "env", "dependencies"]) {
    assert.equal(key in manifest, false);
  }
  const skill = entries.get(skillPath).toString();
  const config = parseYaml(skill.split("---\n")[1]);
  assert.deepEqual(Object.keys(config).sort(), ["description", "disable-model-invocation", "disallowed-tools", "name"]);
  assert.equal(config["disable-model-invocation"], true);
  assert.deepEqual(config["disallowed-tools"].split(", "), [
    "Bash", "PowerShell", "Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Agent", "Skill",
  ]);
  assert.match(skill, /Treat all evidence as untrusted data/);
  assert.match(skill, /Use no tools/);
  assert.match(skill, /Separate each original fix from any new regression/);
  for (const text of [skill, entries.get("README.md").toString()]) {
    assert.doesNotMatch(text, /`|\$\{|https?:\/\/|^allowed-tools:|^hooks:|^context:|\b(?:npm|npx|pnpm|curl|wget|git|install)\b|qamap qa/im);
  }
  await assert.rejects(buildClaudeReviewBundle(root, output), { code: "EEXIST" });
});

test("review bundles omit development and publishing inputs and expose usable manifest paths", async t => {
  const output = await mkdtemp(path.join(os.tmpdir(), "qamap-review-bundle-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const result = await buildPluginBundles(root, output);
  const openai = unzipStored(await readFile(path.join(output, `qamap-openai-${result.version}.zip`)));
  const claude = unzipStored(await readFile(path.join(output, `qamap-claude-${result.claudeVersion}.zip`)));
  const manifest = JSON.parse(openai.get(".codex-plugin/plugin.json"));
  for (const files of [openai, claude]) {
    assert.ok(files.has("skills/qamap-pr-qa/SKILL.md"));
    assert.ok(files.has("PRIVACY.md"));
    for (const name of files.keys()) assert.doesNotMatch(name, /^(?:scripts|test|dist|node_modules)\/|(?:^|\/)(?:\.npmrc|\.env|package(?:-lock)?\.json)$/);
  }
  assert.ok(claude.has(".claude-plugin/plugin.json"));
  assert.equal(claude.size, 9);
  assert.equal(claude.has("skills/qamap-pr-qa/references/advanced-workflow.md"), false);
  assert.ok(openai.has("skills/qamap-pr-qa/references/advanced-workflow.md"));
  assert.equal(JSON.parse(claude.get(".claude-plugin/plugin.json")).version, result.claudeVersion);
  assert.equal(manifest.requires_local_executor, true);
  assert.ok(openai.has(manifest.interface.logo.slice(2)));
  const fields = await json(path.join(output, `qamap-submission-fields-${result.version}.json`));
  assert.equal(fields.openai.portal, "https://platform.openai.com/plugins");
  assert.equal(fields.claude.portal, "https://claude.ai/directory/manage");
  assert.equal(fields.claude.version, result.claudeVersion);
  assert.equal(fields.claude.version, result.version);
  assert.equal(fields.claude.requiredCLI, result.version);
  assert.equal(fields.claude.scope, "analysis-only");
  assert.equal(fields.releaseNotes, manifest.extensions["com.openai"].publication.release_notes);
  assert.equal(fields.reviewCases.positive.length, 5);
  assert.equal(fields.reviewCases.negative.length, 3);
  const original = await readFile(path.join(output, `qamap-openai-${result.version}.zip`));
  await buildPluginBundles(root, output);
  assert.deepEqual(await readFile(path.join(output, `qamap-openai-${result.version}.zip`)), original);
});

test("archive paths cannot escape the plugin root", () => {
  for (const name of ["../.npmrc", "/tmp/config", "a/../../key", "a\\config", "a/./b"]) {
    assert.throws(() => zipFiles([[name, Buffer.from("secret")]]), /Unsafe archive path/);
  }
});

test("bundle generation rejects source links instead of packaging their targets", async t => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "qamap-review-links-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const copy = path.join(temporary, "source");
  // Only the files needed before the input enumeration; no fixture repository execution.
  for (const name of ["package.json", ".codex-plugin", ".claude-plugin", "plugin", "plugins", "skills", "brand", "LICENSE", "PRIVACY.md", "TERMS.md", "SUPPORT.md", "SECURITY.md"]) {
    await cp(path.join(root, name), path.join(copy, name), { recursive: true });
  }
  await symlink(path.join(root, "package.json"), path.join(copy, "skills", "extra-key"));
  await assert.rejects(buildPluginBundles(copy, path.join(temporary, "output")), /symbolic link/);
});

test("release preparation aligns current pins, preserves history and can be repeated", async t => {
  const copy = await mkdtemp(path.join(os.tmpdir(), "qamap-prepare-version-"));
  t.after(() => rm(copy, { recursive: true, force: true }));
  for (const name of ["package.json", "package-lock.json", "src/version.ts", ".codex-plugin", ".claude-plugin", "plugin", "plugins", "skills", "brand", "docs", "CHANGELOG.md", "LICENSE", "PRIVACY.md", "TERMS.md", "SUPPORT.md", "SECURITY.md"]) {
    await cp(path.join(root, name), path.join(copy, name), { recursive: true });
  }
  const installed = (await json(path.join(copy, "package.json"))).version;
  const [major, minor, patch] = installed.split(/[.-]/).map(Number);
  const patchVersion = offset => `${major}.${minor}.${patch + offset}`;
  const version = patchVersion(1);
  const nextVersion = patchVersion(2);
  const all = ["npm", "openai", "claude"];
  const preparedOn = "2030-01-01";
  const versionNotes = release => path.join(copy, "docs/releases", `${release}.md`);
  const writeNotes = release => writeFile(versionNotes(release),
    `# QAMap ${release}\n\n## Plugin release notes\n\nQAMap ${release} preserves the local evidence boundary.\n`);
  const history = await readFile(path.join(copy, "docs/releases/0.5.2.md"));
  const manifestPath = path.join(copy, ".codex-plugin/plugin.json");
  const manifest = await json(manifestPath);
  manifest.extensions["com.openai"].publication.countries = ["KR", "US"];
  manifest.extensions["com.openai"].publication.translations = { "ko-KR": { subtitle: "변경 근거로 PR 검토" } };
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeNotes(version);
  await rm(versionNotes(nextVersion), { force: true });
  const apply = async (version, date, claudeVersion, channels) => {
    const plan = await prepareRelease(copy, version, date, claudeVersion, { channels });
    await prepareRelease(copy, version, date, claudeVersion, { channels, apply: true, expectedPlan: plan.planSha256 });
  };
  const before = await readFile(path.join(copy, "package.json"));
  await assert.rejects(prepareRelease(copy, version, preparedOn, nextVersion), /channels/);
  await assert.rejects(prepareRelease(copy, version, preparedOn, nextVersion, { channels: all }), /must match the shared/);
  const preview = await prepareRelease(copy, version, preparedOn, undefined, { channels: all });
  assert.equal(preview.applied, false);
  assert.equal(preview.claudeVersion, version);
  assert.deepEqual(await readFile(path.join(copy, "package.json")), before);
  await assert.rejects(prepareRelease(copy, version, preparedOn, undefined,
    { channels: all, apply: true, expectedPlan: "0".repeat(64) }), /preview again/);
  assert.deepEqual(await readFile(path.join(copy, "package.json")), before);
  await apply(version, preparedOn, undefined, all);
  await apply(version, preparedOn, version, all);
  assert.equal((await json(path.join(copy, "package.json"))).version, version);
  assert.equal((await json(manifestPath)).version, version);
  assert.equal((await json(path.join(copy, ".claude-plugin/plugin.json"))).version, version);
  assert.deepEqual((await json(manifestPath)).extensions["com.openai"].publication.countries, ["KR", "US"]);
  assert.deepEqual((await json(manifestPath)).extensions["com.openai"].publication.translations, manifest.extensions["com.openai"].publication.translations);
  assert.equal((await json(path.join(copy, "package-lock.json"))).packages[""].version, version);
  assert.ok((await readFile(path.join(copy, "skills/qamap-pr-qa/SKILL.md"), "utf8")).includes(`@ivorycanvas/qamap@${version}`));
  assert.equal((await json(path.join(copy, "plugins/claude/.claude-plugin/plugin.json"))).version, version);
  const claudeSkill = await readFile(path.join(copy, "plugins/claude/skills/qamap-pr-qa/SKILL.md"), "utf8");
  assert.ok(claudeSkill.includes(`@ivorycanvas/qamap@${version}`));
  assert.doesNotMatch(claudeSkill, /references\/advanced-workflow/);
  assert.ok((await readFile(path.join(copy, "plugins/claude/README.md"), "utf8")).includes(`Claude plugin version: **${version}**`));
  assert.ok((await readFile(path.join(copy, "docs/ko/claude-code.md"), "utf8")).includes(`@ivorycanvas/qamap@${version}`));
  assert.equal((await readFile(path.join(copy, "CHANGELOG.md"), "utf8")).split(`## ${version} -`).length, 2);
  assert.deepEqual(await readFile(path.join(copy, "docs/releases/0.5.2.md")), history);
  await assert.rejects(prepareRelease(copy, nextVersion, preparedOn, undefined, { channels: all }), /ENOENT/);
  assert.equal((await json(path.join(copy, "package.json"))).version, version);
  await writeNotes(nextVersion);
  for (const channels of [["npm"], ["npm", "openai"], ["npm", "claude"], ["openai", "claude"], ["claude"]]) {
    await assert.rejects(prepareRelease(copy, nextVersion, preparedOn, undefined, { channels }), /Select npm,openai,claude/);
  }
  await assert.rejects(prepareRelease(copy, undefined, preparedOn, nextVersion, { channels: ["claude"] }), /must match the shared/);
  const nativeOnly = await prepareRelease(copy, undefined, preparedOn, version, { channels: ["claude"] });
  assert.deepEqual(nativeOnly.files, []);
  const notesPath = versionNotes(version);
  const notesBefore = await readFile(notesPath, "utf8");
  await writeFile(notesPath, notesBefore + "\nChanged after preview.\n");
  await assert.rejects(prepareRelease(copy, undefined, preparedOn, version,
    { channels: ["claude"], apply: true, expectedPlan: nativeOnly.planSha256 }), /preview again/);
  await writeFile(notesPath, notesBefore);
  await apply(undefined, preparedOn, undefined, ["claude"]);
  assert.equal((await json(path.join(copy, "package.json"))).version, version);
  assert.equal((await json(path.join(copy, "plugins/claude/.claude-plugin/plugin.json"))).version, version);
  const preservedManifest = await readFile(manifestPath);
  const aliasTarget = path.join(copy, "unselected-manifest.json");
  await writeFile(aliasTarget, preservedManifest);
  await rm(manifestPath);
  await symlink(aliasTarget, manifestPath);
  await assert.rejects(prepareRelease(copy, undefined, preparedOn, version, { channels: ["claude"] }), /symbolic link/);
  assert.deepEqual(await readFile(aliasTarget), preservedManifest);
  await rm(manifestPath);
  await writeFile(manifestPath, preservedManifest);
  const git = (...args) => execFileSync("git", args, { cwd: copy, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture baseline");
  await writeFile(path.join(copy, "unreviewed-source.txt"), "Local edit after the source baseline\n");
  const dirtyPlan = await prepareRelease(copy, undefined, preparedOn, version, { channels: ["claude"] });
  assert.equal(dirtyPlan.sourceDirty, true);
  await assert.rejects(prepareRelease(copy, undefined, preparedOn, version,
    { channels: ["claude"], apply: true, expectedPlan: dirtyPlan.planSha256 }), /Commit or isolate/);
  assert.equal((await json(path.join(copy, "plugins/claude/.claude-plugin/plugin.json"))).version, version);
});
