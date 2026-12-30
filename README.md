# pi-herdr-crew

Run pi subagents as a crew of visible Herdr tabs. Each member answers through a
markdown file, not through the terminal.

## Why

A member answer must not enter the parent context whole.

`herdr agent read` returns the raw terminal, which carries the startup banner,
the skill list, the extension list, and the token bar. Reading the child session
file instead removes that noise, but it does not bound the size: a verbose member
still dumps its whole answer into the parent.

The file protocol bounds it. The parent writes a brief, the member writes a result
file, and the member replies with one summary line.

Measured on one audit of this repository, where the member produced 12283 bytes:

| Read path | Bytes the parent consumes |
|---|---|
| `herdr agent read` | 12283 plus terminal noise |
| child session JSONL | 12283 |
| file protocol | 124 plus a section list |

## Split of duty

- Herdr owns the process, the pane, and the lifecycle state.
- A markdown file owns the payload.
- The child session JSONL owns the trace and the fallback reply.

The extension reads a terminal in one case only: a startup or approval dialog.
Such a dialog exists on screen and never in a file.

## Prerequisites

Two things, both required.

1. Run pi inside a Herdr pane, so `HERDR_ENV=1`.
2. Install the Herdr pi integration once per machine:

```bash
herdr integration install pi
herdr integration status | head -1   # expect: pi: current
```

That command writes `~/.pi/agent/extensions/herdr-agent-state.ts`. The extension
reports two facts to Herdr over the pane socket:

| Report | Value |
|---|---|
| `pane.report_agent_session` | the absolute path of the pane's session JSONL |
| `pane.report_agent` | the agent state: `working`, `blocked`, or `idle` |

The crew tool needs both:

- `open` reads the session path from `herdr agent start`. Without the integration
  it reports no session file, and `open` fails.
- `ask`, `collect`, `result`, and `trace` read that session file.
- `status` and the blocked-dialog check read the agent state.

Rerun the install command when `herdr integration status` reports `outdated`. A
Herdr upgrade can raise the integration version.

## Install

```bash
pi install git:github.com/geniusgordon/pi-herdr-crew
```

Try it for one run, with no change to your settings:

```bash
pi -e git:github.com/geniusgordon/pi-herdr-crew
```

Install for one project instead of every project:

```bash
pi install -l git:github.com/geniusgordon/pi-herdr-crew
```

Remove it:

```bash
pi remove git:github.com/geniusgordon/pi-herdr-crew
```

A local checkout installs from its path:

```bash
pi install /path/to/pi-herdr-crew
```

## Plan and execute with fresh members

The [orchestrate skill](skills/orchestrate/SKILL.md) runs on explicit request.
Install the package, not just the extension file. Inspect the [worker](examples/roles/worker.md)
and [reviewer](examples/roles/reviewer.md) examples. To opt in, copy them from
the package root without replacing existing roles:

```sh
set -e
mkdir -p ~/.pi/agent/crew/roles
cp -n examples/roles/worker.md examples/roles/reviewer.md ~/.pi/agent/crew/roles/
```

Check existing files for matching tools, compatible prompts and no skill preloads.
Use `/reload` and ask Pi to call `crew action=roles`. Resolve any conflicts first.

```
/skill:orchestrate plan Add a CSV export. Write docs/export.md.
```

Review the plan. In a separate request, name the approved revision and limits:

```
/skill:orchestrate execute docs/export.md as just approved, unit A. Allow one worker and one reviewer. No corrections or commits.
```

The main Pi keeps decisions and checks the result. Each worker gets a worktree.
A fresh reviewer reads the exact diff and new files in that worktree.
The [dispatch guide](skills/orchestrate/references/dispatch.md) also works with other parent workflows.
This is a prompt workflow, not a runtime permission gate. Worktrees do not confine shell access.

### Optional: use a gstack plan or workflow

Choose one execution owner. Neither package needs to import the other.

