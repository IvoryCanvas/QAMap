import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { authoringCases } from "../scripts/agent-bench/authoring-cases.mjs";
import { preflightAuthoringSandbox } from "../scripts/agent-bench/authoring-test-runner.mjs";

const exec = promisify(execFile);
const runner = fileURLToPath(new URL("../scripts/agent-bench/authoring-host.mjs", import.meta.url));
const testSource = `import assert from 'node:assert/strict';
import test from 'node:test';
import {batchSize} from '../packages/queue/batch.mjs';
test('over-capacity leaves an empty batch', () => assert.equal(batchSize(2, 3), 0));
`;

async function setup(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "qamap-authoring-host-test-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const bin = path.join(tmp, "bin");
  await fs.mkdir(bin);
  return {
    bin,
    out: path.join(tmp, "receipts"),
    launch(out, extra = [], env = {}) {
      return exec(process.execPath, [runner, "--out", out, "--model", "test-host", ...extra],
        { env: { ...process.env, ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }, timeout: 30_000 });
    },
  };
}

const read = async (dir, file) => JSON.parse(await fs.readFile(path.join(dir, file), "utf8"));

test("authoring rehearsal pins equal trees and never starts the host", async t => {
  const { out, launch } = await setup(t);
  await launch(out, ["--dry-run"]);
  const [standalone, qamap] = await Promise.all(["standalone", "qamap"].map(arm =>
    read(out, `shared-capacity.${arm}.run1/result.json`)));
  assert.equal(standalone.runKey, qamap.runKey);
  assert.equal(standalone.status, "dry-run");
  assert.equal(qamap.totalTokens, null);
  assert.equal((await read(out, "summary.json")).eligiblePairs, 0);
  await assert.rejects(launch(out), /EEXIST/);
});

test("fake native host persists report, test and usage together, and incomplete runs stay ineligible", async t => {
  if (!(await preflightAuthoringSandbox()).available) return t.skip("OS isolation unavailable");
  const { bin, out, launch } = await setup(t);
  const reply = JSON.stringify({ report: authoringCases["shared-capacity"].expected, testSource });
  await fs.writeFile(path.join(bin, "codex"), `#!${process.execPath}
const { execFileSync } = require("node:child_process");
if (process.argv.includes("--version")) {
  console.log("codex-cli test-only");
  process.exit(0);
}
const emit = event => console.log(JSON.stringify(event));
if (process.env.QAMAP_AUTHORING_FAKE_INCOMPLETE) {
  emit({type:"turn.failed"});
  process.exit(1);
}
const command = process.argv.at(-1).match(/^Run this exact command once in the checkout: (.+)$/m)?.[1];
if (command) {
  const [file, ...args] = command.split(" ");
  const output = execFileSync(file, args, {encoding:"utf8"});
  emit({type:"item.completed",item:{type:"command_execution",command:"/bin/bash -lc '" + command + "'",exit_code:0,aggregated_output:output}});
}
emit({type:"item.completed",item:{type:"agent_message",text:${JSON.stringify(reply)}}});
emit({type:"turn.completed",usage:{input_tokens:command?80:100,cached_input_tokens:20,output_tokens:10}});
`, { mode: 0o700 });
  await launch(out);
  const summary = await read(out, "summary.json");
  assert.equal(summary.eligiblePairs, 1);
  assert.equal(summary.tokenDifference, -20);
  for (const arm of ["standalone", "qamap"]) {
    const result = path.join(out, `shared-capacity.${arm}.run1`);
    assert.deepEqual(await read(result, "report.json"), authoringCases["shared-capacity"].expected);
    assert.equal(await fs.readFile(path.join(result, "authored-test.mjs"), "utf8"), testSource);
    const { testQuality, totalTokens } = await read(result, "result.json");
    assert.deepEqual(testQuality.stages.map(stage => stage.exitCode), [0, 1, 0]);
    assert.equal(totalTokens, arm === "qamap" ? 90 : 110);
  }
  const failed = `${out}-failed`;
  await assert.rejects(launch(failed, ["--fail-fast"], { QAMAP_AUTHORING_FAKE_INCOMPLETE: "1" }), { code: 1 });
  const incomplete = await read(failed, "summary.json");
  assert.equal(incomplete.eligiblePairs, 0);
  assert.equal(incomplete.tokenDifference, null);
  assert.equal(incomplete.pairs[0].reason, "missing-arm");
});
