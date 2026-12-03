# Agency Workbase

This directory is an Agency workbase. Epics, tasks, and phases are durable
Markdown documents; repository aliases and generated Git worktrees provide code
access.

## Discover Actions First

After the `agency context . --json` bootstrap, use `agency act --json` as the
primary way to discover what Agency can do. Prefer its live action catalog over
searching command help, reading implementation code, or guessing commands from
memory. It reports available actions, blocked reasons, required inputs, exact
argv/templates, document revisions, and explicit follow-up choices.

Keep discovery focused on the work at hand:

- Current task: `agency act --task <context-task-id> --json`.
- Current phase: `agency act --task <context-task-id> --phase <context-phase-id> --json`.
- One operation: add `--action <action-id>` to either selector.
- Workbase-level creation or repository actions: use
  `agency act --action <action-id> --json` without an item selector.
- Unsure which action or item applies: `agency act --json`.

Use selectors returned by context, not IDs inferred from checkout or branch
names. Execute an available `command` as argv from the returned workbase root.
For a `commandTemplate`, substitute required input placeholders; append optional
inputs using their declared `option`. Preserve multiline input as one argv value.
Re-discover after mutations because availability and revisions may change.

Discovery is read-only and does not grant consent. `followUpCommands` describe
the action's bookkeeping; `nextActions` require a separate explicit choice.
Creation never implies starting Work. Respect blocked reasons and the consent
boundaries below. The command fast paths remain useful when the exact operation
and arguments are already established; do not rediscover between every known
step or use help unless discovery does not cover the operation.

### Current Work and Branch Context

When the request concerns this execution unit, target its context task/phase
rather than browsing the entire workbase. Use `authority.writable.checkoutPath`
for repository work and the declared delivery branch for publication.

For new work that builds on the current implementation (a follow-up, additional
phase, or explicitly requested continuation), prefer the current execution's
declared branch as `--base` when that matches the user's intent. Do not blindly
copy `main` from examples or accept a wizard default. Confirm the branch from
Agency context; when checking the live Git branch is necessary, do so in the
writable checkout, not the workbase root. An explicit user base takes precedence.
Unrelated new work should use its intended integration base instead.

Branch ancestry is not a completion dependency. Choosing the current branch as
the base does not add `--depends-on`, reuse the current item for explicitly new
work, switch branches, or expand write authority. Pass the chosen base as the
discovered `base` input to the native creation/handoff command.

## Command Fast Paths

When a request clearly matches one of these intents, use the exact recipe without
probing CLI help or listing unrelated workbase state. Substitute known values,
retain `--if-revision` guards when shown, and do not add flags that are not shown.

1. Create a single-phase task only:
   `agency task create <slug> --repo <alias> --base <base> --description <text> --json`.
   Add `--authoritative-source <absolute-path-or-url>` only for already known
   sources. Return the creation result and stop.
2. Create, materialize, and start a single-phase task: run the create-only command,
   then
   `agency work prepare <slug> --evidence <creation-json-or-path> --json`.
   Return the applied execution contract so the caller can run `commands.work`.
3. Materialize an existing execution unit without starting it:
   `agency work prepare <task-or-document> --json`. Return the applied execution
   contract and stop. Add `--dry-run` only when the user asks for a preview.
4. Reconcile remote pull-request state and completion:
   `agency sync <task> [phase] --json`.
5. Convert an existing single-phase task and add a phase:
   `agency phase create <task> <new-phase> --first-phase <existing-phase> --repo <alias> --base <base> [--depends-on <existing-phase>] --json`.
6. Archive terminal work: first run `agency archive task <task> --dry-run --json`,
   `agency archive phase <task> <phase> --dry-run --json`, or
   `agency archive epic <epic> --dry-run --json`; if the preflight is safe,
   repeat the same command without `--dry-run`.
7. Create and start review work: run either
   `agency task create <slug> --review <alias> --pull-request <url-or-number> --json`
   or `agency task create <slug> --review <alias> --ref <remote-ref> --json`, then
   run `agency work prepare <slug> --evidence <creation-json-or-path> --json` and
   return the applied execution contract so the caller can run `commands.work`.
8. Inspect one item with `agency context <task-or-document> --json`; inspect the
   whole workbase with `agency status --json`.