- **Plan only:** run `/skill:gstack-plan` with your goal. Review the Markdown
  plan, then explicitly authorize `/skill:orchestrate execute` with its absolute
  path, revision, units, and call limits. No gstack skill runs inside a role.
- **Full gstack workflow:** invoke `/skill:gstack-execute-plan` instead of
  `/skill:orchestrate`. Supply the approved scope and limits. Ask the main Pi
  to use fresh crew workers and reviewers via the absolute path to
  `skills/orchestrate/references/dispatch.md` in this package. Require it to
  stop rather than substitute main-session edits when delegation is unavailable.
  Keep the Verify Result and Review contracts with that gstack installation.
  Resolve them from the active workflow and pass the relevant absolute paths
  to members. Preserve the test-design reference when tests change. The main
  Pi owns verification, finding disposition and any authorized local commits.

A plan or reference grants no permissions. Do not preload an execution workflow
in a worker. If a required contract is missing, stop before edits.

### Manual integration checks

Use disposable Git repositories, authorized session limits and a current Herdr
integration. Record session IDs, observed tools, worktree paths, checks and
reviewed revisions. Do not infer acceptance from a completion notification.

| Scenario | Expected observation |
| --- | --- |
| Standalone, no gstack | Planning stops without dispatch. Approved execution creates distinct worker and reviewer sessions. |
| External Markdown plan | Only the approved unit changes. The reviewer receives the diff and all new files. |
| External execution owner | One parent resolves contracts, verifies the work and obtains independent review before commit. |
| Required gstack reference absent | The gstack owner stops before any product edit. Confirm unchanged files. Standalone execution still works without that reference. |
| Budget exhausted during a unit | Preserve changes and evidence. Report pending acceptance. No commit or next unit. |
| Correction authorized | The parent applies an exact fix, or a fresh worker receives the verified prior changes. A new reviewer checks the corrected revision. |
| Index or worktree changes after review | Acceptance stops until affected checks and review cover the new state. |

## The `crew` tool

One tool, twelve actions.

| Action | What it does |
|---|---|
| `batch` | Declare the fixed required members before dispatch; return a batch ID |
| `batch_cancel` | Cancel the barrier without closing its children |
| `open` | Create a tab or worktree, start an agent, and dispatch an optional first task |
| `roles` | List role presets available to `open` |
| `adopt` | Transfer a live member to this Pi session after confirmation |
| `ask` | Write a brief and dispatch a task to an open member |
| `collect` | Return a settled result and close its pane; `retain=true` keeps it open |
| `result` | Return a small result in full, list the sections of a large one, or return one named section |
| `status` | One line per member with live Herdr state |
| `trace` | Show the member's tool calls and messages |
| `keys` | Send logical keys such as `esc` or `ctrl+c` |
| `close` | Close the tab, or remove the worktree |

### One-task member

Dispatch one task, wait for the notification, then collect:

```
crew action=open    member=review-api task_id="error-audit" task="Read src/index.ts and audit every unhandled error path."
crew action=collect member=review-api
crew action=result  task_id="error-audit" section="No timeout"
```

`open` and `ask` return after dispatch. A session-scoped supervisor watches the
child transcript. It sends a small follow-up message when the task finishes,
blocks, or loses its pane. The message wakes an idle main agent.

Pass `deadline_seconds` on `open` or `ask` to bound the wait:

```
crew action=open member=review-api deadline_seconds=1500 task="Audit src/index.ts."
```

Crew checks the task after that time. If it is still unsettled, the main agent
receives one reminder with the observed state. If Herdr cannot report the state,
crew retries and reminds at the first check that ends 30 seconds or more after
the deadline. The reminder does not stop the member, settle a batch slot, or replace the later completion message. A task that already settled sends
only its completion. The deadline survives a parent reload. A blocked task already
requested attention, so its reminder waits until the member works again.

`result` without a section returns the full text up to `max_bytes` (default 12000).
A larger result returns its section list instead.

