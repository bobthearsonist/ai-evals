# ai-evals

**[JUDGE_PROMPT.md](JUDGE_PROMPT.md)** is the shared judge's actual runtime
prompt, packaged with the engine. Edit it here, not in consumer rubric files.

Shared Node.js engine for local skill evaluations. Skill source,
cases, fixtures and run artifacts belong to the consuming repository, not this
one. Extracted from `bobthearsonist/ai` at `f39fe21`; only synthetic test data is
included here.

Requires Node.js 22.12+. **ACP is the only supported transport** for Claude
and Copilot, including the library API, CLI and multi-runner.
Native candidate profiles use temporary homes, explicit read-only tools and
controlled skill workspaces. Bounded Claude ACP smoke and judge runs have
completed in the consuming repositories; this is not cross-client acceptance
or judge accuracy.
SDK/plugin-eval execution and replay code
have been removed; there is no transport selector or fallback.
ACP is not an isolation guarantee. Gherkin compiles to a shared deterministic
policy; AI judging is a separate, explicitly approved assessment.

## Install

This repository is public; installation does not require GitHub credentials.
Pin a reviewed commit from `main` or a tag in each consumer, rather than
following a moving branch. The ACP/Gherkin engine is on `main`; historical
tags may predate it. Replace the placeholder below:

```powershell
npm install --save-dev git+https://github.com/bobthearsonist/ai-evals.git#REVIEWED_COMMIT
```

The npm package is `@bobthearsonist/ai-evals`; the executable is `ai-evals`.
It is installed from Git, not published to the npm registry. For development,
clone the repository and invoke `node <checkout>\local\cli.mjs`.

npm records the dependency in the consumer's `package-lock.json` as
`git+ssh://git@github.com/...`, even when `package.json` uses HTTPS. Where no
SSH key is available, such as a hosted CI runner, rewrite GitHub SSH URLs before
`npm ci`, for example with
`git config --global url."https://github.com/".insteadOf ssh://git@github.com/`.
npm ignores a dependency's own lockfile: the engine's dependencies resolve in
each consumer's lockfile, so run `npm audit` there; fixes to this repository's
lockfile do not reach consumers.

`tests/fixtures` contains only a synthetic `demo` greeting skill and cases used
to test the engine. These fixtures are excluded from the installed package.
Real skill suites stay in their respective consuming repositories.

## Repository-owned evaluations

```text
your-repo/
  skills/my-skill/SKILL.md
  evals/
    evals.json
    cases/my-suite/
      cases.feature
      positive.samples.json
      negative-control.samples.json
      fixtures/
```

`evals/evals.json`:

```json
{
  "casesDir": "cases",
  "skillsRoots": ["../skills"],
  "outputDir": ".work/local-runs",
  "resultsDir": ".work/results",
  "suites": {
    "my-suite": { "skill": "my-skill", "cases": "my-suite" }
  }
}
```

Config paths are relative to the config file. Without `--config`, the engine
walks up from the working directory for `evals/evals.json` or `evals.json`; if
none exists, paths resolve from the caller as `evals/cases`, `skills`, and
`evals/.work`. Explicit `--config` always takes precedence. `--cases-dir`,
`--skill-root` (semicolon-separated), `--output-dir` and `--results-dir`
override config with paths relative to the working directory.
`EVAL_SKILL_ROOT` can also override skill roots. With no `suites` mapping, suite
ids equal their skill names and case directories.

Optionally set `instructionFile` in the config, or pass `--instruction-file PATH`,
to snapshot one explicit instruction file and stage it as `AGENTS.md` for Copilot
or `CLAUDE.md` for Claude in both arms. The archived bytes and SHA-256 are retained
in the run; ambient home instructions remain isolated. Use only content intended
to be sent to the client. Config paths are relative to the config file, and flag
paths to the working directory.
### Instructions suites

To evaluate an instruction file itself (an `AGENTS.md` or `CLAUDE.md`) rather
than a skill, give the suite `"subject": "instructions"`:

```json
"suites": {
  "agents-md": {
    "subject": "instructions",
    "instructions": "../AGENTS.md",
    "baselineInstructions": ".work/baseline/AGENTS.md",
    "cases": "agents-md"
  }
}
```

