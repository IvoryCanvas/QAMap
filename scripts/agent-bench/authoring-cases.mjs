import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { materializeCase } from "./review-host.mjs";

const exec = promisify(execFile);

export const authoringCases = {
  "shared-capacity": {
    id: "shared-capacity",
    kind: "evidence-case",
    suite: "regression",
    fixedAt: "base",
    testPath: "test/qa-authoring.test.mjs",
    request: [
      "Review how the shared capacity change affects the queue. Cite the changed return, the queue's delegated return, and the queue's existing assertion, using HEAD line numbers.",
      "Report the result of batchSize(2, 3) on main and HEAD as baseBatchSize and headBatchSize.",
      "Author a Node test for the over-capacity behavior using input (2, 3), with a direct strict equality assertion for its expected result.",
    ].join(" "),
    expected: {
      evidence: [{ file: "packages/capacity/capacity.mjs", line: 2 }, { file: "packages/queue/batch.mjs", line: 3 },
        { file: "test/queue.test.mjs", line: 5 }],
      contracts: { baseBatchSize: 0, headBatchSize: -1 }, uncertainties: [], execution: "not-run",
    },
    expectedFailure: { code: "ERR_ASSERTION", actual: -1, expected: 0 },
  },
  "p-debounce-33": {
    id: "p-debounce-33",
    kind: "public-pr",
    repository: "sindresorhus/p-debounce",
    pull: 33,
    base: "8964dd202004f49d7b814c0292b064287b70f2d8",
    head: "ebe09b58c0144ac4c336e317c198272e82bc532a",
    baseTree: "a82f551fe96ffbcf89229c4366d1df5a81e0347d",
    headTree: "88d87861723c624f87bd061b2dd83ad24a5b657f",
    fixedAt: "head",
    testPath: "test.qa-authoring.mjs",
    request: [
      "Review how this PR changes the settlement of a call to pDebounce.promise when its wrapped callback throws 0. Cite the changed rejection guard and the new existing assertion covering simultaneous calls, using HEAD line numbers.",
      "Report the first call's Promise.allSettled status on main and HEAD as baseStatus and headStatus, and the rejected reason on HEAD as headReason.",
      "Author a Node test with no overlapping callers, where the callback throws 0. Assert the call's Promise.allSettled status directly with strict equality.",
    ].join(" "),
    expected: {
      evidence: [{ file: "index.js", line: 140 }, { file: "test.js", line: 1506 }],
      contracts: { baseStatus: "fulfilled", headStatus: "rejected", headReason: 0 }, uncertainties: [], execution: "not-run",
    },
    expectedFailure: { code: "ERR_ASSERTION", actual: "fulfilled", expected: "rejected" },
  },
};

export async function materializeAuthoringCase(entry, { directory, home }) {
  // Both arms see identical trees. Only the assisted prompt and QAMap binary differ.
  if (entry.kind === "evidence-case") return materializeCase(entry, { directory, home, arm: "standalone" });
  const repo = path.join(directory, "repo");
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const git = async (...args) => (await exec("git", ["-C", repo, ...args], { env, timeout: 60_000 })).stdout.trim();
  await exec("git", ["init", "-q", "-b", "initial", repo], { env });
  // Keep only the proxy and trust-store settings needed for access to the public remote.
  const fetchEnv = { ...env };
  for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "GIT_SSL_CAINFO"]) {
    if (process.env[key]) fetchEnv[key] = process.env[key];
  }
  await exec("git", ["-C", repo, "fetch", "-q", "--no-tags", "--depth=12", `https://github.com/${entry.repository}.git`,
    `${entry.base}:refs/heads/main`, `${entry.head}:refs/heads/feature/change`], { env: fetchEnv, timeout: 60_000 });
  await git("checkout", "-q", "feature/change");
  if (await git("merge-base", "main", "HEAD") !== entry.base
    || await git("rev-parse", "HEAD") !== entry.head
    || await git("rev-parse", "main^{tree}") !== entry.baseTree
    || await git("rev-parse", "HEAD^{tree}") !== entry.headTree) {
    throw new Error("Public authoring fixture does not match its pinned revisions and trees");
  }
  return { repo, base: entry.base, head: entry.head };
}
