# Repository QA Measurements

The existing `agent-bench.config.json` and `generic`/`qamap` arms retain their
workflow. `agent-repository-bench.config.json` opts into six repository tasks and
provider adapters with `generic`, `qamap-cold`, and `qamap-warm`. All QAMap arms
have identical tool schemas. Every arm receives the identical system/task
prompts, turn/output limits, and model. No extra agent engine is involved.

With an already compiled checkout, exercise the harness offline:

```sh
node scripts/agent-bench.mjs --config agent-repository-bench.config.json --dry-run --runs 1 --assert --format json
```

A real measurement uses the same command without `--dry-run`, only after the
operator explicitly configures `QAMAP_BENCH_PROVIDER`, `QAMAP_BENCH_MODEL`, and
`QAMAP_BENCH_API_KEY`. It can incur provider charges. Without configuration it
returns `skipped`. Neither the config nor tests include credentials; focused
tests and dry runs never call a provider. This workflow does not install fixture
dependencies or execute generated Playwright tests automatically.

## Measurement Run

Start with one task after approving the model and expenditure:

```sh
node scripts/agent-bench.mjs --config agent-repository-bench.config.json --task trace-shared-package --runs 1 --max-requests 36 --assert --format json --save
```

Remove `--task` and use at least three runs for the full comparison after the
pilot. `--max-requests` is shared across every task, arm and repeat in one
invocation, including failed requests. The default is 100; raising it requires
the operator to reconsider the approved budget. It is a request ceiling,
**not a currency cap**. The 60-second request timeout includes reading the
response body. A timed-out request may still incur provider charges.

If a later request fails, prior confirmed usage survives in `partialUsage`;
complete-run usage is null and that run cannot support a savings comparison.
Saved JSON preserves these receipts. The report pins an implementation digest,
prompts, fixtures, limits and model so a version label alone cannot conceal a
different local build. Save notifications use stderr to keep JSON stdout valid.

## Review Host Comparison