`collect` never waits. Call it after the completion notification. It prepares
and validates the result, clears the pending task, and closes the pane by default.
Use `retain=true` to keep the member open. Read results after closure with
`task_id`, not `member`. Automatic closure preserves worktrees and branches.
If pane closure fails, collection still succeeds and reports the cleanup error.
Pending, blocked, and missing-result tasks keep their panes. An inline task with
no assistant text stays open for trace inspection.

### Parallel research, one answer

Declare every required member before dispatch. Pass the returned `batch_id` to
those tasks:

```text
crew action=batch expected_members=["api","tests"]
crew action=open member=api batch_id=<returned-id> task="Audit the API."
crew action=open member=tests batch_id=<returned-id> task="Audit the tests."
# Yield. One aggregate settled event identifies completed and failed tasks.
crew action=collect member=api
crew action=collect member=tests
```

Individual grouped completions do not wake the parent. Blocked or lost members
still request attention. When every required slot terminates, the batch sends
one completion event. `all_done` means every task technically completed, not
that every research result reports success. The parent reads the result sections
and delivers one combined answer.

A batch has one task per member. A task must use its declared member name.
Ungrouped tasks retain their individual notifications. `Promise.all` of `open`
calls waits for dispatch, not member completion.

Use `crew action=status batch_id=<id>` for recovery or requested progress.
It shows awaiting dispatch, interrupted preparation, uncertain dispatch, and
terminal outcomes. It is not a polling instruction. Resume undispatched slots
or cancel the barrier explicitly:

```text
crew action=batch_cancel batch_id=<id>
```

Cancellation keeps children and result files intact. Ordinary child notifications
resume, including results that completed silently before cancellation. A settled
batch notification already submitted to Pi cannot be withdrawn.

Batch state follows the active parent branch and survives reload. A child
transferred to another parent leaves the original batch with an ownership-loss
outcome. Normal execution submits one aggregate event. Crash recovery can repeat
an event whose queued delivery did not reach the session log; event IDs remain
stable. Exactly-once delivery across process crashes is not guaranteed.

The tool description contains the API and collection instructions. A global
`AGENTS.md` rule can specify combined answer delivery without duplicating the API.

### Reusable member

Use the explicit actions when one member must receive more than one task:

```
crew action=open    member=review-api task_id="error-audit" task="Read src/index.ts and audit every unhandled error path."
crew action=collect member=review-api retain=true
crew action=result  member=review-api section="No timeout"
crew action=ask     member=review-api task_id="follow-up" task="Check the proposed correction."
crew action=collect member=review-api
```

Retain a member only for reuse, correction, or user takeover. Collect each task
before the next dispatch. The final collection closes its pane unless retained.
Use `close` for explicit cleanup of a retained member.

### Control built-in MCP

```
crew action=open member=review-local role=reviewer mcp=false task="Review the supplied snapshot."
```

Only Pi `open` accepts `mcp`. Set `mcp=false` to pass `--no-mcp` to the child.
This disables Pi's built-in MCP connections and tools, independently of
`trust`, role tools and model choice. Use a child Pi version that lists
`--no-mcp` in `pi --help` (verified on 1.12.0). Do not rely on older versions
that ignore unknown flags.

Omit `mcp` or set it to `true` to use the child's normal settings. This does
not force a server on or inherit the parent's CLI flags. Open a new member
to change the selection. This switch cannot block independent extensions
or shell commands from connecting to a network.

### Select a startup model

```
crew action=open member=inspect-api role=reviewer model="connexmatrix-gpt/gpt-6.2-sol" task="Inspect the API."
```

Use an exact, case-sensitive `provider/model` from `pi --list-models`.
Use letters, digits, dots, underscores and hyphens. Start each slash-separated
segment with a letter, digit or underscore. Model segments may also use `@`,
including an initial `@` such as `@cf`. Omit patterns and thinking suffixes.
Only Pi `open` accepts `model`. Without it, Pi selects its usual default.

Crew passes the provider and the full model reference. After Pi runs the
`session_start` handlers, the child confirms the selected catalog entry and
session at resource discovery. An unknown model, mismatch or
missing confirmation fails startup. This checks the initial selection, not
credentials, provider availability or later model switches. Use a fresh
`open`, not `ask`, to select a different model.

