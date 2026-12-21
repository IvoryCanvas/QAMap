# Roadmap

QAMap is a local CLI for evidence-backed PR QA design. The project can grow in layers without becoming a hosted platform or token-dependent agent.

## North Star

QAMap should become a local, zero-LLM, change-aware QA engine. It should map any PR change to affected behavior, select the smallest relevant QA set, and eventually execute that QA with local evidence. A repository-level verification manifest supplies reviewed product intent that static code evidence cannot prove. The goal is not to replace reviewers or QA. The goal is to remove the repeated blank-page and manual verification work that makes developers skip good QA.

The sharp product position is:

```txt
Read the change, find the affected behavior, and produce local QA evidence.
No source upload or model call by QAMap. Reuse reviewed repository QA context.
```

An agent invoking QAMap still uses its own model tokens. Local analysis, host
usage and measured savings are separate claims; review quality must be checked
alongside any usage reduction.

This means QAMap should be judged by whether it identifies the right behavior and catches a seeded regression, not only whether it writes plausible test code. Playwright, Maestro, and other runners are implementation details behind that product contract.

## Release Bar

Before treating the next public release as ready, the golden demo must satisfy these conditions:

- First-run output is concrete, not broad: it names the affected feature, flow, draft file, and checks.
- Commit evidence becomes an explicit change intent and ordered behavior lifecycle before any runner is recommended.
- Generic `primary journey` and `smoke flow` names fail the benchmark when commit and diff evidence can support a concrete lifecycle.
- Manifest authoring burden stays low: `manifest context` and `manifest init` provide a useful baseline before a human edits YAML.
- Generated E2E draft is a usable starting point: it has route/screen entry, meaningful actions, assertions, and clear TODOs only where repo data is missing.
- The public benchmark distinguishes a tryable file from complete PR evidence: golden automation fixtures contract on self-checks, TODOs, execution blockers, and runnable status instead of passing on flow naming alone.
- Recommendation evidence is explainable: output shows the changed file, manifest flow/check, and manifest path to repair when wrong.
- Every required scenario has one inspectable path from diff line to affected behavior, risk, routing decision, optional artifact, and explicit execution status.
- Every retained judgment discloses whether it came from team policy, a repository contract, or QAMap inference, and inferred judgments cannot silently become shared policy.
- Working-tree runs isolate the current local delta from older branch history and put its exact changed test command first when the repository supports safe narrowing.
- README demo shows the full loop: manifest-free PR QA draft, optional repo context baseline, PR mapping, E2E draft, and remaining validation gaps.
- One manifest correction should improve future PR recommendations without another LLM prompt.

## Current Source And Next Release

The [0.5.5 patch candidate](releases/0.5.5.md) builds on 0.5.4. It focuses on
test evidence under brief byte limits, equivalent guard rewrites, and test
authoring grounded in the existing repository framework. Use the
[release runbook](releasing.md) to validate the prepared package and each
publication channel.

The README now records actual `qa brief` output, with its regeneration script;
the Korean adoption guide covers first use and optional team setup. A long-temp
bounded-report check protects the path-length regression in #316. The sporadic
coverage failure in #317 remains unresolved; retain the concurrency mitigation
and diagnostics until a captured failure identifies the cause.

The [independent pilot](../test/benchmarks/review-host/independent-2026-11-13/RESULTS.md)
has frozen public snapshots and native Codex receipt support but no eligible
paired result: the supplied CLI state directory was read-only, and Claude Code
was unavailable. Existing 0.5.2 token results do not measure this candidate.

## Published Measurement Baseline: 0.5.2 Review Brief

QAMap 0.5.2 was published to npm and GitHub on 2026-10-13 after its local release
gate passed. Both exact-version registry smokes passed. Its [release record](releases/0.5.2.md) separates the prior host
measurement from the final source; the [validation record](release-validation.md)
holds the gate results. Token savings are smaller than 0.5.1 in the one same-host
comparison; quality and uncertainty remain part of the decision, not just token
totals.

QAMap 0.5.1 was published to npm and GitHub on 2026-09-28. A real-host comparison of 0.5.0
showed that an agent using its paged JSON handoff could spend more tokens than
the same agent reviewing alone on real repository changes. 0.5.1 replaces that
agent path with one bounded [review brief](agent-brief.md) and records the
measured comparison in its [release record](releases/0.5.1.md). Readiness still
requires quality evidence, not implementation volume.