`review-host.mjs` runs the same pull-request review through a real coding-agent
host twice: once on its own and once with QAMap initialized in the fixture. It
records the host's per-model usage receipt (input, cache creation, cache read,
output), requests, tool calls and the final answer for every run.
`review-judge.mjs` grades the redacted answers against frozen oracles in a
separate tool-less session and aggregates medians, maxima and quality per case.
See [Benchmarking](../../docs/benchmarking.md#compare-a-review-host-with-and-without-qamap)
for the protocol and commands. Real runs incur provider charges; `--dry-run`
only materializes fixtures.

The native Codex adapter is explicit: add `--host codex --model <fixed-model>`.
It uses a fresh ephemeral read-only exec session, disables web search and user
configuration, and leaves authentication to the CLI. It never copies auth files
or changes account configuration. Check writable CLI state and executable access
before the pilot; an existing login alone does not establish readiness.
The Codex QAMap arm requires a successful local `qamap qa brief --no-report`
in its transcript. This uses a build that supports the flag and avoids the
report write that a read-only review sandbox would reject. The local index
caches are disabled for both Codex arms.
Use `--concurrency 1 --timeout-ms 120000 --fail-fast` for a bounded first pilot.
The timeout is not a monetary or token cap. Native JSON records CLI-reported
turn usage; cached input is a subset. Request counts, cache-write counts,
provider model identity and billing stay unknown when the receipt omits them.
Do not mix hosts in one summary or present their tool sets as equivalent.
`--disable-skills` is rejected for Codex because equivalent restrictions have
not been established. The automatic judge still uses its separately configured
Claude host; manual frozen verdicts can be summarized with `--oracles <path>`.

The [2026-11-13 pilot](../../test/benchmarks/review-host/independent-2026-11-13/RESULTS.md)
contains frozen public regression snapshots and an ineligible setup attempt,
not a new savings result. Native schema reference:
https://learn.chatgpt.com/docs/non-interactive-mode

`external-review.mjs` runs the same comparison on public pull requests chosen
by a fixed rule. It covers regressions that the project fixed later, and a
seeded random sample. The rules were registered before selection in
[the external protocol](../../test/benchmarks/review-host/external/PROTOCOL.md).

## Native QA and Test Authoring Pilot

This separate Codex comparison asks the host for a structured QA report and
one complete test file in its final response. Both arms get identical source
trees and deliverable instructions. The QAMap arm also runs one exact local
brief command. Codex runs read-only and the isolated grader executes the
returned test bytes after the host exits. The host receipt covers QA and
authoring. Execution by the independent grader is outside that receipt.

```sh
pnpm build
node scripts/agent-bench/authoring-host.mjs --case shared-capacity \
  --model "your-model-id" --out /tmp/qamap-authoring-rehearsal --dry-run
node scripts/agent-bench/authoring-host.mjs --case p-debounce-33 \
  --model "your-model-id" --reasoning-effort medium --runs 1 --fail-fast \
  --out /tmp/qamap-authoring-live
```

Choose a fresh output path outside the repository for each invocation. The
rehearsal materializes both checkouts and records their pins. It does not start
the host or execute an authored test. The `shared-capacity` case is synthetic.
The `p-debounce-33` case fetches the two pinned public PR revisions and checks
their complete tree IDs. Run the live command with a working Codex login and
a validated model choice. Provider charges can apply.

Live grading requires Linux, Bubblewrap with unprivileged namespaces, and
Node.js 22.18 or newer. The grader starts without network access or credentials
and runs the artifact against pinned, read-only Git trees. It requires a pass
on the fixed tree, the intended failure on the regression, and another pass
on the fixed tree. Setup failures, skipped tests and unrelated errors fail the
grade. If the sandbox is unavailable, the runner stops before the host call.

Each arm directory preserves the native transcript, final answer, parsed
report, authored test and result, when available. An exact report oracle checks
the requested evidence lines and behavioral values. `summary.json` compares
tokens only for pairs with complete host receipts and passing report and test
grades on both sides. Input cache tokens are counted once. A negative
`tokenDifference` means the assisted arm used fewer tokens. Keep incomplete
pairs in the report and retain their transcripts for diagnosis.
The command checks in those transcripts recognize common runners and QAMap
invocations. Inspect the transcript when shell activity is ambiguous.

## Local CLI Experiment Guard

`codex-session-guard.mjs` is a runner helper for separately controlled local CLI
experiments, not another provider option in `agent-bench.mjs` and not part of
QAMap's runtime. Importing it does not start a model or read account settings.
Rollout parsing is checked against recorded CLI output, not a stable telemetry
API. Pin the CLI version and reject changed formats instead of estimating usage.

- Before launching a resumed process, load its full session history into
  `createCodexSessionGuard` and reject a non-null `stopReason`.
- Attach `watchCodexSession` to the runner's rollout reader and process-group
  cancellation callback. Call and await `finish()` after process exit to capture
  usage that arrived between polls. Reads are serialized, not concurrent.
- Sum validated request increments across turns, including the consent stage.
  Resumed CLI cumulative counters may reset. Cached input stays a subset;
  reasoning output is not added a second time.
- Reconcile the new stage against its CLI completion receipt. Missing, corrupt,
  truncated or changed history, failed processes and stopped runs cannot produce
  complete-run usage. Preserve `observedUsage` for diagnostics instead.
- Token and request thresholds are **observed-usage soft stops**, not hard API
  or spending caps. Already in-flight requests can exceed them; preserve
  `budget.overrunTokens`. Deny subsequent stages once either threshold is met.

The helper does not judge review quality, detect every tool failure, select a
model, approve spending, or grant execution permissions. The experiment runner
must still pin inputs, preflight tool access, enforce isolation, inspect failures
and preserve receipts. Test prerequisites through the host's actual shell and
sandbox path, including login-shell initialization and executable resolution.
A successful absolute-path subprocess probe does not prove that the model's
shell command can find the same Git, search utility, or QAMap executable.
If a prerequisite fails and the model works around it, retain the usage and
answer as diagnostic evidence, but exclude the run from a savings comparison.
Do not subtract an estimated failure cost or automatically retry the model.

Unit tests and a synthetic local child-process test run
without a model, credentials or network access:

```sh
node --test test/codex-session-guard.test.mjs
```

## Cache Treatment

- Every task/arm/run owns a temporary fixture repository plus isolated home,
  configuration, and temp/cache directories outside that repository. Only
  process-launch environment variables are inherited by tools and checks.
- Cold starts with an empty repository-index cache. Its first agent analysis
  builds the head index; repeated analysis inside that run can then reuse it.
- Warm builds the base index after baseline inputs/manifest initialization but
  **before applying the head overlay, in the same canonical fixture root**.
  Only that base snapshot is warmed; no head analysis runs before the agent.
  The CLI later uses the same temp directory and root-keyed cache namespace.
- `repositoryCache.setup` reports baseline build time, fingerprint, and the
  index's read/rebuild/reuse counters separately. `io.repositoryIndexes` records
  head observations from actual JSON output or diagnostic inspection of an
  agent-format recovery report. No structured observation means unavailable,
  not claimed reuse. Syntax reuse does not imply zero file reads.
- Runs do not carry manifests, recovery reports, or caches across paths.
  Optional arms require `carryOverPaths: []`, including for generic controls.
  Each warm replicate pays its own reported baseline setup cost. Compare agent
  latency and setup separately; warm setup is not free end-to-end performance.

## Measurement And Eligibility

`io` records executor-observed UTF-8 tool inputs/outputs, captured command
stdout/stderr, and direct `read_file`/`grep` bytes. Index-reported read counters are
diagnostics, not executor-observed repository I/O. Child-process filesystem I/O,
including shell internals, is not comprehensively instrumented and is not
estimated. Error-message wrappers added by the loop and provider wire framing
are outside these byte counters. None of these bytes become proxy tokens.

`compactOutputBytes` measures returned agent-format tool output, including the
exit wrapper and truncation annotation. `fullReportGeneratedBytes` counts
generated recovery artifacts; `diagnosticReadBytes` counts harness inspection,
not agent consumption. Recovery pointers become virtual repository-relative
paths handled by the existing `read_file` executor. `fullRecoveryReadBytes`
counts actual recovery-file reads, and `fullRecoveryOutputBytes` counts delivered
recovery responses (also explicit full JSON requests). The existing output cap
still applies: these may be prefixes, **not successful full recovery**. Reads
are individually marked complete or incomplete under `io.recoveryReads`. Reads
through arbitrary shell commands remain unclassified in captured stdout. Files
are not copied into the fixture or fed to the agent automatically.

`repositoryComparisons` gates differences on equal run indices, task/criteria
and prompt fingerprints, model/provider, limits, fixture tree snapshots, and
first-authoring state. Cold/warm tool fingerprints must also match. Failed local
checks, exhausted/truncated agent loops, harness/provider errors, unpaired runs,
and missing usage are ineligible.
Token fields come only from provider-reported input/output/cache usage. Cache
counts retain provider-native meaning and are not combined with input counts.

### Exploration And Total Time

`io.exploration` records tool attempts by name, including failures. Successful
`read_file` calls also record distinct normalized targets and repeated observed
bytes at the same target. Different contents or targets are not duplicates.
Repeated capped prefixes count only those bytes, not the unread remainder.
Recovery-file reads participate; `grep` and arbitrary shell reads are not
deduplicated. No file paths, contents or content hashes enter these counters.

`afterCompact` starts after the first intact, successful compact response and
excludes that response. It records later tool attempts, delivered output bytes
and tool errors, including subsequent QAMap queries. Without such a response it
is `null`, not zero. These observations cannot establish that compaction caused
extra work or that rereading was wasteful.

`timing.totalMs` covers each run from fixture setup through cleanup. Phase
durations separate fixture setup, the agent loop, judging and cleanup; other
harness overhead remains in the total. Warm index prebuild is already included
in fixture setup, so never add it again. Unexecuted phases and all offline
timings are `null`. Failed runs retain diagnostic receipts but are ineligible.
Suite loading, compilation and report rendering are outside this per-run timer.

For eligible paired runs, `repositoryComparisons[].diagnostics` reports median
differences in tool calls, delivered bytes, repeated direct-read bytes and total
time. Values are baseline minus candidate; negative values expose increases.
Missing metrics stay `null`. Read these beside evidence quality and actual
provider usage, not as independent savings claims or token estimates.

The six tasks cover editor behavior, transitive package impact, a changed test,
mixed documentation and product edits, unresolved dynamic wiring, and an editor
follow-up. The [task oracle](../../test/agent-tasks/README.md) scores located
evidence precision/recall, contract completeness and uncertainty. Fixture bytes
are checked independently of Git metadata. The offline script deliberately
does not write the expected answer and therefore never passes model quality;
its second unchanged QAMap query verifies warm reuse after the head update.

Dry-run success means **harness-only**. Scripted usage is null and comparisons
are `not-measured`; passing offline tests prove neither model quality nor token
savings. Local criteria inspect deliverables and selected commands;
they do not establish browser reproduction quality. All fixture inputs are
public and synthetic. Temporary state is removed on completion or
an error after baseline materialization.

### Compare individual authored tests across revisions

Use an independent, isolated Node test runner to record the same source on
head, base, then head again. Keep the original single-fix benchmark and its
acceptance criteria unchanged. For a PR that can both fix and break behavior,
freeze the required behaviors and directions before authoring. An evaluator
must inspect the code and the actual failed assertions, then bind each
requirement to a named test and line in the exact artifact. Keep the review
outside the authoring workspace.

On Node versions with test context errors, the test child preserves native
assertion details before process serialization. Small plain values can be
recorded. Complex, cyclic or oversized operands may be omitted. The evaluator
still checks the source and failure, including when an operand is missing.
A printed error or a failure with ambiguous identity cannot establish a fix.
If an older runtime loses the cause, the run remains ineligible. Reassessing
a missing cause requires executing the unchanged test on all three snapshots
again and keeping the original receipt for comparison.

```sh
node scripts/agent-bench/authoring-comparison.mjs qa.test.mjs receipt.json review.json
```

The command reads files only. A receipt has the test source's SHA-256 in
`sha256` and three ordered `stages` with runner diagnostics, counts and
top-level Node test events. Without a review, the command shows diagnostic
outcomes and exits unsuccessfully. An example evaluator review follows.

```json
{
  "sha256": "<sha256 of the exact test source>",
  "requirements": { "boundary": "fix", "existingCall": "regression" },
  "tests": [
    { "name": "accepts zero", "line": 4, "requirement": "boundary" },
    { "name": "preserves positive input", "line": 9, "requirement": "existingCall" }
  ]
}
```

A fix fails only on base. A regression fails on both head runs and passes
on base. A stable control must pass all three times. All required behaviors
and all failures need review. Extra passing controls are allowed. For a
verified thrown error, the review entry can specify `exception` with the
exact `name` and `message`. Verify the cause from the code before allowing it.
A broken import, duplicate identity, skipped test, changed set of tests, or
unstable head invalidates the comparison. Never use agent-supplied receipts
or reviews. The source hash binds files together and does not authenticate
the runner or establish correctness. Keep retrospective scores separate
from the original results.

For a live comparison, call `gradeAuthoredComparison` from
`authoring-test-runner.mjs` with `repo`, `base`, `head`, `testPath`, `source`
and an optional evaluator `review`. It uses the same isolation as the
single-fix grader and returns a `receipt` once execution starts. The offline
command can apply a review to that receipt after inspection.

### Check which assertion failed

For each run directory containing `qa.test.mjs`, `grade.json` and `report.json`,
inspect the stored failures before crediting any report claim.

```sh
node scripts/agent-bench/authoring-assertions.mjs RUN_DIR
node scripts/agent-bench/authoring-assertions.mjs RUN_DIR --replay replay.json
node scripts/agent-bench/authoring-assertions.mjs RUN_DIR --replay replay.json --review decisions.json
```

The command parses source without executing it. A test's `line` identifies its
registration. The output lists candidate calls within that named test and
groups identical failures in both head runs. Missing JSON operands can occur
for complex values. The runner includes a diagnostic for explicit `undefined`
and small maps with scalar entries. Values that JSON would distort are
omitted. The runner records a direct assertion location when a native stack
points into the authored file. Treat it as supporting evidence only. It does
not change a test's outcome or authenticate the source of an error.

A separate evaluator-owned replay may add one-based `assertionLine`,
`assertionColumn`, `operator` and bounded `actualInspect` and `expectedInspect`
strings to event errors. It must preserve the source hash, stage sequence,
test identities, outcomes and original error fields. The recorded position
and operator must identify a direct Node assertion in the test. For template
names, the recorded site must match the registration line, the runtime name
must be stable across stages, and the literal fragments must match in order.
The reviewer never evaluates interpolations. Helpers and other dynamic
registrations may remain unresolved. Keep the original files intact.

Review each failure against the trigger and result described in the report.
For instance, rejection of a valid input and acceptance of an invalid input
are distinct claims even when tested together. Copy each event ID into a
separate evaluator file. The ID binds the test source, report and failure
details, including the recorded site. Use one entry per displayed event.

```json
{
  "events": [{
    "id": "<event id>",
    "alignment": "mismatch",
    "field": "findings",
    "quote": "Base rejects a valid input.",
    "reason": "The second assertion failed because base accepted an invalid input."
  }]
}
```

Use `aligned` or `mismatch` with an exact excerpt from `findings`, `impact`,
`intent` or `edge`. Use `unreported` or `unclear` with a reason when appropriate.
The evaluator judges meaning. Only a complete set of aligned decisions with
recorded assertion sites, both operands and distinct passing and failing
revisions exits successfully. This diagnostic leaves the original benchmark grades unchanged.

### Review passing controls against report claims

Give an independent reviewer the blinded source, report and control output.
Keep author, arm, prior decisions and scores hidden. Use the same run files
as above, with evaluator-owned decisions stored separately.

```sh
node scripts/agent-bench/authoring-assertions.mjs RUN_DIR --controls
node scripts/agent-bench/authoring-assertions.mjs RUN_DIR --controls --review controls.json
```

Only tests passing on head, base and head again appear. Each ID binds the
source, parsed receipt, exact report, test name, registration line, stage
indices and candidate calls. For each ID, review the full test and choose
the strongest applicable decision, prioritizing contradictions. For
`contradiction` or `consistent`, copy the exact claim from one of the four
report fields above, identify its revision (`base`, `head` or `both`) and
copy the relevant candidate including its one-based line and column.

```json
{
  "controls": [{
    "id": "<control id>",
    "alignment": "contradiction",
    "phase": "base",
    "field": "findings",
    "quote": "Base rejects one item.",
    "assertion": { "line": 5, "column": 3, "excerpt": "assert.deepEqual(queue(1), [1])" },
    "reason": "The one-item check passed on base and both head runs."
  }]
}
```

A passing event describes the whole test. Candidates are direct synchronous
Node assertions in simple, statically named tests. No runtime operands or
branch coverage are inferred. Check that the input, path and expectation
actually address the claim. When uncertain, supply only `id`, `alignment`
(`unclear`) and `reason`. Use `unreported` if the report makes no related
claim. Only `consistent` exits successfully, requiring positive support
without a contradiction or unresolved control. Stable checks never earn
fix credit or change existing grades.

### Regrade a study of fixes with additional regressions

For a retrospective comparison, keep the original scores and use the
same stored test source, three stages, blinded reviews and usage receipts.
Run each cohort separately.

```sh
node scripts/agent-bench/authoring-regrade.mjs study.json reviews.json > regraded.json
```

The offline command reads two evaluator-owned JSON files. It never runs
test code, starts a model or follows paths supplied in the evidence.

- `study.json` contains unique `arms` and `blocks`, plus an evaluator-owned
  `requiredRegressions` map. Each block has a unique `id` for one pinned
  case and repetition, a `caseId` shared across repetitions, and an array of `runs`. Each run
  contains a study-wide unique `id`, `arm`, exact `source` and `report` strings,
  the three-stage `receipt` described above, raw Codex `usage` and a boolean
  `compliant`. Before setting it, verify the case, commits, model settings,
  execution policy, answer, transcript and completion receipt together.
  Keep missing arms in the plan. A missing run excludes the entire block.
- `reviews.json` maps each run ID to the independent review described
  above, extended with `reportSha256` of the exact UTF-8 report string,
  `substantiveTest` for a meaningful test of the required behavior and
  `criteria`, a five-character pass mask. Score intent, impact, verdict,
  edge behavior and supporting citations in that order. All five must pass
  (`11111`). Keep these decisions outside the authoring session.

Pin any confirmed regressions against the source revisions before the first
run. Apply the same IDs in all arms and repetitions. For a retrospective
change, record the new rubric separately and keep the original files intact.
To migrate an older study, add `caseId` to every block and one entry per
case in the top-level map. An explicit empty list means the case has no
required additional regression. An absent plan or missing case is an error.

```json
{
  "requiredRegressions": {
    "case-one": ["existingCall"],
    "case-two": []
  }
}
```

For each pinned ID the evaluator reviews **both** pieces of evidence.

1. Verify that the report explains the trigger, base behavior and adverse
   head behavior. A possible risk or a verdict alone is insufficient. Add a
   short verbatim excerpt from a top-level `findings`, `impact`, `edge` or
   `intent` string in the JSON report to the independent review. Use the
   decoded field text. The evaluator judges the meaning. The script checks
   the exact report hash, field and excerpt.
2. Map a distinct reproducing test by name and source line to that ID using
   the `requirements` and `tests` fields above. It must fail on both head
   runs and pass on base. Only the regression may use a separately verified
   exact exception. A different regression cannot satisfy the pinned ID.

For example, the review for a demonstrated `existingCall` may include this
field alongside the corresponding test mapping.

```json
{
  "regressionFindings": {
    "existingCall": {
      "field": "edge",
      "quote": "An empty payload returned false on base and throws on head."
    }
  }
}
```

For missed findings or missing reproducers, leave the corresponding review
entry absent. Keep the ID in the study plan. When migrating generic test
labels, relabel only tests individually confirmed to prove that exact change.
Keep the test bytes, receipts, report text and five original scores unchanged.

A qualifying fix still needs a reviewed assertion that fails on base alone.
A stable control or regression alone cannot satisfy a fix task. An action
that fails on both revisions, a changed test identity or an unstable head
invalidates the file. Inspect `counts` as observations and `testPass` as
the reviewed decision. A demonstrated change may still need a product
decision about intended behavior.

Each row separates the five original checks (`coreReportPass`), the fix
test gate (`fixPass`), and per-ID evidence (`regressions`). The final
`reportPass` and `testPass` require every pinned finding and reproducer,
respectively. Count only applicable runs in regression detection rates.

The output includes every run and four common-block summaries. `original`
reconstructs the strict fix-only gate. `optional` reconstructs the previous
gate that allowed additional regressions without requiring them. Check this
against the archived decisions. `reviewed` requires every pinned regression,
and `assertionsOnly` further excludes exception-based evidence. Each
summary totals only blocks where every planned arm qualified. Raw
`input_tokens` already includes `cached_input_tokens`. Add only
`output_tokens` to get the total. A nonzero exit with no reviewed blocks
means no comparison is available. Report which cases survived each gate.
A change in eligible cases can change savings even with identical receipts.
