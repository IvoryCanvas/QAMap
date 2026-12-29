import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildQaBrief } from "../dist/qa-brief.js";
import { generateQaDraft } from "../dist/qa.js";
import { materializeFixtureRepo } from "../scripts/lib/fixture-repo.mjs";

test("each brief closes its Git readers on success and assembly failure", async t => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qamap-readers-"));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  for (const [dir, value] of [["base", 1], ["head", 2]]) {
    await fs.mkdir(path.join(fixtureRoot, dir));
    await fs.writeFile(path.join(fixtureRoot, dir, "price.js"), "export function price() { return " + value + "; }\n");
  }
  const { repositoryRoot, cleanup } = await materializeFixtureRepo({ fixtureRoot, commits: [{ dir: "head", message: "adjust price" }] });
  t.after(cleanup);
  const draft = await generateQaDraft(repositoryRoot, { base: "main", head: "HEAD" });
  const live = new Set();
  const started = [];
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    const result = spawn.call(this, options);
    if (this.spawnargs.includes("cat-file")) {
      started.push(this.spawnargs.at(-1));
      live.add(this);
      this.once("close", () => live.delete(this));
    }
    return result;
  });
  t.after(() => { for (const child of live) child.stdin.end(); });

  for (let i = 0; i < 2; i++) {
    started.length = 0;
    assert.match(await buildQaBrief(draft), /Base \+ head .*import \{ price \}/);
    assert.equal(live.size, 0);
    assert.deepEqual(started.sort(), ["--batch", "--batch-check"]);
  }
  started.length = 0;
  const broken = { ...draft, get changedTestContracts() { throw new Error("assembly interrupted"); } };
  await assert.rejects(buildQaBrief(broken), /assembly interrupted/);
  assert.ok(started.includes("--batch"));
  assert.equal(live.size, 0);
});