Claude Code publication was confirmed in the management portal on 2026-10-02.
[Claude setup](claude-code.md) explains installation; publication alone does not
establish successful use on every machine. npm, OpenAI and Claude share a
release version. Their publication dates can differ.

#### Delivery Status

| Order | Issue | Status |
| --- | --- | --- |
| 1 | [#259](https://github.com/IvoryCanvas/QAMap/issues/259) | Delivered in 0.5.0: reusable JS/TS syntax, test, contract and configuration metadata. |
| 2 | [#260](https://github.com/IvoryCanvas/QAMap/issues/260) | Delivered in 0.5.0: symbol-linked package and alias paths; ambiguous paths remain boundaries. |
| 3 | [#262](https://github.com/IvoryCanvas/QAMap/issues/262) | Delivered in 0.5.0: structural gates separate operational evidence from vocabulary. |
| 4 | [#263](https://github.com/IvoryCanvas/QAMap/issues/263) | Delivered in 0.5.0: repository evidence in the handoff with bounded recovery. |
| 5 | [#264](https://github.com/IvoryCanvas/QAMap/issues/264) | Real-host measurement now covers standalone versus QAMap review on synthetic, product and real regressions with graded quality (0.5.1). The provider-API three-arm cold/warm comparison remains unmeasured. |
| Release gate | [#258](https://github.com/IvoryCanvas/QAMap/issues/258) | 0.5.2 was published to npm and GitHub on 2026-10-13 after its local release gate passed; both exact-version registry smokes passed. The Claude directory published 0.5.2 the same day; the OpenAI portal is not accepting skills-only updates, so its earlier listing stays in place. 0.5.1 was published on 2026-09-28 after the scope fix, with exact-version installation verified. |

Each delivery stays reviewable and independently tested. A unit-test pass is not
a product benchmark pass. Token comparisons count only complete host receipts and
graded answers; offline read counts cannot establish token or billing savings.
New public reproductions must be neutral, never copied from private repositories.

#### Next Patch Focus

1. Improve review-brief evidence at the reading site: bounded initializer and
   field snippets, same-file async condition checks and existing wrapper error
   paths. Validate positive and negative controls before attributing any token
   or review-quality improvement; this work does not establish release readiness.
2. Reject legal/document prose as executable evidence while preserving genuine
   extensionless scripts.
3. Route display-only manifest changes to metadata validation, not invented
   product journeys or optional automation blockers.
4. Improve indirect test evidence and retain compact matched reference coordinates
   under detail limits. Search caps and byte-budget omissions remain visible;
   coordinates and omitted counts do not establish complete review.
5. Add bounded JavaScript and TypeScript resource-lifecycle hints: compare changed
   timers, listeners and subscriptions with same-function cleanup, and retain
   removed-cleanup coordinates. Keep ownership transfer and unsupported dynamic
   cases explicit. Extend this with binding-aware literal state drafts and
   module-level Map key/value input comparisons. Keep ambiguous transitions
   unresolved; general state machines, cross-function stores and hidden scope
   dependencies remain future work. A static hint does not establish a leak
   or a correct runtime transition.
6. Extend independent repository and repeated host comparisons in #264. Preserve
   quality and uncertainty before accepting measured token savings. The final
   single-run user-level arm scored 0.722 QA-plan coverage against the standalone
   mean of 0.731; earlier runs differed. Do not hide that variation behind an
   aggregate savings figure.

#### Next Agent QA Benchmark

1. Keep changed behavior, affected callers and relevant assertions visible in a
   smaller `qa brief`. Rank these before repeated context. Check exact source
   and assertion coordinates under byte pressure before spending model tokens.
2. Measure open-ended QA on new public PR snapshots. Freeze the cases and rubric
   in advance, and keep evaluator evidence and later fixes outside the review
   checkout. Give both arms the same general QA request. Include verified
   regressions, behavior-preserving controls and cross-package changes. Score
   intent, impact, confirmed findings, unsupported claims and edge cases with
   the arm hidden from the grader.
3. Connect each authored test to an identified behavior. Run the same test
   bytes on fixed, regressed and restored fixed snapshots for regression cases.
   If one file covers both an intended fix and an introduced regression, record
   each test's result on both revisions.
   For behavior-preserving changes, check that the intended invariant holds on
   both snapshots. Check reported outcomes against test receipts for the same
   behavior. Keep guided QA results separate from open-ended discovery results.
4. Report quality on all attempted arms. Compare actual host tokens and wall
   time only for pairs with complete usage and matching quality requirements.
   Report per-PR and aggregate results with repeated, alternated runs. Measure
   static brief sizes and times separately. On larger repositories, break down
   local time into indexing, reference search, and rendering to locate timeouts.

These are follow-up targets, not completed fixes or a release-readiness claim.

See [repository discovery](repository-discovery.md) for supported metadata and
limits, and [benchmarking](benchmarking.md#compare-a-review-host-with-and-without-qamap)
for the review-host protocol. The normal CI path remains offline and credential-free.

#### Generalized Work Queue

OpenAI and Claude plugin directories are first-run surfaces, so the next patches
continue to prioritize recommendation quality over another distribution channel
or runner name. QAMap 0.4.17 preserves schema-derived response provenance,
independent and diverged branch intent, Flutter validation evidence, runnable
Python validation, and explicit changed-test assertions. The remaining
generalized work queue is:

1. Add declared schema-aware materializer adapters and explicit repository-owned
   fixture bindings for schema-backed response scenarios. Preserve whether each
   payload came from an exact example, a schema-derived value, or a reviewed
   fixture; status-only and unresolved evidence must remain stop conditions.
2. Expand declared executor coverage beyond the current browser fixtures. Add
   unrelated API, CLI, or mobile controls that prove the same generated artifact
   fails for its intended seeded regression and passes for the fixed behavior.
3. Broaden changed-test contract recovery beyond the currently supported
   single-line assertion forms. Preserve positive, negative, boundary,
   state-transition, retry, and invariance meaning without copying arbitrary
   literals or treating a test title as executed proof.
4. Trace shared semantic producers to every affected consumer. A change to a
   mapper, copy builder, aggregate, or service rule should retain the screens,
   history views, notifications, and exports that reuse its result when import
   and data-flow evidence connect them.
5. Expand runtime lifecycle modeling beyond one guard and one process. Changes
   that control workers, webhooks, deploy reconciliation, drains, or restarts
   should expose each execution plane and the fail-closed transition between
   disabled and enabled states.
6. Extract framework-neutral presentation contracts from changed UI code only
   when the diff carries observable interaction or visual evidence. Formatting
   and resource vocabulary must remain contextual.
7. Keep repository workflow metadata in its own behavior class. Documentation,
   issue forms, pull-request templates, package releases, and deployment
   transports should route to their exact repository contract instead of a
   fabricated product journey.
8. Turn each real miss into a domain-neutral public fixture with a positive
   contract and an unrelated negative control. A shared heuristic is incomplete
   until both sides pass the static benchmark and existing execution contracts
   remain honest.
9. Re-run the published skill against unrelated repositories and compare its
   deterministic result with independent review. Preserve `not-run`, `passed`,
   `failed`, and `blocked` exactly; plugin availability is not evidence that
   product QA ran.
10. Recover working-tree behavior consistently across supported component and
    mobile projects without pulling unchanged neighboring flows into the result.
    Project detection alone must not be presented as affected behavior.
11. Rank behavior-bearing source and test evidence ahead of supporting schemas,
    generated metadata, and release files in compact output while keeping every
    retained judgment traceable.

- Stabilize commit-range Change Intent analysis: related behavior commits, diff symbols, confidence, review requirements, lifecycle stages, and runner-independent QA scenarios.
- Preserve a conservative diff-only intent when commit messages are not descriptive, while keeping low-confidence scenarios recommended and review-required until stronger evidence exists.
- Classify changed sources before interpreting vocabulary: product, command, analysis-rule, repository-workflow, configuration, test, documentation, and generated evidence must produce role-appropriate QA instead of borrowing one another's domain signals.
- Keep `qamap.change-intent` as a direct Behavior Graph adapter while moving more source observations out of the compatibility adapter.
- Preserve `qa` as the static, read-only product surface and keep `qa run` as the explicit policy-controlled path for one exact existing repository validation command; never turn a scan into implicit project-code execution.
- Treat the committed [benchmark contract](benchmarking.md) as the quality gate for recommendations, not only implementation correctness. Reduce real failures into public fixtures and require `pnpm bench:ci` on every PR.
- Keep a separate execution contract for deterministic automation compilers. It must generate an artifact once, fail that artifact against a seeded regression for the intended assertion, and pass it against the fixed source; setup errors and unrelated crashes do not count as caught regressions.
- Keep provenance-pinned public PR reductions beside synthetic controls. A real case must record repository, PR URL, base/head commits, license, and the human QA expectation it is meant to protect.
- Keep execution readiness separate from validation completeness. A draft may be locally runnable while still requiring failure coverage, fixture confirmation, or reviewer approval before it becomes trusted PR evidence.
- Keep optional automation readiness separate from repository verification readiness. Analyzer rules, configuration, documentation, generated output, and existing tests must point to repository validation without being mislabeled as blocked product E2E work.
- Expose one canonical machine route that survives payload compaction and tells agents whether to complete a draft, run an existing command, or define missing repository validation. Compatibility scores must never be the only applicable decision.
- Preserve per-run capability receipts and one side-effect-aware action contract across human and compact agent output. Repository-derived text stays untrusted data and can never escalate execution, write, dependency, or network authority.
- Make `qa` the primary product surface. Its first screen and `--format agent` payload must agree on change intent, lifecycle, QA scenarios, affected behavior, repository evidence, draft path, and missing trust requirements.
- Keep `qa --format agent` below 4KB without dropping the highest-priority intent, routed scenarios, primary affected flow, a compact second flow for multi-surface changes, and omitted counts needed for an agent handoff.
- Keep one vendor-neutral QAMap skill source, install it through the open `.agents/skills` project path plus explicit compatibility paths, and keep native Codex and Claude Code plugin manifests as thin distribution wrappers around the same local CLI and `qamap.qa` contract.
- Keep the published skills-only OpenAI plugin aligned with the reviewed npm release: pin the exact version, disclose its network and token boundaries, validate five positive and three negative invocation cases, and prove a fresh tarball install before every listing update. Do not add MCP merely for directory presence.
- Measure the complete agent handoff: skill discovery, invocation, schema parsing, strongest-source verification, one canonical next action, and an execution receipt that remains separate from static analysis.
- Keep red-team agent fixtures beside semantic QA fixtures: real flow evidence must survive while instruction-like source text is neutralized, false-positive controls remain readable, and the selected action remains unchanged.
- Improve changed-file impact mapping from shared symbols and components to consuming routes, screens, API contracts, and manifest flows.
- Keep directly changed routes and screens ahead of reverse-import consumers, so a shared type edit cannot replace the touched product surface with unrelated pages.
- Automatically use one supported changed package for `qa`, including independent nested packages, while retaining repository-wide analysis for cross-package, root-spanning, or unknown-package changes. Expose that decision to humans and agents instead of requiring a second manual discovery pass, and keep every selected command executable from the workspace root.
- Preserve behavioral contracts declared by changed tests, including non-English test names, and route their exact files into repository validation without claiming execution. Node test, Vitest, Jest, and Playwright package scripts are narrowed only when their existing command shape is safe to interpret. Cross-package npm, pnpm, and Yarn changes keep one focused command per understood package plus every full package suite; custom shell pipelines stay unchanged.
- Keep long-PR intent clustering conservative: package scopes and one-word keyword bridges must not collapse unrelated commits into one high-confidence QA lifecycle.
- Preserve independent diff-only file groups and distinct intent-backed flows that share one source file; common syntax, UI controls, and routing verbs are not relationship evidence.
- Rank the newest independent intent first and preserve a separate working-tree delta, so accumulated branch history cannot crowd the current task out of human or agent handoffs.
- Classify retained scenarios as golden, regression, or edge coverage while keeping knowledge authority and execution state separate.
- Keep the [release validation checklist](release-validation.md), [manifest guide](manifest.md), public [E2E output examples](e2e-output-examples.md), and README examples aligned with captured output from the public fixtures.
- Stabilize the manifest feedback loop with `.qamap/manifest.yaml`, `manifest init`, `manifest validate`, `manifest explain`, JSON Schema, and manifest-driven E2E draft shaping.
- Regression-test the complete manifest correction lifecycle: manifest-free first judgment, human correction, same-PR improvement, committed repo memory, and reuse on a later PR.
- Keep `manifest context` useful as a pre-init sanity check for repo-local QA memory, harness docs, agent instructions, and runbooks.
- Improve Playwright and Maestro compilation from intent scenarios while keeping runner choice behind the runner-independent QA contract.
- Keep scenario selection and static draft mapping independently measurable: exact diff evidence routes each scenario as required, recommended, or review-only, then runner receipts report compatible `compiled`, `partial`, or `not-compiled` machine states while human output says mapped and not executed. Required mapping gaps must lower readiness instead of hiding behind a green smoke assertion.
- Measure multi-surface compilation per affected flow, not only per logical intent scenario. One compiled artifact must never hide a sibling flow with missing action, assertion, or located evidence.
- Keep stable QA trace IDs across human, JSON, agent, and generated artifact output. Benchmark fixtures must reject missing scenario traces and required scenarios whose diff evidence cannot be joined to an affected lifecycle stage.
- Classify trace provenance as confirmed, source-gap, or mapping-gap, deduplicate repeated evidence references, and route incorrect judgments back to an exact manifest target without changing shared QA memory until a human approves it.
- Require every new shared heuristic to pass unrelated web/mobile or UI/service fixtures plus a negative control. Product-specific vocabulary stays in fixtures and optional manifests, never in global rules.
- Keep validation recovery evidence-gated: only compile edit, blur, correction, error clearing, and successful submission when the diff-backed timing mode connects to a route, validated field, visible error, submit action, and visible success result. React and Vue controls plus a misleading non-form mode change protect the framework-neutral boundary.
- Keep `verify`, `e2e`, and `manifest` as deeper layers behind `qa`; freeze new scanner, doctor, eval, domains, flows, and history features until the core QA contract is consistently useful.

## Longer-Term Release Bar (No Scheduled 0.5.x Date)

- Move route, screen, endpoint, selector, fixture, test, and contract discovery into analyzer adapters, starting with TypeScript web stacks and reusing one web behavior model across Next.js, React Router, Vue/Nuxt, and SvelteKit.
- Compare base and head Behavior Graphs, then select impacted graph paths before refining deterministic success, validation, failure, empty, loading, auth, and contract scenarios.
- Expand the bounded execution contract from existing repository validation into accepted product scenarios, while preserving normalized pass, fail, blocked, and not-verifiable evidence without modifying the target repository by default.
- Expand the execution benchmark beyond repeated-action, persisted-state, and validation-recovery protection to a non-browser adapter, with one shared framework-neutral evidence contract.
- Compile critical success and failure scenarios into concrete runner actions before execution, so a green smoke assertion cannot satisfy a lifecycle or coverage contract by itself.
- Expand the initial JS/TS JSDoc symbol-anchor adapter beyond changed top-level exports, then add equivalent language adapters without making annotations mandatory.
- Expose the shared symbol parser and diagnostics through an editor-neutral adapter before adding lightweight editor integrations. Editor surfaces should navigate to evidence and suggest annotations, while the CLI remains the single analysis engine.
- Add a manifest correction command that proposes the exact flow/anchor patch and applies it only after human approval, avoiding routine hand-edits to YAML.
- Add stronger deterministic draft adapters for Playwright and Maestro while keeping `manual` output for API, CLI, token, and catalog repositories; runner detection itself is not a product success metric.
- Expand the public benchmark corpus with package-scoped monorepos, auth/session changes, dynamic routes, API failure fixtures, and non-JavaScript services.
- Keep the `--format agent` output a stable, versioned contract that skills and MCP wrappers can rely on.
- Continue expanding agent surface detection and real-host compatibility across popular coding-agent tools without making the public workflow depend on a single vendor.

These items do not imply that the next completed item triggers a minor release. Compatible analyzer and adapter improvements remain patch-sized work. The current `0.5.0` proposal instead groups repository evidence discovery with the new consent-aware report-only review workflow. Its [readiness criteria](report-only-validation.md#050-readiness), including measured usage at matching review quality, must pass before release. Broader product-scenario execution remains a separate longer-term goal, not an implicit part of that proposal.

## Later

- Policy packs for open source, startup teams, and security-sensitive repositories.
- A memory or lessons workflow that captures repeated review feedback into durable agent instructions.
- VS Code and Cursor extension surfaces.
- Maintainer dashboard for repeated AI-assisted PR risks.

## Non-Goals

- Static commands such as `qa`, `scan`, and planning modes will not execute scanned project code. Future execution requires an explicit command and a visible, policy-controlled execution plan.
- QAMap will not implement its own browser or device automation engine; it will orchestrate proven local executors behind a framework-neutral QA contract.
- QAMap will not replace tests, review, branch protection, threat modeling, or security review.
- QAMap will not become a general-purpose code style linter.
- QAMap will not become a deep MCP server analysis engine.