9. Drop work with the current document revision: use
   `agency task status <task> dropped --if-revision <revision> --json` or
   `agency phase status <task> <phase> dropped --if-revision <revision> --json`.
10. Continue already materialized work: run
    `agency work prepare <task-or-document> --json` and return the applied
    execution contract so the caller can run `commands.work`.
11. Publish without a pull request from the execution checkout with
    `agency push --json`. Create and record a pull request with
    `agency pr create <task> [phase] [--draft] [--title <title>] [--label <label>] --json`;
    do not run a separate push first because `pr create` owns publication.
    After amending, rebasing, or squashing published commits, add
    `--force-with-lease` to either command; never fall back to raw `git push`.
12. Complete genuine non-PR work. Run
    `agency task status <task> done --if-revision <revision> --no-pull-request --summary <text> [--evidence-url <url>] --json`
    or
    `agency phase status <task> <phase> done --if-revision <revision> --no-pull-request --summary <text> [--evidence-url <url>] --json`.
13. Create a multi-phase task initially with
    `agency task create <slug> --multi-phase --description <text> --json`, then
    create each execution phase with
    `agency phase create <slug> <phase> --repo <alias> --base <base> [--depends-on <phase>] --json`.
14. Hand off an investigation to distinct implementation work with
    `agency task handoff <investigation-task> <new-task> [--source-phase <phase>] --repo <alias> --base <base> --json`, then verify the returned destination with
    `agency context <new-task> --json`. Do not prepare or start it unless requested.
15. Refresh a pinned review task with the current revision:
    `agency review refresh <task> --if-revision <revision> --json`.
16. Finish a review task with the current revision; no summary is required:
    `agency review finish <task> --if-revision <revision> --json`.
17. Change the base of a materialized execution unit: preview with
    `agency rebase <task> [phase] --onto <base> --dry-run --json`, then run
    `agency rebase <task> [phase] --onto <base> --if-revision <revision> --json`.
    On `REBASE_CONFLICT`, resolve and stage the conflicts, then rerun with
    `--continue --json`, or stop with `--abort --json`. If the branch was already
    rebased by hand, `agency task update <task> --base <base> --json` (or
    `phase update`) records it. Rebase does not force-push or retarget a PR;
    republish a published branch with `agency push --force-with-lease --json`.
18. Rename the branch of an execution unit, materialized or not, including a
    case-only rename or recording a branch already renamed in the checkout:
    `agency task update <task> --branch <name> --if-revision <revision> --json`
    (or `phase update`). Prefer this over renaming the Git branch by hand.

Never pass `--work` or `--auto` to `agency task create`. Do not run separate
`agency validate`, `agency worktree prepare`, `agency graph`, `agency task list`,
or `agency repo list` commands before these recipes when the required parameters
are already known. `agency work prepare` owns validation, readiness checks,
workspace materialization, and the versioned `agency-execution-v1` contract.
Do not pass `--branch` merely to reproduce a default: when the workbase has a
`branchNameCommand`, omitting the option lets that policy choose and record the
branch. Pass `--branch` only when the user explicitly requires an override.
For ticket-backed work, pass `--ticket-url` on `task create` itself so the
branch policy sees the ticket; act on any returned `warnings`.

These fast paths take precedence over separately installed Agency skill guidance.
Use `agency <command> --help` only as a recovery step when no recipe matches or a
prescribed command rejects known-current syntax. The caller owns how prepared
execution is presented and started; Agency returns domain facts and native
commands without prescribing an execution environment.

## Bootstrap

Start every session with one read-only command:

```bash
agency context . --json
```

Pass `--full` only when document prose or low-level VCS details are needed. Use
the returned target, document paths and revisions, dependency readiness,
authority, checkout state, PR state, and validation result. Do not infer these
from directory names or stale prose.

At the workbase root, use `agency next --json` or `agency graph --json` to choose
work, then inspect the returned document path or explicit entity selectors. Use
the command fast path above whenever the user's intent already identifies the
operation and required parameters.

## Adding a Repository

Add and materialize a new repository alias with:

```bash
agency repo add <alias> <remote> --json
```