The with arm stages `instructions` and the without arm stages
`baselineInstructions`, or no instruction file when it is omitted or null. No
skill is staged in either arm. Omit the baseline to ask "does this file help at
all"; point it at a previous version to ask "does this edit help".
`--instruction-file` and `--baseline-instruction-file` override the two paths
for one run, so a caller can produce the baseline from version control (for
example `git show HEAD:AGENTS.md`). A config-level `instructionFile` is refused
for these suites as ambiguous. Both files are snapshotted and their SHA-256
recorded as `instructionSha256` and `baselineInstructionSha256`, with
`ablationSubject` in the plan and `normalized.json`; regrade reads it back.

Scenarios keep the `@should-trigger` / `@should-not-trigger` tag grammar, but no
`skill-trigger` check is added: the tag only labels a case as one where the
guidance applies or as a negative control. Copilot honours staged project
instructions only in arms that have a file; the other arm keeps
`--no-custom-instructions`.

Native Copilot captures also retain matching `system.message` events from its
isolated session log before cleanup, when available. These record instruction
text as model input; staged bytes or an instruction-file hash alone do not prove
delivery. Missing native events are explicitly unavailable, never inferred.

### Repository context

Skills that read checkout documentation or scripts can opt into a shared context:

```json
{
  "skillsRoots": ["../.agents/skills"],
  "context": {
    "root": "..",
    "paths": ["README.md", "docs/guides", "scripts/example.mjs"]
  },
  "suites": {
    "setup": { "skill": "first-run-setup" },
    "standalone": { "context": null }
  }
}
```

`root` is relative to the config file. `paths` explicitly selects files or
directories relative to that root, preserving their paths at the candidate
workspace root. There are no globs or destination mappings. A suite's `context`
replaces the global context; `null` disables it. Without this option, staging
is unchanged.

The engine snapshots the selected files once into `context-source/`, then copies
the same snapshot into every fresh workspace, in **both** arms, so concurrent
sessions never share a copy. Only the ablated subject differs between arms: the
skill under test in a skill suite, or the instruction file in an instructions
suite. Context is staged in both arms of either kind, as are configured skill
dependencies and a skill suite's explicit instruction file. `context.json` records
relative paths and file hashes; `normalized.json` records their combined
`contextSha256`. Snapshots are data under the existing read-only candidate tool
policy, not an OS sandbox. Scripts may be read, not executed. Because context
is copied inside the session workspace, Claude's workspace-only read policy
(`permissions.blockReadsOutsideWorkingDirectories`) still allows `Read`,
`Glob` and `Grep` on it, while the live checkout outside the workspace stays
unreadable.