### Role presets

Put reusable Pi member instructions in a role file:

```text
~/.pi/agent/crew/roles/reviewer.md       # global
.pi/crew/roles/reviewer.md               # project, loaded only with trust=true
```

A trusted project role overrides a global role with the same `name`.

```markdown
---
name: worker
description: Implement one bounded change
tools: read,bash,edit,write,grep,find,ls
---

Implement the assigned change. Run the relevant checks.
```

List roles, then open a member with one:

```
crew action=roles
crew action=open member=worker-api role=worker task="Implement the API change."
```

The Markdown body is appended to the Pi system prompt. `tools` sets the Pi
`--tools` list. It is not a sandbox. Pi can retain MCP access through codemode
or tool search if enabled. Neither example includes those tools.
`skills` is an optional, ordered, comma-separated list of Pi skills.
Crew submits each `/skill:<name>` command in order before every task prompt.
Each skill command uses a separate Pi turn because Herdr accepts one prompt per call.
The final task still uses `brief.md` as its source of truth.
Role presets currently support Pi members only.
Project roles require `trust=true`, like other project-local Pi resources.

The global `reviewer` role does not load `code-review`. That skill starts child
agents, but the reviewer role keeps a read-only `read,grep,find,ls` allowlist.

### Read-only member
```
crew action=open    member=review-api role=reviewer task_id="error-audit" task="Read src/index.ts and audit every unhandled error path."
crew action=collect member=review-api
crew action=result  task_id="error-audit" section="No timeout"
```

`open` accepts every `ask` field: `task`, `task_id`, `context`, `inline`, and
`deadline_seconds`.
A `task` on `open` runs as the member's first task, so one call replaces `open`
then `ask`. Use `ask` for a second or later task on that member.

Startup costs a few seconds before dispatch. After dispatch, the tool returns at
once and the supervisor owns completion detection.

`open` creates a full-width tab, so the caller keeps its current pane size.
Focus stays in the calling tab.

The tab lands in the workspace that owns the member's repository, not in the
caller's workspace. A directory with no open workspace uses the caller's
workspace instead.

## The file protocol

One directory per task, in the orchestrator's working directory:

```
<your cwd>/.pi/crew/<task_id>/brief.md      turn 1, written by the orchestrator
<your cwd>/.pi/crew/<task_id>/result.md     turn 1, written by the member
<your cwd>/.pi/crew/<task_id>/brief-2.md    turn 2
<your cwd>/.pi/crew/<task_id>/result-2.md   turn 2
```

The orchestrator's directory owns these files, not the member's. A worktree
member runs in a directory that `close` removes, so a result stored there dies
with it. The member therefore receives absolute paths.

Two kinds of file, two places:

| Kind | Example | Location |
|---|---|---|
| Result | `result.md` | orchestrator cwd, survives close |
| Work product | `FIX.ts`, a patch | member cwd, committed with the code |

`task_id` defaults to the member name. Pass it when one member runs several
tasks. A task outlives its member, so `result` accepts a `task_id` with no
member name:

```
crew action=result task_id="error-audit"
```

The extension writes `.pi/crew/.gitignore` on first use. It ignores task files
and keeps `.pi/crew/roles/**` available to Git.

The brief fixes the contract: write the answer to the result file, reply with one
line starting DONE or BLOCKED, and never paste the answer into the reply.

Pass `inline=true` to skip the file for a one-line answer, where a file costs
more than it saves.

A member that ignores the brief still answers. The extension falls back to its
reply instead of losing the work.

### Writing member, isolated worktree

One directory tolerates one writer. Two writers in one directory destroy each
other's edits. Give each writing member its own worktree:

```
crew action=open    member=fix-auth worktree=true task="..."
crew action=collect member=fix-auth retain=true
# Commit or copy the code before explicit worktree removal.
crew action=close   member=fix-auth
```