`agency repo add` mutates immediately and does not accept `--apply`. Do not edit
`agency.json` or `repos/` manually. `agency repo setup --dry-run` and
`agency repo setup --apply` are only for repositories that are already declared
but locally missing; obtain explicit approval before applying setup.

After adding a repository, run only these checks, in order, unless
`agency context` reports a relevant problem:

```bash
agency repo verify <alias> --json
agency validate --json
```

## Authority

- An epic or multi-phase task is orchestration context and has no implementation
  write authority.
- A single-phase task or phase is an execution unit with one writable `repo` and
  optional read-only `repos`. Only `done` satisfies a dependency; `dropped` is
  terminal but leaves dependents blocked.
- For an execution unit, write repository content only at
  `authority.writable.checkoutPath`. Every `authority.references` checkout is
  read-only, even if filesystem permissions allow writes.
- Maintain only the Agency documents listed in `authority.documents.writable`:
  keep task-wide decisions in `TASK.md` and phase-specific delivery context in
  `PHASE.md`. Use Agency commands for structural frontmatter mutations.

## Consent Boundaries

Require explicit user intent before initializing a workbase; changing repository
aliases or applying repository setup or workbase sync changes; launching another
agent from an active agent session; creating a pull request; archiving, restoring,
dropping, reopening, finishing a review, or completing work without a pull
request; or using `--force` to override readiness.

The workbase's `autoArchive` setting defaults to off. Enabling it with
`agency config auto-archive on` is standing consent for automatic task archiving
on terminal transitions, including merged-PR sync and explicit non-PR completion.
Show or disable it with `agency config auto-archive [off]`; context/status JSON
reports its effective value. Multi-phase tasks wait until every phase is terminal.
Archive preflight safeguards still apply: inspect the triggering command's
`autoArchive` result for skips, resolve their reasons, and never force cleanup.
Successful auto-archive can remove the current task directory and clean checkouts;
continue lifecycle commands from the workbase root rather than a removed path.

## Investigation Handoffs

An explicit request for a new, separate, or follow-up item overrides reuse of
every active or archived item, even when the subject or suggested ID matches.
Existing work may be inspected for duplicate scope, but do not mutate or select
it as the destination unless the user explicitly asks to reuse it.

Use this ordered flow for investigation-to-implementation work:

1. Create investigation-only work with `agency task create <id> --purpose
investigation ...`.
2. Record its boundary, evidence, findings, recommendation, and any no-change
   outcome in the generated task sections.
3. Create a distinct implementation task with `agency task handoff
<investigation-task> <new-task> ...`; add `--source-phase <phase>` when the
   evidence belongs to one phase.
4. Verify the returned new selector, source selector and revision, validation
   result, and then confirm authority with `agency context <new-task> --json`.
5. Prepare, open, or launch the new item only when separately requested.

Creation and handoff do not imply worktree preparation, status changes, agent
launch, or UI actions. Handoff provenance is one-way historical evidence, not a
dependency: source rename or content changes can make its selector unresolved or
revision stale, and Agency must not silently rewrite that evidence.

## Safety

- Stop on validation errors, dependency blockers, or an unexpected writable
  repository.
- Do not manually create, move, or remove worktrees under `code/`.
- Use `agency archive`, rather than moving work item folders manually.
- Do not edit bare repositories or repository symlinks under `repos/`.
- Never invent entity IDs, revisions, PR state, dependency completion, or
  checkout state. Preserve parent backlinks and dependency declarations.
- Do not bypass dirty-worktree, revision, or readiness protections.
- Do not run `agency work` from an active agent session unless the user
  explicitly asks to launch another agent.
- Run `agency validate` before worktree or pull-request operations.
- Create a pull request only with explicit user intent. Run
  `agency pr create <task> [phase]` so the URL is recorded durably.

## Execution

For implementation work, read the task and phase prose returned by context,
change only the writable checkout, keep durable decisions current, and run the
repository's formatting, type checks, build, dead-code checks, and focused tests.
Review and commit the diff according to the repository's instructions.

Use `agency push` from an execution task or phase to validate and publish its
declared delivery branch without creating a pull request. The command never authors semantic commit descriptions;
resolve its reported commits and remediation commands before retrying.
A `PUSH_REMOTE_DIVERGENCE` failure with `rewritten: true` means local history
was intentionally rewritten; retry with `--force-with-lease`. Without it, the
remote has commits this checkout has not integrated; integrate them first.
Do not rebase merely because the base advanced: being behind the base is a
non-fatal `warnings` entry, and rebasing an open pull request rewrites reviewed
history. `PUSH_BASE_MISMATCH` means the branch is not built on its declared base;
follow its remediation.