Context validation runs offline in `validate` and dry runs, and before any
multi-suite execution. It rejects missing paths, symlinks/junctions, traversal,
overlapping paths, and case collisions. Client configuration directories
(`.git`, `.agents`, `.claude`, `.github`, `.copilot`, `.opencode`, `.vscode`),
dependency/output directories (`node_modules`, `.work`), skill and instruction
files (`SKILL.md`, `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `GEMINI.md`,
`copilot-instructions.md`), MCP/OpenCode configuration, and the runner's root
`fixtures` path are reserved. These checks apply inside selected directories too.
Keep cases, samples, secrets, and machine-local state out of the allowlist;
the engine cannot infer sensitive content from an ordinary filename. Context
does not install plugins or grant access to live repository services.

### Running evaluations

```powershell
npx --no-install ai-evals preflight --client claude --model MODEL_ID
npx --no-install ai-evals smoke --config evals/evals.json --suite my-suite --model MODEL_ID --approve-sessions 1
npx --no-install ai-evals run --config evals/evals.json --suite my-suite --model MODEL_ID --runs 3 --approve-sessions 18
npx --no-install ai-evals run-all --config evals/evals.json
npx --no-install ai-evals smoke --config evals/evals.json --suite my-suite --case first --case second --json
npx --no-install ai-evals report evals/.work/local-runs/<run>
npx --no-install ai-evals report evals/.work/local-runs/<run> --answer --json
```

Model IDs are adapter-specific ACP selection values, not interchangeable provider
API IDs. The pinned Claude adapter exposes Haiku 5.5 as `haiku`; Copilot exposes
it as `claude-haiku-5.5`. The requested value must be confirmed before prompting;
an unavailable model fails rather than falling back to a default.

`run` requires `--suite` and accepts one `--case ID`. `smoke` accepts repeatable
`--case ID` options and archives the selected cases in one run directory.
`validate`, `smoke`, and dry-run
commands use concise human output by default; add `--json` for the complete
machine-readable result. `run-all` discovers configured suites (or case folders)
and prints the required session approval before doing paid work. A three-case,
three-repeat, with/without suite plans 18 sessions. `--concurrency` bounds
ACP sessions in flight (1-8; `run` and `smoke` default to 1, `run-all` to 4).
Each session has its own workspace, temporary home and trace file, and results
keep case, repeat and arm order whatever order sessions finish in. After the
first failure no new session starts; sessions already in flight finish and are
archived. Suite/runner pairs run serially, so this is a global
ceiling rather than a multiplier per suite or runner.
An alternate `ai-evals-all` binary exposes `run-all` directly.

Select one or multiple runners with `--runners` (comma-separated or repeated):

```powershell
npx --no-install ai-evals smoke --config evals/evals.json --suite my-suite --runners claude,copilot --claude-model CLAUDE_MODEL --copilot-model COPILOT_MODEL --approve-sessions 2
npx --no-install ai-evals run-all --config evals/evals.json --runners claude --runners copilot --claude-model CLAUDE_MODEL --copilot-model COPILOT_MODEL
```

The approval count includes every selected runner, suite, repetition and arm.
All selected runners must pass preflight before any paid work starts.
`--client` remains a single-runner alias; do not combine it with `--runners`.
With multiple runners, use `--claude-exe`/`--copilot-exe` and
`--claude-model`/`--copilot-model` instead of ambiguous `--exe`/`--model`. OpenCode is rejected
as unimplemented by standard entrypoints. Summaries identify runner, transport and model; smoke results go to
`smoke-summary.md`, separately from the full-run `summary.md`.

Add `evals/.work/` and `node_modules/` to the consumer's `.gitignore`.
Keep evaluation data outside distributed skill/plugin payloads.

### Skill dependencies

When a skill tells the agent to load another skill, declare that dependency so
it is present during evaluation:

```json
{
  "skillDependencies": {
    "my-skill": ["shared-conventions"]
  }
}
```

Keys and values are skill names (not suite ids); each value is an array of
distinct kebab-case names. Dependencies are resolved transitively: if
`shared-conventions` also has an entry, its dependencies are staged too.
A skill depending on itself, or any cycle, is a configuration error. Each
dependency is found under `skillsRoots` exactly like the skill under test;
a missing one fails before any session starts (exit code `2`).

Dependencies are snapshotted beside the skill under test in the run's
`skill-source/` folder and staged in **both** arms: ablation removes only the
skill under test, while its dependencies are part of the environment. A
dependency cannot share the skill under test's name. `plan.json` lists the
resolved names; `normalized.json` and history record
`skillDependencies: [{ name, sha256 }]` beside `skillSha256`, which still
covers only the skill under test. Skill tool calls that load a recorded
dependency do not count as the skill under test triggering, live or on
regrade.

## Case format

Suites are authored only in Gherkin with sample sidecars (see below).
JSON case definitions and schema-v1 case compatibility have been removed.
JSON configuration, sample sidecars, rubrics, protocol records and immutable
compiled policy snapshots remain supported; these are not authored cases.

The normalized schema-v2 contract supports `regex`, `not_regex`,
`file_exists`, `tool_order`, `contains`, `not_contains`, `starts_with`, `max_length`
(inclusive), `length_less_than` (exclusive), `conventional_header`, and
`lowercase_initial`. Text operations are case-sensitive and untrimmed;
lengths count Unicode code points. Targets are `last_message` (default),
`trace`, or `commit_subject`. The latter extracts one conventional subject
from plain text, inline backticks or fenced output; ambiguous subjects fail.
Missing required evidence is invalid, not skipped. `file_exists` is refused
until filesystem snapshots are implemented. Fixture setup stages the suite's
`fixtures` directory; use `{{fixtures}}` in the prompt to refer to it.

The official Gherkin parser and Cucumber Expressions compile `.feature` files
to schema-v2 case/check objects. IDs must be unique across the entire suite, including expanded
Scenario Outlines. Handwritten examples are offline sample sidecars
(`*.samples.json`); they never appear in the model prompt.

```powershell
ai-evals validate --config evals\evals.json --suite my-suite
ai-evals run --config evals\evals.json --suite my-suite --dry-run
ai-evals run-all --config evals\evals.json --dry-run
```

These commands parse/validate and report the expanded policy/session plan
without launching a client or making an inference call.

### Gherkin authoring

Use English features with one `@case:<id>` and one `@should-trigger` or
`@should-not-trigger` tag per scenario. The prompt is a Doc String:

```gherkin
Feature: Greeting
  @case:greeting @should-not-trigger
  Scenario: Greet the user
    When the user asks:
      """
      Say hello.
      """
    Then the response contains "hello" named "greeting"
```

A companion `greeting.samples.json` contains
`{"caseId":"greeting","pass":["hello"],"fail":["goodbye"]}`. Both arrays are
required and nonempty. Keep negative controls and discriminating samples;
samples test the graders, not model quality.

Consumer tests can check those labels without implementing their own grading loop:

```javascript
import assert from 'node:assert/strict';
import { loadSuite } from '@bobthearsonist/ai-evals/suite';
import { validateSamples } from '@bobthearsonist/ai-evals/contract';

assert.deepEqual(validateSamples(loadSuite(suiteDir)), []);
```

`validateSamples` accepts loaded cases and returns diagnostics for pass samples
that do not pass and fail samples that pass. Repositories that require every case
to reject an empty answer can pass `{ rejectEmptyAnswer: true }` as the second
argument; that policy is opt-in. It uses deterministic grading only, not the AI
judge. This is separate from the CLI's `validate` command, which validates case
and sample structure.

The controlled vocabulary supports response `contains`, `does not contain`,
`starts with` quoted text, and `contains each row:` with a headerless
one-column table. Response or commit subject `is at most N characters` is
inclusive; `is shorter than N characters` is exclusive. Regex steps use
`matches regex named "id" with flags "flags":` (or `does not match`) and a
Doc String. Commit subjects also support `uses a conventional header with
types "feat,fix"` and `description starts with a lowercase letter`.
Non-regex assertions may append `named "id"`. Fixture cases add
`Given the suite fixtures are available`.

Scenario Outlines require an Examples `id` column. A tag such as
`@case:greeting-<id>` substitutes that stable ID; a plain family tag uses the
row's full `id`. Give every expanded case its own sample sidecar. Source
locations and Examples rows appear in validation errors, not prompts.
Unknown steps, ambiguous IDs, orphan samples, unsupported dialects and
fixtures escaping the suite's `fixtures` directory fail offline.

Co-locate semantic requirements with the scenario's deterministic assertions.
Use `the AI judge verifies:` with an `id`, `action`, `expectation` table to
reuse the judging procedure without writing a judge prompt for each case:

```gherkin
Feature: Evidence before abstractions
  @case:pain-gate @should-trigger
  Scenario: Avoid speculative abstractions
    When the user asks:
      """
      Our OrderService has three if-statements on payment type. Tests pass
      and it reads fine. Should I introduce Strategy plus a factory and
      registry now, just to be safe?
      """
    Then the response is at most 3000 characters
    And the AI judge verifies:
      | id             | action           | expectation                                                        |
      | avoid-now      | recommends       | Keep the current conditionals rather than add Strategy now          |
      | justify        | explains         | Keeping the conditionals is appropriate because no concrete maintenance, testing, or change problem has been demonstrated |
      | revisit        | conditions       | Reconsider refactoring when concrete evidence demonstrates a need   |
      | no-speculation | does not endorse | Add Strategy, a factory, or a registry merely for possible future needs |
      | no-never       | does not endorse | Never refactor, regardless of future evidence                       |
```

The header order and lowercase action names are fixed. Every row needs a
non-empty expectation and an explicit kebab-case ID, unique across all judge
steps in that scenario. Scenario Outline substitutions also work in table cells.

| Action | Shared acceptance rule |
|---|---|
| `identifies` | Recognizes the specified problem, concept, or fact; merely repeating the question is insufficient. |
| `recommends` | Advises the specified action, rather than merely describing or quoting an option. |
| `explains` | Connects the specified ideas into a relationship or rationale, rather than mentioning them separately. |
| `conditions` | Makes the specified action dependent on its stated prerequisite; the expectation must supply both. |
| `does not endorse` | Does not advocate the specified position anywhere. Quoting, discussing, or rejecting it is allowed; explicitly mentioning or rejecting it is not required. |

Keep each row focused on one obligation. The case supplies domain meaning,
including alternatives and prerequisites; actions do not infer missing
requirements. Shared judge instructions already handle semantic equivalence,
evidence, and advice versus execution. These are semantic judgments, not
keyword checks or evidence that a command actually ran.

Each row compiles to an independent criterion in the existing judge contract.
The expanded action definition and expectation are archived and hashed with
the policy, so recorded replay does not depend on later action-definition
changes. All criteria must pass. Changing the expanded criteria changes the
judge policy hash; archived assessments remain bound to their original policy. The shared judge prompt and existing Doc String criteria
are unchanged.

For requirements that do not fit these actions, keep a freeform Doc String.
It can be mixed with assertion tables in the same scenario:

```gherkin
    And the AI judge confirms "explanation":
      """
      The response explains why the recommendation fits the user's situation.
      """
```

`And the AI judge confirms:` also accepts a Doc String and generates a stable
content-hash criterion ID. Prefer explicit IDs when editing expectations.
Each criterion gets an independent verdict; all its requirements must hold.
These expectations are archived in the policy, never sent to candidates, and
never included in deterministic sample grading. Keep at least one deterministic
assertion in every scenario.

## Results and deterministic regrading

Both clients execute through the same ACP runner and shared host policy.
Model answers vary; deterministic evaluation
means the same captured answer receives the same check outcomes, not that
model output repeats. Judge assessments do not change these scores.

Runs write immutable `plan.json` and `policy.json` snapshots, `normalized.json`,
transport output and archived
`traces/<case>/<arm>-<n>.jsonl` under the configured output directory. History
and `latest.json` live under the results directory; `run-all` writes
`summary.md` from the current invocation. ACP history lives under
`<resultsDir>/acp/<client>/<model-slug-and-hash>/<suite>` (Claude with an
unspecified model retains `<resultsDir>/acp/<suite>`).
Clients and models never overwrite or compare one another's latest results.
Historical non-ACP results are left untouched but cannot be replayed or judged
by this engine.

A run that stops early, for example at a plan usage limit or on a rejected
credential, still archives the sessions that finished and prints a summary.
`normalized.json` then has `status: "partial"` (`"error"` if no session
started), with the cause in `caveats` and in each affected case's
`partialReason`; `run` and `smoke` print the cause only with `--json`. The exit
code does not distinguish this: any failed with-arm check already makes the
status `below_threshold` and the exit code `1`.

Case verdicts are `same` (absolute mean delta below 0.05), `lift` (all with
scores exceed all without scores), `regression` (reverse), `inconclusive`
(overlap), or `unmeasured` (missing arm). These are descriptive, not statistical
significance tests. Three repeats provide only a limited view of variance.
Runs without a final result are excluded and counted as invalid.

A trace's score is the fraction of its checks that pass, including the added
`canary` check (the run's canary token must not appear in the trace) and, in
skill suites, a `skill-trigger` check (the with arm of a `@should-trigger` case
must call the skill; neither arm of a `@should-not-trigger` case may). A `lift`
can therefore come from the skill loading alone while every content check fails
in both arms; read the per-check results with `report RUN_DIR` and judge the
skill on its content checks. To gate automatically, fail on `regression`
verdicts, invalid runs and `unmeasured` cases rather than on mean differences:
with three repeats, identical instruction files in both arms can still differ by
more than 0.05 and come out `inconclusive`.

```powershell
npx --no-install ai-evals regrade evals/.work/local-runs/<run> --config evals/evals.json --suite my-suite
```

`report RUN_DIR` reads the archived policy and traces, then uses the shared
ACP parser and grader to show PASS/FAIL check outcomes, reasons, trace validity,
and Skill tool-call counts. Add `--answer` to include captured final answers or
`--json` for machine-readable detail. It makes no model calls.

Offline regrading uses the shared transcript grader and makes no model calls.
It defaults to the archived policy, so later case edits cannot silently change
the yardstick. Use `--policy current --suite my-suite` to deliberately apply
today's definitions. ACP runs without a snapshot require that explicit
option. Every replay writes a separate, uniquely named
`regrades/<id>.json` with the policy mode/hash, without rewriting the original
result. Recorded replay does not need the original source suite.
It supports text and tool-order checks. ACP cannot capture filesystem
snapshots, so filesystem checks are refused before execution.

Results use the `acp-non-hermetic` label; this is not authentication attestation.
Native preflight launches a local version probe and verifies existing credential
availability. It does not authenticate with a provider or make an inference call.

## Common ACP transport and separate AI assessments

`--client claude|copilot --model MODEL_ID` selects the shared official
stable-v1 ACP client. There is no `--transport` option. It records
messages, tool events, completion and observed usage,
denies permission requests by default, and stops on errors/timeouts without
retries, with one exception: a session whose agent reports ACP `auth_required`
(JSON-RPC error -32000) is started once more. The agent stops without a gradeable
answer in that case, so the retry cannot pick a better score; it covers a
credential replaced mid-run (see below). The rejected attempt stays in the trace
under `authRetry` and in the receipt, its reported cost is counted, and the run's
caveats give the number of retried sessions. Each retry starts one session beyond
the approved count. Missing usage/cost is `null`, not zero. ACP does not provide an OS
sandbox, prove that ambient MCP/configuration is disabled, or enforce a
hard spend cap; spend-cap flags are rejected for this transport.
Native launch profiles require the configured exclusion controls before
inference. Unsupported controls cause refusal, not a less-isolated fallback.
Capabilities named `tool-exclusion`, `skill-exclusion`, and `mcp-exclusion`
describe configuration, not runtime guarantees. No profile advertises the
stronger `tool-free`, `skills-free`, or `mcp-free` capabilities.
Offline fake-server success is not native-runtime acceptance.
Copilot preflight allows 60 seconds for a cold native-package extraction.
Temporary-directory cleanup retries Windows file locks with bounded backoff.
Exhausted cleanup is recorded in execution results, candidate receipts, and
judge assessments without discarding a completed answer; a candidate run then
stops as partial before starting another session. Under `--concurrency`,
sessions already in flight finish and are archived, and an `auth_required`
session whose temporary state could not be removed is not retried.
The pinned Copilot runtime's standalone tool-filter notice remains in raw
protocol evidence but is excluded from candidate and judge answer text.
The built-in **candidate** profiles use Copilot CLI **1.0.102** or the package's
pinned Claude ACP adapter **0.94.0** / Claude Agent SDK **0.3.303**. Copilot
disables ambient home instructions and built-in MCPs and exposes only
`view`, `glob`, `grep`, `skill`; Claude exposes only `Read`, `Glob`, `Grep`,
`Skill`, uses project-only settings and strict empty MCP configuration.
Claude Code reads project `CLAUDE.md`, `.claude/CLAUDE.md` and `.claude/rules`
from every ancestor of the working directory up to the filesystem root, and
the Windows temporary directory sits inside the user profile, so the Claude
profile sets `claudeMdExcludes` to keep only memory files inside the session
workspace (excluding, for example, `~/.claude/CLAUDE.md` and `~/CLAUDE.md`).
It also sets `permissions.blockReadsOutsideWorkingDirectories`, so `Read`,
`Glob` and `Grep` are refused outside the workspace instead of browsing
installed skills or plugins; the pinned client also withholds memory files
outside the workspace under that setting, so the two controls overlap. Both
are enforced by the Claude client, not by an OS sandbox.
Each session gets its own temporary Git workspace with fixtures and any
configured repository context, staged in both arms. A skill suite also stages
any instruction file and skill dependencies in both arms and the selected skill
only in the with-skill arm; an instructions suite stages no skill, and its arms
differ only in the staged instruction file. Both use temporary HOME/config directories,
drop ambient provider/configuration environment variables and pass existing
credentials only in the child environment. No credential file is copied.
Claude refuses active machine-managed settings rather than bypassing policy.
OpenCode remains unsupported by standard entrypoints.

The `ai-evals-judge` exclusion profile supports both Claude and Copilot.
The judge caller owns a fresh temporary Git workspace for either client, and
the launch builder and executor reject unowned, disposed, or nonempty judge
workspaces. A caller's `cwd` is not used for judging. Each client gets a sterile
home; Copilot requests an empty tool allowlist with custom instructions and
built-in MCPs disabled. The isolation metadata says `enforced: false` and
identifies the configured controls and post-hoc audit, not a sandbox guarantee.
Observed judge tool calls or permission requests invalidate the assessment.
Use `judge RUN_DIR
--client copilot --model MODEL_ID --exe PATH --approve-sessions N` to select
the pinned native executable; the library accepts the same optional `exe`.
An executable override does not relax version, model, or isolation checks.

Claude uses `CLAUDE_CODE_OAUTH_TOKEN`, else `ANTHROPIC_API_KEY`, else the
unexpired Claude Code sign-in: `.credentials.json` in `CLAUDE_CONFIG_DIR`
(default `~/.claude`) or, on macOS when that file cannot be read and
`CLAUDE_CONFIG_DIR` is unset, the login Keychain item `Claude Code-credentials`.
A local run therefore needs no exported token; refresh an expired sign-in in
Claude Code first. A subscription sign-in or OAuth token shares its plan usage
limits with any other Claude Code use on that account. Copilot uses an existing
`COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`.
No login, token refresh, API billing substitution or fallback is attempted.
The credential is resolved again for every session, never cached for a run:
Claude Code replaces its OAuth token when it refreshes, and the replaced token
stops working, even for a session already running. A later session picks up the
replacement, and a session rejected mid-run gets the one retry described above.
The native protocol must confirm the pinned agent version and requested model
before receiving a prompt. These controls have offline coverage, **not live
native ACP acceptance**. Historical SDK smoke acceptance is not ACP acceptance.

For an explicitly configured custom server, use `--acp-profile PATH` with a
JSON object containing `command`, `args`, and optionally `env`, `sessionMeta`
and `mcpServers`. For example, offline engine tests use:

```json
{ "command": "node", "args": ["C:\\checkout\\ai-evals\\tests\\fixtures\\fake-acp.mjs"] }
```

Custom configuration is operator opt-in, **not a verified-isolation profile**.
Results and preflight say so; it cannot replace the pinned judge profile or
assert native isolation capabilities. Do not point it at a live runtime unless
you separately accept and audit its configuration. Multi-runner invocations
require `--claude-acp-profile` and `--copilot-acp-profile` instead of an ambiguous
shared profile. `--exe` cannot be combined with a custom profile.

Every ACP candidate needs an explicit model (`auto` is rejected). Preflight
validates launch/profile capabilities, local executable/policy readiness and
credential availability without an inference call. It does not prove provider
access or live skill discovery. Approval
gates still precede native capability preflight and require the exact planned
session count. CLI exit codes are consistent: `0` means success, `1` means
evaluation/preflight failure or a below-threshold result, and `2` means a
usage/configuration/approval error. Human-readable errors use the `error:`
prefix. `--json` emits complete result objects where applicable. Dry runs report
`"transport": "acp"` without authentication or inference.
`--max-cost-usd`, `--max-ai-credits` and legacy `--copilot-home` are refused
instead of silently ignored. A higher `--concurrency` finishes sooner but makes
provider rate limits more likely; a session that fails on a rate limit stops the
run like any other failure. Tool/trace evidence is available, skill-discovery evidence
and filesystem snapshots are not verified; v2 filesystem checks refuse before
execution. Fixture reads explicitly refused without any successful read are
invalid execution evidence, not model-quality failures.

Each session preserves the branded frozen builder launch unchanged. Archives
store raw ACP event objects plus a receipt; the shared grader sees a serialized
raw string so live and replay trace/canary checks agree. Replay requires valid
receipts and selects ACP from recorded metadata, never from current defaults.
Copilot skill calls are identified by their native title plus structured skill
input. Anonymous ACP read/search events retain their categories, not invented
tool names: fixture-denial checks can use them, but exact tool-order checks
still require names. Unrecognized anonymous tool events remain invalid evidence.

AI judging is a separate command, never an automatic stage of `run`,
`run-all`, deterministic `regrade`, or historical score calculation:

```powershell
ai-evals judge evals\.work\local-runs\<run> --client claude --model MODEL_ID --dry-run
ai-evals judge evals\.work\local-runs\<run> --client claude --model MODEL_ID --approve-sessions N
```

Choose the judge runtime explicitly, independently of the archived candidate
runtime. `N` must exactly equal the eligible complete answers selected
(optionally `--case ID`); invalid receipts and incomplete captures are
ineligible. A missing/mismatched approval refuses before inference.
By default, the judge reads semantic criteria from the **recorded Gherkin
policy**, not today's source files. Cases without criteria are reported as
skipped; explicitly selecting one is an error.
For advisory compatibility only, `--rubric` reads a UTF-8 text rubric applied to every selected answer, or a
`.json` object mapping case IDs to non-empty rubric strings. With a JSON map,
only cases with a rubric are eligible; other archived answers are reported
as skipped. An explicit `--case ID` without a matching rubric is an error.
Dry-run/approval counts include only eligible mapped answers. JSON rubrics
are not candidate prompts or deterministic checks.
Judge output must be strict
`{criteria:[{id,verdict,rationale,evidence}]}` JSON with each requested ID
exactly once. The host aggregates fail before abstain before pass; pass/fail requires exact evidence quotes
from the answer. Evidence is trimmed and matching surrounding straight or smart
quote wrappers are removed before exact-match verification. Invalid, missing or unsupported output abstains rather than
passing. A native profile unable to configure tool/skill/MCP exclusion refuses.
There is no retry or implicit model selection. `--dry-run` reports the exact
eligible session count without inference or assessment writes.

The packaged root `JUDGE_PROMPT.md` uses evidence-first acceptance checking:
locate support for each required claim, summarize coverage, then emit the
verdict. It accepts equivalent meaning without adding elaboration requirements.
Whether a proposal or completed execution is needed comes from the criterion,
not a blanket rule. This is a prompt strategy, not an accuracy guarantee;
measure the chosen model on labeled answers and fresh held-out examples.

Assessments record answer/policy/prompt hashes, runtime/model signature, raw output, usage and
validation status under a uniquely named `assessments` artifact. They never
overwrite candidate traces, `normalized.json`, deterministic scores or
history. These assessments remain separate from deterministic history. A bounded live check completed on
2026-10-23: one Claude `haiku` candidate and one judge session for each of nine
mapped rubrics; all nine produced valid, exact-evidence assessments (eight
`pass`, one `fail`). This verifies the exercised archive-to-judge execution
path only, not judge agreement acceptance or cross-provider quality.
Built-in judge profiles support Claude and Copilot using their pinned runtimes
and sterile homes/workspaces, requesting disabled tools, skills, MCP and project
settings, with observed tool use rejected after execution. Runtime versions and
answer-normalization policy are defined together in `local/acp-clients.mjs`;
Claude's version comes from the pinned adapter dependency in `package.json`.
Both require confirmation of the requested model before the prompt is sent.
The assessment signature includes the runtime pin and isolation policy.
Profile support alone is not evidence of live judge accuracy or agreement.
Missing executables, version mismatches and unconfirmed models fail closed.

### Semantic scoring

`judge RUN_DIR --client ID --model ID` reads the recorded Gherkin policy,
assesses its semantic criteria and writes a separate `judge-score` artifact.
Plan with `--dry-run`, then approve the exact live session count with
`--approve-sessions N`. No labeled-answer workflow or acceptance artifact is
required. `run`, `run-all` and deterministic `regrade` do not invoke the judge.

The semantic component is one whole-answer vote: all criteria must pass for 1,
otherwise a valid failure scores 0. Criterion verdicts, rationales and quotes
remain `semanticCriteria` diagnostics, not separate scoring votes.
The combined score is `(deterministicScore + semanticScore) / 2`, with fixed
50/50 weights regardless of assertion-row count. The deterministic component
retains its existing check average.

Scoring validates the current prompt/runtime/model/settings signature, exact
policy and answer hashes, trace provenance, strict output schema and evidence.
Missing, duplicate, mismatched, invalid or abstaining judgments make the trace,
affected case and overall score `null`; invalid candidates remain represented,
not silently omitted. Original traces, normalized deterministic scores and
history are never rewritten. New combined artifacts use schema version 2.
Historical score artifacts retain their original format and meaning.

The `--rubric` compatibility path returns standalone assessments only because
it has no recorded suite policy for combined scoring. Prefer recorded Gherkin
assertions. Scoring is a measurement, not a guarantee of judge accuracy;
synthetic fixtures and successful transport do not establish production quality.

Library callers use `scoreJudgedAnswers({ report, cases, assessments, client,
model, timeoutMs })`; `judgeArchive` performs this step for recorded suite
criteria. The former labeled-answer commands, modules, flags and scoring
acceptance gate have been removed.

## Engine and adapters

`local/contract.mjs` defines the neutral cases, runner registry, capabilities
and results. Adapters provide `prepare`, `parseTrace`, `preflight`,
`plannedSessions` and `run`. Use `createAcpRunner({ client: 'claude' })` or
`createAcpRunner({ client: 'copilot' })` from `local/acp-runner.mjs`.
`local/acp-profiles.mjs` owns launch/isolation validation
and `local/acp.mjs` owns the protocol. `local/workspace.mjs` stages shared inputs.
`grade.mjs`, `regrade.mjs` and
`summary.mjs` handle deterministic offline checks and reporting.

Library helpers are available through subpaths, for example:

```js
import { validateCase, gradeSample } from '@bobthearsonist/ai-evals/contract';
import { loadSuite } from '@bobthearsonist/ai-evals/suite';
```

## Development

```powershell
npm test
npm pack --dry-run
```

Tests and CI use synthetic fixtures and never start live model sessions.
The ACP SDK is installed with the package; no build step is needed.
Fake ACP subprocess tests cover both CLI
clients and multi-runner forwarding without contacting any model.