`worktree=true` runs `herdr worktree create`, which adds a real git worktree and
opens a new workspace on it. The branch defaults to `crew/<name>`. Pass `branch`
and `base` to override.

Herdr has no parent workspace field. It groups a worktree workspace under the
source repository instead, through `source_workspace_id` from `worktree list`.
The extension passes that value, so the member workspace lands beside its parent
repository rather than at the end of the workspace list. A repository with no
open workspace has no such id, so the extension falls back to `--cwd`.

Default collection closes the pane but leaves the worktree and branch intact.
Herdr closes a workspace with its last pane, so Herdr can no longer remove that
worktree by workspace ID. `collect` prints the exact `git worktree remove` and
`git branch -d` command. Run it after the code is safe. A member opened by an
older version has no recorded source path, so run both commands from its source
repository yourself. Git refuses to remove a
dirty worktree or an unmerged branch. Use `retain=true` if you need the member to commit or correct its work.

Explicit `close` refuses a dirty worktree and keeps the member open, so
uncommitted work survives. Pass `force=true` to discard it. Herdr removes the
worktree but never deletes the branch.

## Behavior that matters

**A member starts with an empty conversation.** It cannot see the parent session.
Put every needed fact in the task text.

**A member outlives its parent.** A new or reloaded parent reconnects live
members owned by the same Pi session. The ownership record uses the child
session path to reject a different agent with the same name.

**Ownership is isolated by Pi session.** `status` and automatic reconnect ignore
members owned by other sessions. Use `adopt` to transfer a live member after a
confirmation. A generation check lets only one concurrent transfer succeed.

**Notifications follow ownership.** A watcher checks the owner and generation
while it sends a notification. A transfer invalidates the old watcher before it
can send a later notification.

**Member state comes from Herdr, not from a promise.** `idle`, `working`,
`blocked`, `done`, `unknown`. Trust `idle` and `done`. `unknown` does not prove
that a member finished.

**Project trust blocks a child.** A pi child in a new directory stops at the
trust dialog, and a worktree path is always new. The extension passes
`--no-approve`, which ignores project-local `.pi` resources. Pass `trust=true`
to load them with `--approve`.

**`ask` is asynchronous.** It persists the task before dispatch. A supervisor
then watches the child session file and sends a follow-up message to the main
agent when the task state changes:

```
crew action=open member=a task="..."
crew action=open member=b task="..."
# Each completion notification tells the main agent which member to collect.
crew action=collect member=a
crew action=collect member=b
```

The notification contains only the member, task, turn, and state. The result
stays in its file until the main agent calls `collect` or `result`.

**The settle signal is the child session file, not the Herdr lifecycle.**
`agent prompt` returns before the child leaves its settled state, so a lifecycle
wait can observe the old state and return at once. A completed turn appends a
turn summary to the child session file, which is unambiguous.

**A fresh tab pane is not ready at once.** `agent start` then fails with
`agent_pane_busy`. Measured on one machine, the shell needs about one second, so
the extension retries for up to 15 seconds.

**The member child gets `--name`, not `--session-id`.** A fresh session id makes pi
print a warning on every member start. The name shows in the member footer and the
tab title instead, and Herdr reports the session path anyway.

**A blocked member returns a pane tail, not a hang.** `ask` never answers a dialog
by itself. It reports the dialog and stops. Answer it with `keys` after the user
decides.

**The user can take over any open member.** A member is a real pane. Switch to
it and type. Close it only after its result is durable.

## Command

```
/crew         list the open crew
/crew close   close every member, after one confirmation
```

## Files

| Path | Contents |
|---|---|
| `src/index.ts` | The `crew` tool, the `/crew` command, and the actions |
| `src/herdr.ts` | `herdr` CLI wrapper, JSON and text variants |
| `src/protocol.ts` | Brief and result files, task directories, section reads |
| `src/transcript.ts` | Child session JSONL reader |
| `src/registry.ts` | Member bookkeeping, persisted through `pi.appendEntry` |
