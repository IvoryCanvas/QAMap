# QAMap In Claude Code

[한국어](ko/claude-code.md) | [Documentation](README.md)

The Claude Code plugin supplies an analysis-only review skill. The QAMap CLI gathers local
evidence; Claude interprets it. The plugin reports suggested checks but does not
execute project commands, generate automation or edit configuration and source.
You need a local checkout, Git, a terminal and
Node.js 20 or newer. A web-only chat without local repository and terminal access
cannot run this workflow. Support on Cowork or ordinary Claude chat is not claimed.

## Install The Plugin

Install from this repository's plugin marketplace in Claude Code:

```txt
/plugin marketplace add IvoryCanvas/QAMap
/plugin install qamap@ivorycanvas
```

The marketplace serves the plugin in `plugins/claude` on the default branch.
Confirm with `/plugin` that the plugin is enabled. The [official installation guide](https://code.claude.com/docs/en/discover-plugins)
covers marketplace commands for your Claude Code version.

QAMap is also in the [Claude plugin directory](https://claude.com/marketplace/plugins):
search for **QAMap** by **IvoryCanvas** and use the installation action on the
listing. Account-enabled plugins sync into signed-in terminal sessions on Claude
Code 2.1.273 or newer. Use one of the two sources, not both, so only one copy of
the skill is active.

## Install The Matching CLI

The plugin does not bundle the CLI or install it automatically. With your
permission, install the version required by its skill. The current Claude plugin requires:

```sh
npm install -g @ivorycanvas/qamap@0.5.5
qamap --version
```

Installation downloads packages from npm. No model-provider API key is required
by QAMap. npm authentication, if needed for your environment, is handled by the
package manager. A later npm release does not update the installed plugin.

## Review A PR

From the branch you want to review, ask Claude:

```txt
Check this PR for bugs.
```

With no recorded choice, the skill offers QAMap and waits for your answer: this
time only or not now. Lasting preferences are a separate user setup task.
Installation is not consent. A refusal leaves the
change unanalyzed by QAMap. You can also request QAMap explicitly for one review.

After consent, the skill runs the brief once, waits for completion, and reviews
its diff, tests, callers, QA focus and unknowns. The default command checks
recorded consent before analysis:

```sh
QAMAP_REPOSITORY_CACHE=off QAMAP_IMPORT_CACHE=off qamap qa brief --require-consent --no-report
```

For a one-time request, the skill may omit only `--require-consent` after your explicit consent.
To manage an ongoing preference yourself, choose the command for the scope and
action you want; do not run every line as a setup sequence:

```sh
qamap consent grant
qamap consent grant --global
qamap consent status
qamap consent revoke
qamap consent revoke --global
```

`grant` applies to this project; `--global` applies to supported user instructions.
These choices do not authorize test runs, edits or installations. The Claude
plugin stops after analysis even when its report suggests an executable next
action. Execution requires a separate workflow outside this plugin. Tests remain
`not-run` until a command is actually executed in that separate workflow.

## Without A Directory Install

After installing the CLI, opt in to project setup with:

```sh
qamap init --agent .
```

This adds QAMap's marked instructions, project skills and starter configuration
while preserving existing content. It is a project setup alternative, not a
directory plugin installation. It installs the broader portable CLI skill,
which includes optional advanced workflows; it does not have the Claude
directory plugin's reduced scope. It still asks before analysis. See
[agent integration](agent-skill.md) for saved preferences and other hosts.

## Tokens, Reports And Updates

QAMap's analysis makes no model call and does not upload source. Claude still
uses tokens for skill loading, invocation and interpretation. Extra model turns
to check completion add usage; elapsed waiting time alone does not. Returned
source excerpts enter the host's context under its data policies.
One brief avoids repeated discovery but does not guarantee token savings or
complete bug coverage. [Measurements and limits](release-validation.md) are
separate from directory approval.

The Claude plugin returns the brief to Claude with report storage and both
index caches disabled for that run. The standalone CLI still saves reports
under `~/QAMap-reports/qa-*` by default. Both the brief and saved reports
may contain private source or data already in the repository.

npm, OpenAI and Claude share one version for each release. Publication dates
can differ. Confirm the plugin's required CLI version after an update. See the
[Claude submission runbook](claude-plugin-submission.md) for maintainer updates.
