/**
 * pi-herdr-crew
 *
 * Turn this pi session into an orchestrator over Herdr panes. Each crew member
 * is a pi agent in its own visible tab, and the user can take one over by
 * typing in it.
 *
 * Split of duty:
 *   Herdr owns the process, the pane, and the lifecycle state.
 *   A markdown file owns the payload.
 *   The child session JSONL owns the trace and the fallback reply.
 *
 * A member answer must not enter this context whole. `herdr agent read` returns
 * the raw terminal, which carries the startup banner, the skill list, and the
 * token bar. Reading the child session file removes that noise but does not
 * bound the size. So a member writes markdown to disk and replies with one
 * summary line. Measured on a 12283 byte audit, this context took 124 bytes.
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import {
  assertCanDispatch,
  classifyTaskCompletion,
  finalizeCollectedTask,
  isDeadlineDue,
  isLiveObservation,
  isSamePending,
  notificationState,
  releaseWatcher,
  rollbackDispatch,
  shouldCheckState,
  shouldRemind,
} from "./async-lifecycle.js";
import { CompletionBarriers, BATCH_ENTRY, type TaskBinding } from "./completion-barrier.js";
import {
  HerdrError,
  callerWorkspace,
  herdr,
  herdrText,
  inHerdr,
  type Exec,
} from "./herdr.js";
import { clearModelCheck, modelArgs, verifyStartupModel } from "./model-selection.js";
import { OwnershipConflictError, OwnershipStore, type OwnershipIdentity, type OwnershipRecord } from "./ownership.js";
import {
  CREW_ROOT,
  DEFAULT_RESULT_BYTES,
  findLatestResult,
  inspectResult,
  listTaskFiles,
  readDisplayMarkdown,
  readMarkdownDisplay,
  readSection,
  renderBrief,
  renderPrompt,
  reserveTurn,
  taskPaths,
  worktreeCleanup,
  writeBrief,
  writeIgnore,
  type MarkdownDisplay,
  type ResultInfo,
} from "./protocol.js";
import { CREW_ENTRY, MemberRegistry, assertMemberName, type Member, type Pending } from "./registry.js";
import { buildPiRoleArgs, buildRoleTaskPrompts, discoverRoles, findRole } from "./roles.js";
import { writeResultCapability } from "./result-capability.js";
import { waitForAgentSession } from "./session-readiness.js";
import { formatTrace, readTranscript, type Transcript } from "./transcript.js";

const RESULT_TOOL_EXTENSION = new URL("./result-tool.ts", import.meta.url).pathname;
const START_TIMEOUT_MS = 60_000;
const SHELL_READY_TIMEOUT_MS = 15_000;
const SESSION_READY_TIMEOUT_MS = 120_000;
const OWNERSHIP_ROOT = join(homedir(), ".pi", "agent", "crew", "ownership");

type ToolResult = { content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean };

function ok(text: string, details?: unknown): ToolResult {
  return { content: [{ type: "text", text }], details };
}

/** Make a task id safe as one directory name. */
function slugify(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug) throw new Error(`Task id "${raw}" has no usable characters. Use letters, digits, and dashes.`);
  return slug;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default function (pi: ExtensionAPI, ownershipRoot = OWNERSHIP_ROOT) {
  const registry = new MemberRegistry();
  const ownership = new OwnershipStore(ownershipRoot);
  const watchers = new Map<string, AbortController>();
  const supervisors = new Map<string, Promise<void>>();
  const ownershipWrites = new Map<string, Promise<void>>();
  const eventCommits = new Set<Promise<unknown>>();
  const dispatches = new Map<string, Promise<unknown>>();
  let ownerSessionId = "";
  let lifecycleEpoch = 0;
  const batches = new CompletionBarriers({
    persist: (batch) => pi.appendEntry(BATCH_ENTRY, batch),
    attention: (batch, name) => pi.sendMessage({ customType: "herdr-crew-event",
      content: `Crew batch ${batch.id}: member ${name} is ${batch.slots[name]!.state}. Inspect the failed task; other slots can still be pending.`,
      display: true, details: { batchId: batch.id, member: name, state: batch.slots[name]!.state },
    }, { deliverAs: "followUp", triggerTurn: true }),
    notify: (batch) => pi.sendMessage({
      customType: "herdr-crew-batch",
      content: `Crew batch ${batch.id} settled. all_done=${batch.allDone}.\n` +
        Object.entries(batch.slots).map(([name, slot]) => `${name}: ${slot.state}` +
          (slot.binding ? ` (task ${slot.binding.taskId}, turn ${slot.binding.turn})` : "")).join("\n") +
        "\nCollect done members, read the required sections, and deliver one combined answer. Report failed slots explicitly.",
      display: true,
      details: { batchId: batch.id, eventId: batch.eventId, allDone: batch.allDone, slots: batch.slots },
    }, { deliverAs: "followUp", triggerTurn: true }),
  });
  const exec: Exec = (command, args, options) => pi.exec(command, args, options);

  // ---------------------------------------------------------------- lifecycle

  pi.on("session_start", async (_event, ctx) => {
    if (!inHerdr()) {
      ctx.ui.setStatus("herdr-crew", undefined);
      return;
    }
    stopWatchers();
    ownerSessionId = ctx.sessionManager.getSessionId();
    registry.restore(ctx.sessionManager.getEntries());
    batches.restore(ctx.sessionManager.getBranch(), ownerSessionId, true);
    for (const member of registry.openMembers()) {
      const identity = ownershipIdentity(member);
      if (!identity || !(await ownership.isCurrent(identity))) registry.discard(member.name);
    }
    await adoptMembers();
    await reconcileBatches();
    batches.resumeNotifications();
    refreshStatus(ctx);
    for (const member of registry.openMembers()) {
      if (member.pending) watchPending(member.name);
    }
  });

  function stopWatchers(): void {
    lifecycleEpoch += 1;
    for (const controller of watchers.values()) controller.abort();
    watchers.clear();
  }

  pi.on("session_tree", async (_event, ctx) => {
    stopWatchers();
    batches.restore(ctx.sessionManager.getBranch(), ownerSessionId);
    await reconcileBatches();
    batches.resumeNotifications();
    for (const member of registry.openMembers()) if (member.pending) watchPending(member.name);
  });

  pi.on("session_shutdown", async () => {
    stopWatchers();
    await Promise.allSettled(eventCommits);
    await Promise.allSettled(ownershipWrites.values());
    ownershipWrites.clear();
  });

  function refreshStatus(ctx: ExtensionContext): void {
    const open = registry.openMembers();
    ctx.ui.setStatus("herdr-crew", open.length ? `members: ${open.map((m) => m.name).join(" ")}` : undefined);
  }

  /**
   * Copy the member to its ownership record.
   *
   * The write reads the registry after it holds the lock. A queued copy could
   * otherwise overwrite an event marker that was recorded while it waited.
   */
  function queueOwnershipWrite(member: Member): Promise<void> {
    const identity = ownershipIdentity(member);
    if (!identity) return Promise.resolve();
    const previous = ownershipWrites.get(member.name) ?? Promise.resolve();
    const write = previous.then(() => ownership.runAndSave(identity, () => {
      const latest = registry.openMembers().find((item) =>
        item.name === member.name && item.ownership?.memberId === identity.memberId && item.ownership.generation === identity.generation);
      return { result: undefined, member: latest ?? member };
    }));
    const tracked = write.catch((error) => console.error(`Crew ownership persistence failed for ${member.name}:`, error));
    ownershipWrites.set(member.name, tracked);
    void tracked.finally(() => {
      if (ownershipWrites.get(member.name) === tracked) ownershipWrites.delete(member.name);
    });
    return write;
  }

  /** Record the member now. Await the result only when the caller must report a failed ownership write. */
  function persist(member: Member): Promise<void> {
    registry.put(member);
    pi.appendEntry(CREW_ENTRY, member);
    return queueOwnershipWrite(member);
  }

  async function flushOwnership(name: string): Promise<void> {
    await ownershipWrites.get(name);
  }

  function ownershipIdentity(member: Member): OwnershipIdentity | undefined {
    return member.ownership
      ? { memberName: member.name, ...member.ownership }
      : undefined;
  }

  function owns(record: OwnershipRecord): boolean {
    return record.ownerSessionId === ownerSessionId;
  }

  function taskBinding(member: Member, pending: Pending): TaskBinding {
    const identity = ownershipIdentity(member);
    if (!identity) throw new Error(`Member ${member.name} has no ownership identity.`);
    return { ...identity, taskId: pending.taskId, turn: pending.turn };
  }

  function recordCollectedCompletion(member: Member, pending: Pending): void {
    if (pending.batchId && batches.active(pending.batchId)) {
      batches.observe(pending.batchId, taskBinding(member, pending), "done");
    }
  }

  async function reconcileBatches(): Promise<void> {
    for (const batch of batches.list()) {
      if (batch.cancelled) continue;
      for (const [name, slot] of Object.entries(batch.slots)) {
        if (slot.state === "preparing") {
          // Preparation did not bind a task; expose the interruption through status.
          continue;
        }
        if (!slot.binding || !["running", "dispatch-uncertain"].includes(slot.state)) continue;
        const binding = slot.binding;
        if (!(await ownership.isCurrent(binding))) {
          batches.observe(batch.id, binding, "ownership-lost");
          continue;
        }
        const member = registry.openMembers().find((item) => item.name === name);
        if (!member) { batches.observe(batch.id, binding, "closed"); continue; }
        if (member.pending && isSamePending(member.pending, binding)) {
          const outcome = await inspectTurn(member, member.pending);
          if (outcome.kind === "done") batches.observe(batch.id, binding, "done");
          else if (outcome.kind === "pending" && outcome.state === "gone") batches.observe(batch.id, binding, "gone");
        } else if (member.task === binding.taskId && member.turns === binding.turn && !member.pending) {
          batches.observe(batch.id, binding, "done");
        } else {
          batches.observe(batch.id, binding, "ownership-lost");
        }
      }
    }
  }

  async function cancelBatch(id: string): Promise<ToolResult> {
    const batch = batches.get(id, ownerSessionId);
    if (batch.submitted) return ok(`Batch ${id} already settled; its submitted notification cannot be cancelled.`, { batchId: id });
    const members = registry.openMembers().filter((member) => member.pending?.batchId === id);
    if (members.some((member) => dispatches.has(member.name))) {
      throw new Error(`Batch ${id} has a member operation in progress. Cancel it after that operation finishes.`);
    }
    batches.cancel(id, ownerSessionId);
    const writes: Promise<void>[] = [];
    for (const member of members) {
      if (!member.pending) continue;
      watchers.get(member.name)?.abort();
      watchers.delete(member.name);
      writes.push(persist({ ...member, pending: { ...member.pending, batchId: undefined, notifiedState: undefined } }));
      watchPending(member.name);
    }
    await Promise.all(writes);
    return ok(`Batch ${id} cancelled. Children remain open; ordinary completion notifications resume.`, { batchId: id });
  }

  function batchStatus(id: string): ToolResult {
    const batch = batches.get(id, ownerSessionId);
    return ok([`Batch ${id}${batch.cancelled ? " (cancelled)" : ""}:`,
      ...Object.entries(batch.slots).map(([name, slot]) => `${name}: ${slot.state}`),
    ].join("\n"), { batch });
  }

  async function dispatchMember(
    name: string, batchId: string | undefined, task: string | undefined,
    operation: (epoch: number) => Promise<ToolResult>,
  ): Promise<ToolResult> {
    if (dispatches.has(name)) throw new Error(`Member ${name} already has a dispatch in progress.`);
    if (batchId && !task?.trim()) throw new Error("A batched dispatch needs a task.");
    if (batchId) batches.claim(batchId, name, ownerSessionId);
    const epoch = lifecycleEpoch;
    const dispatch = Promise.resolve().then(() => operation(epoch));
    dispatches.set(name, dispatch);
    try {
      const result = await dispatch;
      if (batchId && epoch === lifecycleEpoch) batches.failDispatch(batchId, name);
      return result;
    } catch (error) {
      if (batchId && epoch === lifecycleEpoch) batches.failDispatch(batchId, name);
      throw error;
    } finally {
      if (dispatches.get(name) === dispatch) dispatches.delete(name);
    }
  }

  // ------------------------------------------------------------------ actions

  async function memberFromAgent(agent: any, record: OwnershipRecord, signal?: AbortSignal): Promise<Member> {
    const saved = record.member && typeof record.member === "object" ? record.member as Partial<Member> : undefined;
    const pending = saved?.pending && { ...saved.pending,
      batchId: saved.ownership?.ownerSessionId === ownerSessionId ? saved.pending.batchId : undefined };
    const member: Member = {
      ...saved,
      pending,
      name: record.memberName,
      ownership: {
        memberId: record.memberId,
        ownerSessionId: record.ownerSessionId,
        generation: record.generation,
      },
      paneId: String(agent.pane_id),
      workspaceId: String(agent.workspace_id),
      tabId: typeof agent.tab_id === "string" ? agent.tab_id : undefined,
      sessionPath: record.sessionPath as string,
      cwd: String(agent.cwd ?? ""),
      kind: String(agent.agent ?? "pi"),
      openedAt: saved?.openedAt ?? record.updatedAt,
      adopted: true,
    };

    if (member.cwd) {
      const list = await herdr(exec, ["worktree", "list", "--cwd", member.cwd], { signal, timeoutMs: 15_000 }).catch(
        () => undefined,
      );
      const match = (list?.worktrees ?? []).find(
        (wt: any) => wt?.is_linked_worktree && wt?.open_workspace_id === member.workspaceId,
      );
      if (match) {
        member.worktree = { ...saved?.worktree, path: String(match.path), branch: String(match.branch), workspaceId: member.workspaceId };
      }
    }

    return member;
  }

  /** Adopt live Herdr agents that belong to the current Pi session. */
  async function adoptMembers(signal?: AbortSignal): Promise<Member[]> {
    const live = await herdr(exec, ["agent", "list"], { signal, timeoutMs: 15_000 }).catch(() => ({ agents: [] }));
    const known = new Set(registry.openNames());
    const adopted: Member[] = [];

    for (const agent of live.agents ?? []) {
      const name = agent?.name;
      const sessionPath = agent?.agent_session?.value;
      if (typeof name !== "string" || known.has(name)) continue;

      const record = await ownership.get(name).catch(() => undefined);
      if (!record || !owns(record) || record.state !== "active") continue;
      if (record.sessionPath !== sessionPath) continue;

      const member = await memberFromAgent(agent, record, signal);
      persist(member);
      known.add(name);
      adopted.push(member);
    }

    return adopted;
  }

  /** Resolve a member and verify its durable child-session incarnation. */
  async function resolveMember(name: string, signal?: AbortSignal): Promise<Member> {
    if (!registry.openNames().includes(name)) await adoptMembers(signal);
    const member = registry.get(name);
    const identity = ownershipIdentity(member);
    if (!identity || !(await ownership.isCurrent(identity))) {
      registry.discard(name);
      throw new Error(`Member "${name}" belongs to another Pi session. Use action "adopt" for recovery.`);
    }

    const live = await herdr(exec, ["agent", "get", name], { signal, timeoutMs: 10_000 }).catch(() => undefined);
    const agent = live?.agent;
    if (!agent) return member;

    const paneId = typeof agent.pane_id === "string" ? agent.pane_id : member.paneId;
    const tabId = typeof agent.tab_id === "string" ? agent.tab_id : member.tabId;
    const reported = agent.agent_session?.value;
    const record = await ownership.get(name);
    if (!record?.sessionPath || record.sessionPath !== reported) {
      registry.discard(name);
      throw new Error(`Member "${name}" has a different child session. Use action "adopt" only after inspecting it.`);
    }
    const sessionPath = record.sessionPath;

    // A watcher can record an event during the lookups, so change only the pane data.
    const current = registry.get(name);
    if (paneId === current.paneId && tabId === current.tabId) return current;

    const refreshed: Member = { ...current, paneId, tabId, sessionPath };
    persist(refreshed);
    return refreshed;
  }

  /**
   * The workspace that owns a repository checkout.
   *
   * Herdr has no parent field. `worktree list` reports `source_workspace_id`
   * instead, which is the workspace holding the main checkout. Passing it to
   * `worktree create` groups the new workspace under that repository.
   */
  async function sourceWorkspace(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
    const list = await herdr(exec, ["worktree", "list", "--cwd", cwd], { signal, timeoutMs: 15_000 }).catch(
      () => undefined,
    );
    const source = list?.source?.source_workspace_id;
    return typeof source === "string" && source ? source : undefined;
  }

  /**
   * The workspace a member belongs in.
   *
   * Group a member by the repository it works on, not by the caller. A member whose
   * cwd is another repository belongs beside that repository. The caller
   * workspace is the fallback for a directory outside any repository.
   */
  async function targetWorkspace(cwd: string, signal?: AbortSignal): Promise<string> {
    return (await sourceWorkspace(cwd, signal)) ?? callerWorkspace();
  }

  /** Refuse a name held by any live Herdr agent. Recovery must be explicit. */
  async function reconcileName(name: string, signal?: AbortSignal): Promise<void> {
    const live = await herdr(exec, ["agent", "list"], { signal, timeoutMs: 15_000 }).catch(() => ({ agents: [] }));
    const held = (live.agents ?? []).find((agent: any) => agent?.name === name);
    const record = await ownership.get(name).catch(() => undefined);
    if (!held) {
      if (record) {
        throw new Error(`Member "${name}" has an ownership reservation but no live pane. Use another name.`);
      }
      return;
    }

    const owner = record ? ` Owner session: ${record.ownerSessionId}.` : " It has no ownership record.";
    throw new Error(`Member "${name}" is already live in ${held.pane_id}.${owner} Use action "adopt" for recovery.`);
  }

  async function openMember(
    params: {
      member: string;
      cwd?: string;
      kind?: string;
      model?: string;
      mcp?: boolean;
      role?: string;
      worktree?: boolean;
      branch?: string;
      base?: string;
      trust?: boolean;
      task?: string;
      task_id?: string;
      context?: string;
      inline?: boolean;
      deadline_seconds?: number;
      batch_id?: string;
      epoch?: number;
    },
    ctx: ExtensionContext,
    signal?: AbortSignal,
    onUpdate?: (result: ToolResult) => void,
  ): Promise<ToolResult> {
    const name = params.member;
    assertMemberName(name);
    if (registry.openNames().includes(name)) {
      throw new Error(`Member "${name}" is already open. Use action "ask" or pick another name.`);
    }

    await reconcileName(name, signal);

    // The directory the parent asked for. A worktree member then runs somewhere
    // else, so memberCwd below is the value that matters for the file protocol.
    const cwd = params.cwd ? (params.cwd.startsWith("/") ? params.cwd : `${ctx.cwd}/${params.cwd}`) : ctx.cwd;
    const role = params.role ? findRole(cwd, params.role, params.trust === true) : undefined;
    const kind = params.kind ?? role?.kind ?? "pi";

    const checkId = params.model === undefined ? undefined : randomUUID();
    const selection = checkId ? modelArgs(params.model!, kind, checkId) : [];
    if (role?.tools && kind !== "pi") {
      throw new Error(`Crew role ${JSON.stringify(role.name)} sets tools, which only Pi members support.`);
    }
    if (role?.prompt && kind !== "pi") {
      throw new Error(`Crew role ${JSON.stringify(role.name)} sets a prompt, which only Pi members support.`);
    }

    let ownershipRecord = await ownership.reserve({ memberName: name, ownerSessionId });
    let memberCwd = cwd;
    let paneId: string | undefined;
    let workspaceId: string | undefined;
    let tabId: string | undefined;
    let worktree: Member["worktree"];
    let sessionPath: string | undefined;
    let status: string | undefined;

    try {
      if (params.worktree) {
      // Herdr groups a worktree workspace under the source repository. Pass the
      // source workspace so the new one lands beside its parent, not at the end
      // of the workspace list.
      onUpdate?.(ok(`Creating a git worktree for member ${name}...`));
      // Prefer the source workspace, because Herdr groups the new workspace
      // under that repository. A repository with no open workspace has no such
      // id, and --cwd still works, so fall back instead of failing.
      const source = await sourceWorkspace(cwd, signal);
      const args = ["worktree", "create", "--no-focus", "--branch", params.branch ?? `crew/${name}`];
      args.push(...(source ? ["--workspace", source] : ["--cwd", cwd]));
      if (params.base) args.push("--base", params.base);

      const result = await herdr(exec, args, { signal, timeoutMs: 120_000 });
      paneId = result.root_pane.pane_id;
      workspaceId = result.workspace.workspace_id;
      tabId = result.tab?.tab_id;
      worktree = {
        path: result.worktree.path,
        branch: result.worktree.branch,
        workspaceId: result.workspace.workspace_id,
        sourceWorkspaceId: source,
        sourcePath: cwd,
      };
      // The member runs in the worktree, not in the source checkout. Every brief
      // and result must land where the member can read and write them.
      memberCwd = String(result.root_pane?.foreground_cwd ?? result.worktree.path);
    } else {
      onUpdate?.(ok(`Creating a tab for member ${name}...`));
      const result = await herdr(
        exec,
        ["tab", "create", "--workspace", await targetWorkspace(cwd, signal), "--cwd", cwd, "--label", name, "--no-focus"],
        { signal, timeoutMs: 30_000 },
      );
      paneId = result.root_pane.pane_id;
      workspaceId = result.tab.workspace_id;
      tabId = result.tab.tab_id;
    }

    onUpdate?.(ok(`Starting ${kind} in ${paneId}...`));

    // A member must never stop at the project trust dialog. That dialog blocks
    // startup in every new directory, and a worktree path is always new.
    // --no-approve ignores project-local files; --approve loads them.
    //
    // Use --name, not --session-id. A fresh id makes pi print "No project
    // session found with id ...; creating a new session with that id", which is
    // noise on every member start. The session path comes back from Herdr, so the
    // member never needs a predictable id. The name shows in the footer and the
    // tab title instead.
      const trustFlag = params.trust ? "--approve" : "--no-approve";
      const childArgs = kind === "pi"
        ? [
            "--",
            trustFlag,
            ...(params.mcp === false ? ["--no-mcp"] : []),
            "--name",
            `member: ${name}`,
            "--extension",
            RESULT_TOOL_EXTENSION,
            ...selection,
            ...buildPiRoleArgs(role),
          ]
        : [];

      if (!paneId) throw new Error(`Herdr did not create a pane for member ${name}.`);
      const started = await startAgent(name, kind, paneId, childArgs, signal);
      const agent = await waitForAgentSession(
        started.agent,
        async (remainingMs) => (
          await herdr(exec, ["agent", "get", name], { signal, timeoutMs: Math.min(10_000, remainingMs) })
        ).agent,
        {
          timeoutMs: SESSION_READY_TIMEOUT_MS,
          pollMs: 500,
          signal,
          shouldRetry: (error) => error instanceof HerdrError && ["timeout", "herdr_failed", "bad_response"].includes(error.code),
        },
      );

      const reported = agent?.agent_session?.value;
      if (typeof reported !== "string" || !reported.startsWith("/")) {
        throw new Error(
          `Herdr started ${kind} in ${paneId}, but Pi did not report a session file within ${SESSION_READY_TIMEOUT_MS / 1_000} seconds. ` +
            `Complete any startup dialog and try again. Pane tail:\n${await tailPane(paneId, 20)}`,
        );
      }
      if (checkId) await verifyStartupModel(checkId, reported, params.model!, signal);
      sessionPath = reported;
      status = String(agent?.agent_status ?? "unknown");
      ownershipRecord = await ownership.activate(ownershipRecord, { paneId, sessionPath });
    } catch (error) {
      // Never leave an orphan pane. It also deadlocks the member name.
      if (params.worktree && worktree) {
        try {
          await herdr(exec, ["worktree", "remove", "--workspace", worktree.workspaceId], { timeoutMs: 30_000 });
        } catch (cleanupError) {
          error = new Error(`${error}. Worktree cleanup failed at ${worktree.path}: ${cleanupError}`, { cause: error });
        }
      } else if (tabId) {
        await herdr(exec, ["tab", "close", tabId], { timeoutMs: 15_000 }).catch(() => {});
      } else if (paneId) {
        await herdr(exec, ["pane", "close", paneId], { timeoutMs: 15_000 }).catch(() => {});
      }
      await ownership.release(ownershipRecord).catch(() => {});
      throw error;
    } finally {
      if (checkId) await clearModelCheck(checkId).catch(() => {});
    }

    if (!paneId || !workspaceId || !sessionPath || !status) {
      throw new Error(`Member ${name} did not finish startup.`);
    }

    const member: Member = {
      name,
      ownership: {
        memberId: ownershipRecord.memberId,
        ownerSessionId: ownershipRecord.ownerSessionId,
        generation: ownershipRecord.generation,
      },
      paneId, workspaceId, tabId, sessionPath, kind, role: role?.name, roleSkills: role?.skills, worktree,
      cwd: memberCwd,
      openedAt: new Date().toISOString(),
    };
    persist(member);
    refreshStatus(ctx);

    const lines = [
      `Member ${name} is open.`,
      `  pane    ${paneId}   (workspace ${workspaceId}${tabId ? `, tab ${tabId}` : ""})`,
      `  cwd     ${memberCwd}`,
      `  status  ${status}`,
    ];
    if (params.model) lines.push(`  startup model  ${params.model}`);
    if (role) lines.push(`  role    ${role.name} (${role.source})`);
    if (role?.skills) lines.push(`  skills  ${role.skills.join(", ")}`);
    if (worktree) {
      lines.push(`  branch  ${worktree.branch}`, `  path    ${worktree.path}`);
      if (worktree.sourceWorkspaceId) lines.push(`  under   ${worktree.sourceWorkspaceId}`);
    }

    // A task on open sends the first prompt in the same call. Open then ask is
    // two round trips for one intent, and the member is idle between them.
    const task = params.task?.trim();
    if (task) {
      onUpdate?.(ok(lines.join("\n")));
      const answer = await askMember(
        {
          member: name,
          task,
          task_id: params.task_id,
          context: params.context,
          inline: params.inline,
          deadline_seconds: params.deadline_seconds,
          batch_id: params.batch_id,
          epoch: params.epoch,
        },
        ctx,
        signal,
        onUpdate,
      );
      return {
        content: [{ type: "text", text: [...lines, "", answer.content.map((c) => c.text).join("\n")].join("\n") }],
        // Keep the ask details on top. A caller reads blocked and pending from
        // them, and the open summary is already in the text.
        details: { opened: member, ...(answer.details as Record<string, unknown> | undefined) },
        isError: answer.isError,
      };
    }

    lines.push(`Next: call crew with action "ask".`);

    return ok(lines.join("\n"), { member });
  }

  async function askMember(
    params: {
      member: string;
      task?: string;
      task_id?: string;
      inline?: boolean;
      context?: string;
      deadline_seconds?: number;
      batch_id?: string;
      epoch?: number;
    },
    ctx: ExtensionContext,
    signal?: AbortSignal,
    onUpdate?: (result: ToolResult) => void,
  ): Promise<ToolResult> {
    const member = await resolveMember(params.member, signal);
    const assertActiveDispatch = () => {
      if (params.epoch !== undefined && params.epoch !== lifecycleEpoch) throw new Error("The dispatch batch is no longer on the active branch.");
    };
    assertActiveDispatch();
    assertCanDispatch(member);
    const task = params.task?.trim();
    if (!task) throw new Error(`Action "ask" needs a task. Pass the full instruction; the member cannot see this session.`);
    // An empty session path means the child never reached its prompt. A startup
    // dialog, above all project trust, is the usual cause. That dialog lives on
    // screen only, so the pane is the only place to see it.
    if (!member.sessionPath) {
      return ok(
        [
          `Member ${member.name} reports no session file, so a clean read is impossible.`,
          `The member most likely waits at a startup dialog. No task was sent.`,
          `Answer it with action "keys", or close the member and open a new one.`,
          "",
          "Pane tail:",
          await tailPane(member.paneId, 25),
        ].join("\n"),
        { blocked: true, member: member.name },
      );
    }

    // The file protocol is the default. It keeps a large answer out of this
    // context: the member writes markdown to disk and replies with one line.
    // Pass inline true for a short answer where a file costs more than it saves.
    const useFile = params.inline !== true;

    // One directory per task, not per member. A member can run several tasks, and a
    // task can outlive the member that ran it.
    const taskId = params.task_id ? slugify(params.task_id) : member.task ?? member.name;
    // Disk owns the turn number. A member that returns to an earlier task_id would
    // restart at turn 1 from its own counter and overwrite that task's files.
    const turn = await reserveTurn(ctx.cwd, taskId);
    // The orchestrator cwd owns every brief and result. A worktree member runs in
    // a directory that close removes, so a result stored there dies with it.
    const paths = taskPaths(ctx.cwd, taskId, turn);
    const resultToken = randomUUID();
    let prompt = task;

    if (useFile) {
      await writeIgnore(ctx.cwd);
      await writeBrief(
        paths.brief,
        renderBrief({
          member: member.name,
          task,
          result: paths.result,
          dir: paths.dir,
          memberCwd: member.cwd,
          context: params.context,
          resultToken: member.kind === "pi" ? resultToken : undefined,
        }),
      );
      prompt = renderPrompt(paths.brief);
      onUpdate?.(ok(`Wrote ${paths.brief}. ${member.name} is working...`));
    } else {
      onUpdate?.(ok(`${member.name} is working...`));
    }

    const taskPrompts = buildRoleTaskPrompts(
      member.roleSkills ? { skills: member.roleSkills } : undefined,
      prompt,
    );
    const finalPrompt = taskPrompts.pop() as string;

    try {
      const identity = ownershipIdentity(member) as OwnershipIdentity;
      await ownership.runIfCurrent(identity, async () => {
        for (const skillPrompt of taskPrompts) {
          assertActiveDispatch();
          await herdr(exec, ["agent", "prompt", member.name, skillPrompt, "--wait"], { signal, timeoutMs: 180_000 });
        }
      });
    } catch (error) {
      if (error instanceof HerdrError && error.code === "agent_blocked") {
        return ok(
          [
            `Member ${member.name} waits at an approval or question dialog. The task prompt was not sent.`,
            `Ask the user how to answer it, then use action "keys".`,
            "",
            "Pane tail:",
            await tailPane(member.paneId, 30),
          ].join("\n"),
          { blocked: true, member: member.name },
        );
      }
      throw error;
    }

    const baseline = (await readTranscript(member.sessionPath).catch(() => undefined))?.turnCount ?? 0;
    if (params.batch_id && !batches.has(params.batch_id)) throw new Error("The dispatch batch is no longer on the active branch.");
    const groupedBatch = params.batch_id && batches.active(params.batch_id) ? params.batch_id : undefined;
    const sentAt = Date.now();
    const pending: Pending = {
      taskId, turn, baseline, result: useFile ? paths.result : undefined, sentAt, batchId: groupedBatch,
      deadlineAt: params.deadline_seconds === undefined ? undefined : sentAt + params.deadline_seconds * 1_000,
    };
    const pendingMember = { ...member, task: taskId, turns: turn, lastResult: pending.result, pending };
    await flushOwnership(member.name);
    const setupIdentity = ownershipIdentity(member) as OwnershipIdentity;
    await ownership.runAndSave(setupIdentity, async () => {
      assertActiveDispatch();
      await writeResultCapability(member.sessionPath, {
        resultPath: pending.result ?? null,
        token: resultToken,
      });
      return { result: undefined, member: pendingMember };
    });
    assertActiveDispatch();
    if (params.batch_id && !batches.has(params.batch_id)) throw new Error("The dispatch batch is no longer on the active branch.");
    const boundPending = { ...pending, batchId: pending.batchId && batches.active(pending.batchId) ? pending.batchId : undefined };
    const boundMember = { ...pendingMember, pending: boundPending };
    if (boundPending.batchId) batches.bind(boundPending.batchId, taskBinding(boundMember, boundPending));
    registry.put(boundMember);
    pi.appendEntry(CREW_ENTRY, boundMember);

    // Dispatch while this session still owns the member. A transfer waits for the prompt attempt.
    try {
      const identity = ownershipIdentity(pendingMember) as OwnershipIdentity;
      await ownership.runIfCurrent(identity, () => {
        assertActiveDispatch();
        return herdr(exec, ["agent", "prompt", member.name, finalPrompt], { signal, timeoutMs: 30_000 });
      });
    } catch (error) {
      if (params.epoch !== undefined && params.epoch !== lifecycleEpoch) throw error;
      if (error instanceof HerdrError && error.code === "cli_usage") {
        if (boundPending.batchId) batches.observe(boundPending.batchId, taskBinding(boundMember, boundPending), "dispatch-failed");
        await persist(rollbackDispatch(member, boundPending));
        throw error;
      }
      if (error instanceof HerdrError && error.code === "agent_blocked") {
        if (pending.batchId) batches.observe(pending.batchId, taskBinding(pendingMember, pending), "dispatch-failed");
        await persist(rollbackDispatch(member, pending));
        const tail = await tailPane(member.paneId, 30);
        return ok(
          [
            `Member ${member.name} waits at an approval or question dialog. No input was sent.`,
            `Ask the user how to answer it, then use action "keys".`,
            "",
            "Pane tail:",
            tail,
          ].join("\n"),
          { blocked: true, member: member.name },
        );
      }
      if (pending.batchId) batches.observe(pending.batchId, taskBinding(pendingMember, pending), "dispatch-uncertain");
      watchPending(member.name);
      throw error;
    }

    assertActiveDispatch();
    const display = useFile ? await readMarkdownDisplay(paths.brief, ctx.cwd, "brief") : undefined;
    assertActiveDispatch();
    watchPending(member.name);
    return ok(
      [
        `Member ${member.name} started task ${taskId}.`,
        useFile ? `It writes ${paths.result}.` : `It answers inline.`,
        pending.batchId ? `Completion belongs to batch ${pending.batchId}; only the aggregate completion wakes the parent.` :
          `The main agent receives a notification when the task settles.`,
        ...(params.deadline_seconds === undefined ? [] :
          [`Crew checks it after ${params.deadline_seconds}s and sends one reminder if it is still unsettled.`]),
      ].join("\n"),
      { member: member.name, task: taskId, pending: true, display },
    );
  }

  /** Return a settled member result without waiting. */
  async function collectMember(
    params: { member: string; retain?: boolean; epoch: number },
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const member = await resolveMember(params.member, signal);
    if (member.pending?.batchId && !batches.has(member.pending.batchId)) {
      throw new Error(`Task ${member.pending.taskId} belongs to a batch on another branch. Return to that branch before collection.`);
    }
    const pending = member.pending;
    if (!pending) {
      throw new Error(`Member ${member.name} has no task in flight. Use action "ask" first.`);
    }

    const taskId = pending.taskId;
    const paths = taskPaths(ctx.cwd, taskId, pending.turn);
    const useFile = pending.result !== undefined;
    const outcome = await inspectTurn(member, pending);

    // A lost pane is not a slow member, so say so. The task cannot finish.
    if (outcome.kind === "pending" && outcome.state === "gone") {
      return ok(
        [
          `Member ${member.name} has no live pane, so task ${taskId} cannot finish.`,
          `Elapsed: ${Math.round((Date.now() - pending.sentAt) / 1000)}s.`,
          useFile ? `Read any partial answer with action "result" and task_id ${taskId}.` : "",
          `Close the member and open a new one.`,
        ]
          .filter((line) => line !== "")
          .join("\n"),
        { member: member.name, state: "gone", pending: true },
      );
    }

    if (outcome.kind === "pending") {
      return ok(
        [
          `Member ${member.name} is still working on task ${taskId}.`,
          `State: ${outcome.state}. Elapsed: ${Math.round((Date.now() - pending.sentAt) / 1000)}s.`,
          `Wait for the completion notification before action "collect".`,
        ].join("\n"),
        { member: member.name, pending: true },
      );
    }

    if (outcome.kind === "blocked") {
      return ok(
        [
          `Member ${member.name} waits at an approval or question dialog.`,
          `Ask the user how to answer it, then use action "keys", then action "collect" again.`,
          "",
          "Pane tail:",
          await tailPane(member.paneId, 30),
        ].join("\n"),
        { blocked: true, member: member.name, pending: true },
      );
    }

    const transcript = outcome.transcript;
    const state = await memberState(member);
    const meta = [
      `member=${member.name}`,
      `state=${state}`,
      transcript.lastDurationMs !== undefined ? `${Math.round(transcript.lastDurationMs / 1000)}s` : undefined,
      transcript.toolNames.length ? `tools=${transcript.toolNames.length}` : undefined,
      transcript.inputTokens !== undefined ? `↑${transcript.inputTokens} ↓${transcript.outputTokens}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ");

    if (useFile) {
      const info = await inspectResult(paths.result);

      if (!info.exists) {
        return ok(
          [
            `Member ${member.name} is settled, but ${info.path} does not exist yet.`,
            `Task ${taskId} stays pending. Wait for the completion notification.`,
          ].join("\n"),
          { member: member.name, state, resultMissing: true, pending: true },
        );
      }

      const files = await listTaskFiles(ctx.cwd, taskId);
      const extras = files.filter((file) => !/^(brief|result)(-\d+)?\.md$/.test(file.name));

      const display = await readMarkdownDisplay(paths.result, ctx.cwd, "result");
      return finishCollection(member, pending, params, ctx, ok(
        [
          transcript.final?.trim() || "(the member sent no summary line)",
          "",
          `Result: ${info.path} (${info.bytes} bytes, ${info.lines} lines)`,
          info.headings.length ? `Sections:\n${info.headings.map((h) => `  ${h}`).join("\n")}` : "",
          extras.length ? `Also in ${paths.dir}/: ${extras.map((f) => `${f.name} (${f.bytes}B)`).join(", ")}` : "",
          info.bytes <= DEFAULT_RESULT_BYTES
            ? `Read the full result with action "result" and task_id "${taskId}".`
            : `Read one section with action "result", task_id "${taskId}", and a section name, or read the file directly.`,
          "",
          `--- ${meta}`,
        ]
          .filter((line) => line !== "")
          .join("\n"),
        { member: member.name, state, task: taskId, result: info, display },
      ), signal);
    }

    if (!transcript.final) {
      return finishCollection(member, pending, { ...params, retain: true }, ctx, ok(
        [
          `Member ${member.name} produced no assistant text (state: ${state}).`,
          transcript.toolNames.length ? `Tools called: ${transcript.toolNames.join(", ")}` : "No tools were called.",
          `Next: call crew with action "trace".`,
        ].join("\n"),
        { member: member.name, state, task: taskId },
      ), signal);
    }

    return finishCollection(member, pending, params, ctx,
      ok(`${transcript.final}\n\n--- ${meta}`, { member: member.name, state, task: taskId, final: transcript.final }), signal);
  }

  async function finishCollection(
    member: Member, pending: Pending, params: { retain?: boolean; epoch: number },
    ctx: ExtensionContext, result: ToolResult, signal?: AbortSignal,
  ): Promise<ToolResult> {
    watchers.get(member.name)?.abort();
    await supervisors.get(member.name);
    await flushOwnership(member.name);
    const assertCurrentTask = () => {
      if (params.epoch !== lifecycleEpoch || !isSamePending(registry.get(member.name).pending, pending)) {
        throw new Error(`Member ${member.name} changed during collection. Refresh the crew status.`);
      }
    };
    assertCurrentTask();
    const identity = ownershipIdentity(member) as OwnershipIdentity;
    const finalized = await ownership.runAndSave(identity, () => {
      assertCurrentTask();
      const current = registry.get(member.name);
      const finalized = finalizeCollectedTask(current, true);
      recordCollectedCompletion(current, current.pending!);
      return { member: finalized, result: finalized };
    });
    registry.put(finalized);
    pi.appendEntry(CREW_ENTRY, finalized);
    let closed = false;
    let cleanupError: string | undefined;
    if (params.retain !== true) {
      try {
        await ownership.runAndRelease(identity, async () => {
          if (params.epoch !== lifecycleEpoch) throw new Error("The active branch changed before pane closure.");
          await closePane(finalized, signal);
        });
        markMemberClosed(finalized, ctx);
        closed = true;
      } catch (error) {
        cleanupError = error instanceof Error ? error.message : String(error);
      }
    }
    refreshStatus(ctx);
    const note = cleanupError
      ? `Result collected, but pane closure failed: ${cleanupError}. Use action "close" with member "${member.name}" for cleanup.`
      : closed
        ? `Member ${member.name} closed.${member.worktree ? ` Worktree preserved at ${member.worktree.path}; ${member.worktree.sourcePath
            ? `after the code is safe, remove it with:\n${worktreeCleanup({ ...member.worktree, sourcePath: member.worktree.sourcePath })}`
            : "remove it explicitly after the code is safe."}` : ""}`
        : `Member ${member.name} retained for reuse or inspection.`;
    return ok(`${result.content.map((item) => item.text).join("\n")}\n${note}`,
      { ...result.details as object, collected: true, closed, ...(cleanupError ? { cleanupError } : {}) });
  }

  /**
   * Read the member's result file within a byte limit.
   *
   * Without a section name a result that fits the limit returns whole. A larger
   * result returns its shape only, so the parent decides what to pull in.
   */
  async function readResult(
    params: { member?: string; section?: string; max_bytes?: number; task_id?: string },
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    // A task lives in the orchestrator cwd, so it outlives its member. Read a
    // result by task id alone when the member is already closed.
    const asked = params.task_id ? slugify(params.task_id) : undefined;
    let member: Member | undefined;

    if (params.member) {
      member = await resolveMember(params.member, signal);
    }
    const taskId = asked ?? member?.task ?? member?.name;
    if (!taskId) {
      throw new Error(`Action "result" needs a member name or a task_id.`);
    }

    // `lastResult` names the member's current task only. An explicit task_id for
    // another task must read that task's directory instead.
    const cached = taskId === (member?.task ?? member?.name) ? member?.lastResult : undefined;
    const path = cached ?? (await findLatestResult(ctx.cwd, taskId));
    if (!path) {
      throw new Error(
        `No result file in ${join(ctx.cwd, CREW_ROOT, taskId)}. Run action "ask" without inline true first.`,
      );
    }
    // Cache only the member's own current task, or a foreign read poisons it.
    const current = member && registry.openMembers().find((item) => item.name === member.name);
    const sameTurn = current?.ownership?.memberId === member?.ownership?.memberId &&
      current?.task === member?.task && current?.turns === member?.turns;
    if (current && sameTurn && !dispatches.has(current.name) && taskId === (current.task ?? current.name) && path !== current.lastResult) {
      persist({ ...current, lastResult: path });
    }

    const display = await readMarkdownDisplay(path, ctx.cwd, "result");
    const info: ResultInfo = await inspectResult(path);
    if (!info.exists) throw new Error(`Result file ${info.path} does not exist.`);

    if (!params.section && info.bytes > (params.max_bytes ?? DEFAULT_RESULT_BYTES)) {
      const files = await listTaskFiles(ctx.cwd, taskId);
      return ok(
        [
          `${info.path} · ${info.bytes} bytes · ${info.lines} lines`,
          info.headings.length ? `Sections:\n${info.headings.map((h) => `  ${h}`).join("\n")}` : "(no headings)",
          files.length > 2 ? `Task directory: ${files.map((f) => `${f.name} (${f.bytes}B)`).join(", ")}` : "",
          `Pass a section name to read one section, or raise max_bytes to read the full result.`,
        ]
          .filter((line) => line !== "")
          .join("\n"),
        { member: member?.name, task: taskId, result: info, display },
      );
    }

    // The body is already the full text. A display would render it twice.
    const shown = params.section ? { section: params.section, display } : {};
    const body = await readSection(path, { section: params.section, maxBytes: params.max_bytes });
    return ok(body, { member: member?.name, task: taskId, ...shown });
  }

  /**
   * Start an agent, waiting for the pane shell to come up.
   *
   * A pane from `tab create` or `worktree create` is not immediately at its
   * prompt. `agent start` then fails with agent_pane_busy or
   * agent_pane_not_available. Measured on this machine, the shell needs about
   * one second. Retry instead of failing the member.
   */
  async function startAgent(
    name: string,
    kind: string,
    paneId: string,
    childArgs: string[],
    signal?: AbortSignal,
  ): Promise<any> {
    const args = [
      "agent", "start", name,
      "--kind", kind,
      "--pane", paneId,
      "--timeout", String(START_TIMEOUT_MS),
      ...childArgs,
    ];
    const transient = new Set(["agent_pane_busy", "agent_pane_not_available"]);
    const deadline = Date.now() + SHELL_READY_TIMEOUT_MS;

    for (let attempt = 1; ; attempt += 1) {
      try {
        return await herdr(exec, args, { signal, timeoutMs: START_TIMEOUT_MS + 15_000 });
      } catch (error) {
        const retryable = error instanceof HerdrError && transient.has(error.code);
        if (!retryable || Date.now() >= deadline) throw error;
        await sleep(Math.min(250 * attempt, 1_000));
      }
    }
  }

  type Outcome =
    | { kind: "done"; transcript: Transcript }
    | { kind: "blocked" }
    | { kind: "pending"; state: string };

  /** Inspect one child turn without making the caller wait. */
  async function inspectTurn(
    member: Member,
    pending: Pending,
    checkState = true,
  ): Promise<Outcome> {
    const empty: Transcript = { turns: [], toolNames: [], turnCount: 0, followUpPending: false };
    const transcript = await readTranscript(member.sessionPath).catch(() => empty);
    if (!checkState) return { kind: "pending", state: "unknown" };

    const state = await memberState(member);
    const resultExists = pending.result
      ? (await inspectResult(pending.result)).exists
      : true;
    const startsInlineSettle =
      pending.result === undefined &&
      transcript.turnCount > pending.baseline &&
      (state === "idle" || state === "done") &&
      !transcript.followUpPending;
    const settledAt = startsInlineSettle ? pending.settledAt ?? Date.now() : undefined;

    if (settledAt !== pending.settledAt) {
      const current = registry.get(member.name);
      if (isSamePending(current.pending, pending)) {
        persist({ ...current, pending: { ...current.pending, settledAt } });
      }
    }

    const outcome = classifyTaskCompletion({
      baseline: pending.baseline,
      turnCount: transcript.turnCount,
      state,
      resultExpected: pending.result !== undefined,
      resultExists,
      followUpPending: transcript.followUpPending,
      settledForMs: settledAt === undefined ? undefined : Date.now() - settledAt,
    });
    return outcome.kind === "done" ? { kind: "done", transcript } : outcome;
  }

  /** Start one session-scoped watcher for a detached member task. */
  function watchPending(memberName: string): void {
    if (watchers.has(memberName)) return;
    const member = registry.get(memberName);
    if (!ownershipIdentity(member)) return;

    const controller = new AbortController();
    const epoch = lifecycleEpoch;
    watchers.set(memberName, controller);
    const supervisor = supervisePending(memberName, controller.signal, epoch)
      .catch((error) => console.error(`Crew watcher failed for ${memberName}:`, error))
      .finally(() => {
        releaseWatcher(watchers, memberName, controller);
        if (supervisors.get(memberName) === supervisor) supervisors.delete(memberName);
      });
    supervisors.set(memberName, supervisor);
  }

  /**
   * Send one task event and record it on the pending task under the ownership lock.
   *
   * Returns false when the watcher must stop: the task changed, the watcher was
   * replaced, or another session owns the member. An unsent event is never recorded.
   */
  async function sendTaskEvent(
    memberName: string, pending: Pending, identity: OwnershipIdentity,
    event: { content: string; details: object; record: Partial<Pending> },
    signal: AbortSignal, epoch: number,
  ): Promise<boolean> {
    let recorded: Member | undefined;
    const commit = ownership.runAndSave(identity, () => {
      const current = registry.get(memberName);
      if (signal.aborted || epoch !== lifecycleEpoch || !isSamePending(current.pending, pending)) {
        return { result: false, member: current };
      }
      pi.sendMessage(
        {
          customType: "herdr-crew-event",
          content: event.content,
          display: true,
          details: { member: memberName, taskId: pending.taskId, turn: pending.turn, ...event.details },
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
      // Record in the same synchronous step as the send. A reload or a failed
      // ownership write after this point then cannot send the event again.
      const updated: Member = { ...current, pending: { ...current.pending, ...event.record } };
      registry.put(updated);
      recorded = updated;
      pi.appendEntry(CREW_ENTRY, updated);
      return { result: true, member: updated };
    });
    eventCommits.add(commit);
    try {
      return await commit;
    } catch (error) {
      if (error instanceof OwnershipConflictError) return false;
      // An unsent event stays unrecorded, so the next watcher tick sends it again.
      console.error(`Crew notification failed for ${memberName}:`, error);
      // A sent event needs only its ownership record repaired.
      if (recorded) void queueOwnershipWrite(recorded);
      return true;
    } finally {
      eventCommits.delete(commit);
    }
  }

  /** Notify the parent once when a detached task finishes, needs attention, or passes its deadline. */
  async function supervisePending(memberName: string, signal: AbortSignal, epoch: number): Promise<void> {
    let tick = 0;
    while (!signal.aborted) {
      const member = registry.get(memberName);
      const identity = ownershipIdentity(member);
      if (!identity || !(await ownership.isCurrent(identity))) {
        if (!signal.aborted && epoch === lifecycleEpoch && member.pending?.batchId) {
          batches.observe(member.pending.batchId, taskBinding(member, member.pending), "ownership-lost");
        }
        return;
      }
      const pending = member.pending;
      if (!pending) return;

      // Decide before the query, so the observation is never older than the deadline.
      const due = isDeadlineDue(pending);
      const outcome = await inspectTurn(member, pending, shouldCheckState(pending, tick));
      if (pending.batchId && !batches.has(pending.batchId)) return;
      if (signal.aborted || epoch !== lifecycleEpoch) return;
      const state = notificationState(outcome);

      if (state === "done" && pending.batchId && batches.active(pending.batchId)) {
        try {
          await ownership.runIfCurrent(identity, () => {
            if (!signal.aborted && epoch === lifecycleEpoch) batches.observe(pending.batchId!, taskBinding(member, pending), "done");
          });
        } catch (error) {
          if (!(error instanceof OwnershipConflictError)) throw error;
          if (!signal.aborted && epoch === lifecycleEpoch) batches.observe(pending.batchId, taskBinding(member, pending), "ownership-lost");
        }
        return;
      }
      if (state === "gone" && pending.batchId && batches.active(pending.batchId)) {
        batches.observe(pending.batchId, taskBinding(member, pending), "gone");
        return;
      }

      if (state) {
        if (pending.notifiedState !== state) {
          const action = state === "done"
            ? `Call crew with action "collect" and member "${member.name}".`
            : state === "blocked"
              ? `Inspect member "${member.name}", answer its dialog with action "keys", then wait for the next notification.`
              : `Call crew with action "collect" and member "${member.name}" to inspect the lost task.`;
          const event = { content: `Crew task ${pending.taskId} is ${state}. ${action}`, details: { state }, record: { notifiedState: state } };
          if (!(await sendTaskEvent(memberName, pending, identity, event, signal, epoch))) return;
        }
        if (state !== "blocked" && registry.get(memberName).pending?.notifiedState === state) return;
      } else if (pending.notifiedState === "blocked" && isLiveObservation(outcome)) {
        const current = registry.get(memberName);
        if (!isSamePending(current.pending, pending)) return;
        const updatedPending: Pending = { ...current.pending, notifiedState: undefined };
        persist({ ...current, pending: updatedPending });
      } else if (due && outcome.kind === "pending" && shouldRemind(pending, outcome)) {
        const seconds = Math.round((pending.deadlineAt! - pending.sentAt) / 1_000);
        const event = {
          content: `Crew task ${pending.taskId} passed its ${seconds}s deadline. Observed state: ${outcome.state}. ` +
            `Inspect member "${member.name}" once with action "trace". The task stays pending, and a later completion still notifies.`,
          details: { state: "deadline", observedState: outcome.state },
          record: { deadlineNotified: true },
        };
        if (!(await sendTaskEvent(memberName, pending, identity, event, signal, epoch))) return;
      }

      tick += 1;
      await sleep(1_000);
    }
  }

  /** True when the member pane is the only pane in its tab, so closing the tab is right. */
  async function ownsWholeTab(member: Member, signal?: AbortSignal): Promise<boolean> {
    if (!member.tabId) return false;
    const result = await herdr(exec, ["tab", "get", member.tabId], { signal, timeoutMs: 10_000 }).catch(() => undefined);
    return Number(result?.tab?.pane_count ?? 0) === 1;
  }

  /** Live status straight from Herdr. Never cached. */
  async function memberState(member: Member): Promise<string> {
    try {
      const result = await herdr(exec, ["agent", "get", member.name], { timeoutMs: 10_000 });
      return result.agent ? String(result.agent.agent_status ?? "unknown") : "gone";
    } catch {
      return "unknown";
    }
  }

  /**
   * The only place that reads a terminal. Use it for a blocked dialog, where the
   * dialog exists on screen and never in the JSONL.
   */
  async function tailPane(paneId: string, lines: number): Promise<string> {
    try {
      const text = await herdrText(
        exec,
        ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", String(lines)],
        { timeoutMs: 15_000 },
      );
      const kept = text
        .split("\n")
        .map((line) => line.replace(/[\u2500-\u257f]{4,}/g, "").trimEnd())
        .filter((line) => line.trim().length > 0);
      return kept.slice(-lines).join("\n") || "(pane is empty)";
    } catch (error) {
      return `(pane read failed: ${(error as Error).message})`;
    }
  }

  async function adoptMember(
    params: { member: string },
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const name = params.member;
    assertMemberName(name);
    if (registry.openNames().includes(name)) {
      return ok(`Member ${name} already belongs to this Pi session.`);
    }

    const live = await herdr(exec, ["agent", "get", name], { signal, timeoutMs: 10_000 }).catch(() => undefined);
    const agent = live?.agent;
    let record = await ownership.get(name);
    if (!agent) {
      if (!record) throw new Error(`Member "${name}" has no live Herdr agent or ownership record.`);
      const confirmed = await ctx.ui.confirm(
        "Release stale ownership",
        `Member ${name} has no live pane. Release its ownership record?`,
      );
      if (!confirmed) return ok(`Ownership for member ${name} was not released.`);
      await ownership.release(record);
      return ok(`Released stale ownership for member ${name}. You can open that name again.`);
    }
    const sessionPath = agent.agent_session?.value;
    if (typeof sessionPath !== "string" || !sessionPath.startsWith("/")) {
      throw new Error(`Member "${name}" reports no session file, so ownership cannot be verified.`);
    }

    if (record?.sessionPath && record.sessionPath !== sessionPath) {
      throw new Error(`Member "${name}" does not match its ownership record. Close the stale pane or use another name.`);
    }
    if (record?.state === "opening") {
      record = await ownership.activate(record, { paneId: String(agent.pane_id), sessionPath });
    }

    if (!record) {
      const confirmed = await ctx.ui.confirm(
        "Adopt unowned member",
        `Member ${name} has no ownership record. Assign it to this Pi session?`,
      );
      if (!confirmed) return ok(`Member ${name} was not adopted.`);
      record = await ownership.reserve({ memberName: name, ownerSessionId });
      record = await ownership.activate(record, { paneId: String(agent.pane_id), sessionPath });
    } else if (!owns(record)) {
      const confirmed = await ctx.ui.confirm(
        "Transfer crew member",
        `Transfer ${name} from Pi session ${record.ownerSessionId} to this session?`,
      );
      if (!confirmed) return ok(`Member ${name} was not adopted.`);
      record = await ownership.transfer(record, ownerSessionId);
    }

    const member = await memberFromAgent(agent, record, signal);
    persist(member);
    if (member.pending) watchPending(member.name);
    refreshStatus(ctx);
    return ok(
      [
        `Member ${name} now belongs to this Pi session.`,
        `  pane    ${member.paneId}`,
        `  cwd     ${member.cwd}`,
        `  owner   ${ownerSessionId}`,
        `  version ${record.generation}`,
      ].join("\n"),
      { member: name, adopted: true, generation: record.generation },
    );
  }

  async function statusCrew(ctx: ExtensionContext, signal?: AbortSignal): Promise<ToolResult> {
    await reconcileBatches();
    for (const member of registry.openMembers()) {
      const identity = ownershipIdentity(member);
      if (!identity || !(await ownership.isCurrent(identity))) registry.discard(member.name);
    }
    await adoptMembers(signal);
    refreshStatus(ctx);

    const open = registry.openMembers();
    if (!open.length) return ok(`No member is open. Use action "open".`);

    const live = await herdr(exec, ["agent", "list"], { signal, timeoutMs: 15_000 }).catch(() => ({ agents: [] }));
    // Key by name, not by pane id. A pane move changes the pane id, and a cached
    // id then reports a live member as gone.
    const byName = new Map<string, any>(
      (live.agents ?? []).filter((a: any) => typeof a?.name === "string").map((a: any) => [a.name as string, a]),
    );

    const rows = open.map((member) => {
      const agent = byName.get(member.name);
      const state = agent ? String(agent.agent_status) : "gone";
      const paneId = agent?.pane_id ? String(agent.pane_id) : member.paneId;
      const flag =
        state === "blocked"
          ? " <- needs input"
          : state === "gone"
            ? " <- pane lost"
            : member.pending
              ? ` <- task ${member.pending.taskId} in flight, ${Math.round((Date.now() - member.pending.sentAt) / 1000)}s`
              : member.adopted
                ? " <- adopted"
                : "";
      return `${member.name.padEnd(16)} ${state.padEnd(8)} ${paneId.padEnd(8)} ${member.worktree?.branch ?? member.cwd}${flag}`;
    });

    refreshStatus(ctx);
    return ok([`${open.length} member(s):`, ...rows].join("\n"), { members: open.map((m) => m.name) });
  }

  async function traceMember(params: { member: string; lines?: number }, signal?: AbortSignal): Promise<ToolResult> {
    const member = await resolveMember(params.member, signal);
    const transcript = member.sessionPath ? await readTranscript(member.sessionPath).catch(() => undefined) : undefined;
    const state = await memberState(member);

    // No session file means the member never took a turn. The pane is then the
    // only evidence, usually a startup dialog.
    if (!transcript) {
      return ok(
        [`Member ${member.name} has taken no turn (state: ${state}). Pane tail:`, await tailPane(member.paneId, 25)].join("\n"),
        { member: member.name, state },
      );
    }
    return ok(
      [`Member ${member.name} (state: ${state}, ${transcript.turnCount} turn(s)):`, formatTrace(transcript, params.lines ?? 40)].join("\n"),
      { member: member.name, state },
    );
  }

  async function keysMember(params: { member: string; keys?: string[] }, signal?: AbortSignal): Promise<ToolResult> {
    const member = await resolveMember(params.member, signal);
    const keys = params.keys ?? [];
    if (!keys.length) throw new Error(`Action "keys" needs at least one logical key, for example ["esc"] or ["ctrl+c"].`);

    const identity = ownershipIdentity(member) as OwnershipIdentity;
    await ownership.runIfCurrent(identity, () =>
      herdr(exec, ["agent", "send-keys", member.name, ...keys], { signal, timeoutMs: 15_000 }),
    );
    const current = registry.get(member.name);
    if (current.pending?.notifiedState === "blocked") {
      await persist({ ...current, pending: { ...current.pending, notifiedState: undefined } });
    }
    await sleep(400);
    return ok([`Sent ${keys.join(" ")} to ${member.name}. State: ${await memberState(member)}.`, "", await tailPane(member.paneId, 20)].join("\n"));
  }

  async function closePane(member: Member, signal?: AbortSignal): Promise<string> {
    if ((await memberState(member)) === "gone") return "Its pane was already gone.";
    if (await ownsWholeTab(member, signal)) {
      await herdr(exec, ["tab", "close", member.tabId!], { signal, timeoutMs: 30_000 });
      return `Closed tab ${member.tabId}.`;
    }
    await herdr(exec, ["pane", "close", member.paneId], { signal, timeoutMs: 30_000 });
    return `Closed pane ${member.paneId}.`;
  }

  function markMemberClosed(member: Member, ctx: ExtensionContext): void {
    registry.markClosed(member.name);
    watchers.get(member.name)?.abort();
    watchers.delete(member.name);
    pi.appendEntry(CREW_ENTRY, { ...member, closed: true, pending: undefined });
    refreshStatus(ctx);
  }

  async function closeMember(
    params: { member: string; force?: boolean },
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const member = await resolveMember(params.member, signal);
    watchers.get(member.name)?.abort();
    await supervisors.get(member.name);
    await flushOwnership(member.name);
    const notes: string[] = [];

    const identity = ownershipIdentity(member) as OwnershipIdentity;
    await ownership.runAndRelease(identity, async () => {
      if ((await memberState(member)) === "gone" && !member.worktree) {
        notes.push("__gone__");
      } else if (member.worktree) {
        const args = ["worktree", "remove", "--workspace", member.worktree.workspaceId];
        if (params.force) args.push("--force");
        await herdr(exec, args, { signal, timeoutMs: 60_000 });
        notes.push(`Removed the worktree at ${member.worktree.path}.`);
        notes.push(`Branch ${member.worktree.branch} still exists. Herdr does not delete it.`);
      } else {
        notes.push(await closePane(member, signal));
      }
    }).catch(async (error) => {
      if (member.pending && await ownership.isCurrent(identity)) watchPending(member.name);
      if (error instanceof HerdrError && error.code === "dirty_worktree_requires_force") {
        throw new Error(`Member ${member.name} has uncommitted work. Commit it, or close with force true.`);
      }
      throw error;
    });

    const wasGone = notes[0] === "__gone__";
    if (wasGone) notes.shift();
    if (member.pending?.batchId) batches.observe(member.pending.batchId, taskBinding(member, member.pending), "closed");
    markMemberClosed(member, ctx);

    if (wasGone) notes.push("Its pane was already gone.");
    if (member.sessionPath) notes.push(`Transcript stays readable at ${member.sessionPath}.`);
    return ok([`Member ${member.name} is closed.`, ...notes].join("\n"));
  }

  // ---------------------------------------------------------------- tool

  pi.registerTool({
    name: "crew",
    label: "Crew",
    description:
      "Dispatch work to a pi subagent running in a visible Herdr pane. The member writes its answer to a markdown " +
      "file and replies with one summary line, so a large answer never enters this context.\n" +
      "Actions:\n" +
      "  open   - create a tab or worktree, start an agent, and dispatch an optional first task\n" +
      "  batch - declare the fixed expected_members before dispatch; returns batch_id immediately\n" +
      "  batch_cancel - cancel the barrier, not its children; restore individual notifications\n" +
      "  roles  - list role presets available to open\n" +
      "  ask     - write a brief and dispatch a task to an open member\n" +
      "  adopt   - explicitly transfer a live member to this Pi session\n" +
      "  collect - return a settled result and close its pane; retain true keeps it open\n" +
      "  result  - return a small result in full, list the sections of a large one, or return one named section\n" +
      "  status - one line per member with live Herdr state: idle, working, blocked, done\n" +
      "  trace  - the member's tool calls and messages in order, for a member that answered badly\n" +
      "  keys   - send logical keys such as esc or ctrl+c to a blocked member\n" +
      "  close  - close the pane, or remove the worktree\n" +
      "For parallel tasks required by one answer, create a batch first, then pass its batch_id to each open or ask. " +
      "Grouped successful completions do not wake the parent individually. The batch settled event lists completed and failed slots. " +
      "Blocked or lost tasks still request attention immediately. A member cannot see this conversation. Put every needed fact in the task text.",
    promptSnippet: "Run pi subagents in visible Herdr panes that answer through markdown files",
    promptGuidelines: [
      "Use crew with action open to create a member and dispatch its first task.",
      "Use crew action adopt only for explicit recovery of a live member owned by another Pi session.",
      "Use crew action ask only for a second or later task on an open member.",
      "Crew open and ask return after dispatch. Wait for the completion notification before collect.",
      "For parallel tasks required by one answer, create action batch with all expected_members before dispatch; pass batch_id to each open or ask.",
      "A batch settled event is an internal collection signal: collect done members, read required sections, and deliver one combined answer.",
      "Blocked, lost, or failed slots require attention; never present them as successful research. Use batch_cancel to abandon a barrier without closing children.",
      "Use status with batch_id for recovery or requested progress only, not as a polling loop.",
      "Use crew with worktree true when two or more members write files, because one directory tolerates one writer only.",
      "For worktree open, set cwd to the source Git repository root. Do not use a workspace root, a symlinked checkout, or the current feature worktree.",
      "Pass a task_id to crew action ask when one member runs several tasks, because each task_id gets its own directory.",
      "Restate every needed fact in the crew task text, because a member starts with an empty conversation.",
      "Let crew action ask use its default file protocol for a long answer, then read it with action result.",
      "Set deadline_seconds on crew open or ask when a stuck task must not wait forever. Do not start a separate timer.",
      "Use crew with inline true only for a one-line answer, where a result file costs more than it saves.",
      "Trust only idle and done from crew action status; unknown does not prove that a member finished.",
      "Use crew with action trace, not the terminal, when a member answers badly.",
      "Collect closes the pane by default, but preserves worktrees. Use retain true for reuse, correction, or user takeover; close retained members explicitly.",
      "After collection closes a member, read result sections with task_id, not member. Remove preserved worktrees explicitly after the code is safe.",
    ],
    parameters: Type.Object({
      action: StringEnum(["open", "roles", "adopt", "ask", "collect", "result", "status", "trace", "keys", "close", "batch", "batch_cancel"] as const, {
        description: "The member operation to run.",
      }),
      batch_id: Type.Optional(Type.String({ description: "For open/ask: enroll the task in a predeclared batch. For status/batch_cancel: identify that batch." })),
      expected_members: Type.Optional(Type.Array(Type.String(), { description: "For batch: nonempty, duplicate-free fixed list of required member names. Declare before any dispatch." })),
      member: Type.Optional(
        Type.String({
          description: 'Member name, matching [a-z][a-z0-9_-]{0,31}, for example "review-api". Required except for batch, batch_cancel, status, roles, and result with task_id. Adopt transfers ownership after confirmation.',
        }),
      ),
      task: Type.Optional(
        Type.String({
          description:
            "For ask and open: the full self-contained instruction. The member cannot see this conversation. " +
            "On open it runs as the member's first task, so no separate ask call is needed.",
        }),
      ),
      context: Type.Optional(
        Type.String({
          description:
            "For ask and open with a task: extra facts for the brief file, such as file paths, constraints, or prior decisions.",
        }),
      ),
      inline: Type.Optional(
        Type.Boolean({
          description:
            "For ask and open with a task: skip the result file and return the member's reply directly. " +
            "Use it for a one-line answer only.",
        }),
      ),
      deadline_seconds: Type.Optional(
        Type.Number({
          description:
            "For ask and open with a task: seconds after dispatch until crew checks the task and sends one reminder if it is still unsettled. " +
            "The task keeps running. A task that already settled sends only its completion.",
        }),
      ),
      section: Type.Optional(
        Type.String({
          description: "For result: a heading substring. Without it the action returns the full result, or lists the sections when the result exceeds max_bytes.",
        }),
      ),
      max_bytes: Type.Optional(
        Type.Number({ description: `For result: maximum bytes to return. Defaults to ${DEFAULT_RESULT_BYTES}.` }),
      ),
      cwd: Type.Optional(
        Type.String({
          description:
            "For open: working directory. Defaults to this session's cwd. " +
            "With worktree true, pass the source Git repository root that owns the branch and worktrees.",
        }),
      ),
      task_id: Type.Optional(
        Type.String({
          description:
            "For ask, result, and open with a task: task name, which becomes the directory .pi/crew/<task_id>/ in this session's cwd. " +
            "Defaults to the member name. Action result accepts it without a member, because a task outlives its member.",
        }),
      ),
      kind: Type.Optional(
        Type.String({
          description:
            'For open: agent kind such as pi, claude, codex, or gemini. Role presets support Pi only and cannot use another kind. Defaults to "pi".',
        }),
      ),
      mcp: Type.Optional(Type.Boolean({
        description: "Pi open only: false passes --no-mcp to disable built-in MCP. True or omitted uses child Pi settings.",
      })),
      model: Type.Optional(Type.String({
        description: "Pi open only: exact provider/model ID to verify at startup. Omit to use Pi defaults.",
      })),
      role: Type.Optional(
        Type.String({
          description:
            "For open: role preset from ~/.pi/agent/crew/roles/*.md. With trust true, .pi/crew/roles/*.md can override it. " +
            "The role sets the Pi prompt, tools, and optional Pi kind.",
        }),
      ),
      worktree: Type.Optional(
        Type.Boolean({
          description:
            "For open: create an isolated git worktree and workspace. Use this for a member that writes files. " +
            "The cwd must be the source Git repository root, not a workspace root or an existing feature worktree.",
        }),
      ),
      trust: Type.Optional(
        Type.Boolean({
          description:
            "For open and roles: load project-local .pi settings, extensions, and role overrides. " +
            "Defaults to false, which ignores them.",
        }),
      ),
      branch: Type.Optional(Type.String({ description: "For open with a worktree: branch name. Defaults to crew/<name>." })),
      base: Type.Optional(Type.String({ description: "For open with a worktree: base ref for the new branch." })),
      keys: Type.Optional(
        Type.Array(Type.String(), { description: 'For keys: logical keys in order, for example ["esc"] or ["ctrl+c"].' }),
      ),
      lines: Type.Optional(Type.Number({ description: "For trace: maximum lines to return. Defaults to 40." })),
      retain: Type.Optional(Type.Boolean({ description: "For collect: keep the member open for reuse, correction, or user takeover. Defaults to false. Automatic closure preserves worktrees." })),
      force: Type.Optional(Type.Boolean({ description: "For close: discard uncommitted work in a worktree member." })),
    }),

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (!inHerdr()) {
        throw new Error(
          "This pi session does not run inside a Herdr pane, so it cannot control panes. Start pi inside Herdr.",
        );
      }

      if (params.model !== undefined && params.action !== "open") throw new Error("Only open accepts model.");
      if (params.mcp !== undefined) {
        if (params.action !== "open") throw new Error("Only open accepts mcp.");
        if (params.kind !== undefined && params.kind !== "pi") throw new Error("Only Pi members support mcp.");
      }
      if (params.deadline_seconds !== undefined) {
        if (!["open", "ask"].includes(params.action) || !params.task?.trim()) {
          throw new Error("Only open or ask with a task accepts deadline_seconds.");
        }
        if (!Number.isFinite(params.deadline_seconds) || params.deadline_seconds <= 0) {
          throw new Error("deadline_seconds must be a positive number.");
        }
      }
      // status and roles need no member. result accepts a task_id alone, because a task
      // lives in the orchestrator cwd and outlives the member that ran it.
      const optional = params.action === "batch" || params.action === "batch_cancel" || params.action === "status" || params.action === "roles" || (params.action === "result" && !!params.task_id);
      if (!optional && !params.member) throw new Error(`Action "${params.action}" needs a member name.`);
      const name = params.member as string;

      switch (params.action) {
        case "batch": {
          const batch = batches.create(params.expected_members ?? [], ownerSessionId, ctx.cwd);
          return ok(`Batch ${batch.id} declared for ${Object.keys(batch.slots).join(", ")}. Pass batch_id to each required dispatch.`, { batchId: batch.id, batch });
        }
        case "batch_cancel":
          if (!params.batch_id) throw new Error('Action "batch_cancel" needs batch_id.');
          return cancelBatch(params.batch_id);
        case "open":
          return dispatchMember(name, params.batch_id, params.task, (epoch) => openMember({ ...params, member: name, epoch }, ctx, signal, onUpdate));
        case "roles": {
          const catalog = discoverRoles(ctx.cwd, params.trust === true);
          const lines = catalog.roles.map(
            (role) => {
              const skills = role.skills?.length ? ` [skills: ${role.skills.join(", ")}]` : "";
              return `${role.name} (${role.source})${skills}${role.description ? ` - ${role.description}` : ""}`;
            },
          );
          if (catalog.diagnostics.length) lines.push("", "Invalid roles:", ...catalog.diagnostics);
          return ok(lines.length ? lines.join("\n") : "No crew roles are available.", catalog);
        }
        case "adopt":
          return adoptMember({ member: name }, ctx, signal);
        case "ask":
          return dispatchMember(name, params.batch_id, params.task, (epoch) => askMember({ ...params, member: name, epoch }, ctx, signal, onUpdate));
        case "collect":
          return dispatchMember(name, undefined, undefined, (epoch) => collectMember({ member: name, retain: params.retain, epoch }, ctx, signal));
        case "result":
          return readResult(
            { member: params.member, section: params.section, max_bytes: params.max_bytes, task_id: params.task_id },
            ctx,
            signal,
          );
        case "status":
          if (params.batch_id) { await reconcileBatches(); return batchStatus(params.batch_id); }
          return statusCrew(ctx, signal);
        case "trace":
          return traceMember({ member: name, lines: params.lines }, signal);
        case "keys":
          return keysMember({ member: name, keys: params.keys }, signal);
        case "close":
          return dispatchMember(name, undefined, undefined, () => closeMember({ member: name, force: params.force }, ctx, signal));
        default:
          throw new Error(`Unknown action "${params.action}".`);
      }
    },

    renderCall(args, theme, context) {
      const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      let content = theme.fg("toolTitle", theme.bold("crew "));
      content += theme.fg("accent", String(args?.action ?? "?"));
      if (args?.member) content += " " + theme.fg("muted", String(args.member));
      if (args?.batch_id) content += " " + theme.fg("dim", `[batch ${String(args.batch_id)}]`);
      if (args?.expected_members) content += " " + theme.fg("muted", args.expected_members.join(" "));
      if (args?.role) content += " " + theme.fg("accent", `(${String(args.role)})`);
      if (args?.retain) content += " " + theme.fg("dim", "[retain]");
      if (args?.worktree) content += " " + theme.fg("dim", "[worktree]");
      if (args?.task) {
        const task = String(args.task);
        const preview = task.replace(/\s+/g, " ");
        content += context.expanded
          ? `\n\n${theme.fg("muted", "Task")}\n${task}`
          : " " + theme.fg("dim", `"${preview.length > 60 ? `${preview.slice(0, 60)}...` : preview}"`);
        if (context.expanded && args?.context) {
          content += `\n\n${theme.fg("muted", "Context")}\n${String(args.context)}`;
        }
      }
      text.setText(content);
      return text;
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const body = result.content?.map((c: any) => c.text).join("\n") ?? "";
      if (isPartial) return new Text(theme.fg("warning", body || "working..."), 0, 0);

      const details = result.details as { blocked?: boolean; dirty?: boolean; display?: MarkdownDisplay } | undefined;
      if (details?.blocked || details?.dirty) return new Text(theme.fg("warning", body), 0, 0);
      if (context.isError) return new Text(theme.fg("error", body), 0, 0);

      if (details?.display) {
        const bodyLines = body.split("\n");
        const collapsedBody = bodyLines.length <= 8
          ? body
          : [...bodyLines.slice(0, 8), theme.fg("dim", `... ${bodyLines.length - 8} more lines`)].join("\n");
        if (!expanded) {
          return new Text(
            `${collapsedBody}\n\n${theme.fg("muted", `${details.display.kind}: ${details.display.path}`)}\n${theme.fg("dim", details.display.preview)}`,
            0,
            0,
          );
        }

        const container = new Container();
        if (body) container.addChild(new Text(body, 0, 0));
        container.addChild(new Text(theme.fg("muted", `${details.display.kind}: ${details.display.path}`), 0, 1));
        try {
          container.addChild(new Markdown(readDisplayMarkdown(context.cwd, details.display.path), 0, 0, getMarkdownTheme()));
        } catch (error) {
          container.addChild(new Text(theme.fg("error", (error as Error).message), 0, 0));
        }
        return container;
      }

      const lines = body.split("\n");
      if (expanded || lines.length <= 8) return new Text(body, 0, 0);
      return new Text([...lines.slice(0, 8), theme.fg("dim", `... ${lines.length - 8} more lines`)].join("\n"), 0, 0);
    },
  });

  // -------------------------------------------------------------- command

  pi.registerCommand("crew", {
    description: "List the open crew, or close every member with /crew close",
    handler: async (args, ctx) => {
      if (!inHerdr()) {
        ctx.ui.notify("Not running inside Herdr.", "error");
        return;
      }

      if (args.trim() === "close") {
        const open = registry.openMembers();
        if (!open.length) {
          ctx.ui.notify("No member is open.", "info");
          return;
        }
        const confirmed = await ctx.ui.confirm("Close members", `Close ${open.length} member(s)?`);
        if (!confirmed) return;
        let failed = 0;
        for (const member of open) {
          await dispatchMember(member.name, undefined, undefined, () => closeMember({ member: member.name }, ctx)).catch((error: Error) => {
            failed += 1;
            ctx.ui.notify(`${member.name}: ${error.message}`, "error");
          });
        }
        ctx.ui.notify(failed ? `${failed} member(s) remain open. Inspect the errors.` : "Members closed.", failed ? "warning" : "info");
        return;
      }

      const result = await statusCrew(ctx);
      ctx.ui.notify(result.content[0]!.text, "info");
    },
  });
}