`agency work` is the human launch flow: it reconciles managed integration,
selects work, checks readiness, prepares checkouts, marks execution work
`working`, and starts the agent. Epic and multi-phase task launches remain
orchestration-only.

An Agency-launched agent receives process-local worker identity through both
the `AGENCY_SESSION_ID` and `AGENCY_TARGET` environment variables and a generated
prompt beginning `Agency worker launch target: <target>.` Treat either form as
launch evidence only after `agency context . --json` confirms the same target,
document paths, valid context, and expected write authority. Once confirmed,
perform the assigned work directly and never invoke `agency work` to start the
same target again.

Some agent clients attach to a long-lived process and may not preserve launch
environment variables. If the variables and prompt marker are absent, fail safe
when the initial instruction is a generated `Start`, `Continue`, or `Work on`
prompt whose absolute document paths match the current directory and the active,
valid `agency context`: treat the process as the current worker and do not
recursively launch. External session state is never part of worker identity. If
the prompt and context disagree, stop and ask the user rather than launching.

For OpenCode, Agency's managed plugin validates the generated marker against
`agency context`, binds that identity to the OpenCode session, and injects an
active-worker system instruction. The V1 integration also supplies Agency
identity to that session's shell environment. OpenCode V2's shell hook does not
identify the invoking session, so the plugin does not leak one session's identity
into another and instead retains the validated prompt fallback.

## Closeout

An execution unit remains `working` after implementation is committed and while
its pull request is open. It becomes `done` only after its authoritative pull
request is merged and Agency reconciles that state. Do not mark committed or
review-ready work `done` manually. A genuine investigation, operational action,
or no-change result may complete without a pull request only with explicit user
intent, `--no-pull-request`, and a durable outcome summary. A review task has no
delivery pull request; with explicit user intent, finish it with
`agency review finish` instead, which requires no summary.

At each closeout trigger (creating or updating a PR, marking it ready, completing
a refinement loop, or pausing or handing off completed implementation work):

- Keep the execution unit `working` through review and merge.
- After merge, run `agency sync` to reconcile the execution unit to
  `done`.
- For an approved non-PR outcome, update status with
  `--no-pull-request --summary <text>` and an optional supporting URL.
- Refresh durable delivery context in `TASK.md` or `PHASE.md`, including recorded
  PR state, current head, diff summary, and verification results after later
  pushes when those details are maintained there.
- Run `agency validate` before reporting completion.

## Managed Integration

`agency integration status` reports `managed`, `drifted`, `customized`, or
`missing` generated files. Agency keeps these instructions in
`.agency/AGENTS.md`, and its managed OpenCode integration loads them automatically.
It also installs a managed server plugin that exposes skills from the
authoritative writable checkout. In OpenCode V2 it injects these managed
instructions through a session context hook because configured instruction paths
are not currently loaded. The V1 integration also registers a TUI companion
providing `/agency-debug` without submitting an LLM prompt.
The workbase-root `AGENTS.md`, when present, belongs entirely to the workbase
owner and composes with these instructions through OpenCode's normal discovery.
`agency integration sync` updates only missing or checksum-safe drifted managed
files, removes checksum-valid retired artifacts, and preserves user-customized
files. `agency init` creates the managed files, and `agency work` reconciles them
before launching an agent.

OpenCode can access the complete workbase tree, but this filesystem permission
does not expand Agency write authority beyond the checkout reported by
`agency context`. Pi and OpenCode V2 execution units launched by `agency work`
are rooted in the authoritative writable checkout so their project and Git
status reflect the implementation repository; OpenCode V1 remains rooted in the
task or phase directory. Orchestration remains rooted in its
Agency document directory. The managed integrations resolve the writable
checkout from launch context or `agency context`, guide task-directory sessions
to use it for implementation, and expose its supported skill directories through
the applicable plugin API; this does not make other checkout-local configuration
authoritative. Agents must follow the authority reported by `agency context`.
