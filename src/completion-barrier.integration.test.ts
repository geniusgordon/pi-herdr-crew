import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import ts from "typescript";
import { OwnershipStore } from "./ownership.ts";

// Compile the real extension into an isolated directory with normal package resolution.
async function harness(startup?: { provider: string; id: string; unknown?: boolean; wrongSession?: boolean }) {
  const root = await mkdtemp(join(process.cwd(), ".crew-test-"));
  const compiled = join(root, "compiled");
  await mkdir(compiled);
  for (const name of await readdir(join(process.cwd(), "src"))) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
    const source = await readFile(join(process.cwd(), "src", name), "utf8");
    await writeFile(join(compiled, name.replace(/\.ts$/, ".js")), ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText);
  }
  const { default: extension } = await import(pathToFileURL(join(compiled, "index.js")).href);
  const ownership = new OwnershipStore(join(root, "ownership"));
  const entries: any[] = [];
  const messages: any[] = [];
  const handlers = new Map<string, Function>();
  const agents = new Map<string, any>();
  let tool: any;
  let commandHandler: any;
  const notices: string[] = [];
  let nextPane = 0;
  let promptFailure: string | undefined;
  let startupGate: Promise<void> | undefined;
  const commands: string[][] = [];
  let closeFailure = false;
  let closeGate: Promise<void> | undefined;
  let paneCount = 1;
  let getFailure = false;
  let sendHook: (() => void) | undefined;
  let promptHook: (() => Promise<void>) | undefined;
  let getHook: (() => Promise<void>) | undefined;
  const oldEnv = { HERDR_ENV: process.env.HERDR_ENV, HERDR_PANE_ID: process.env.HERDR_PANE_ID, HERDR_WORKSPACE_ID: process.env.HERDR_WORKSPACE_ID };
  Object.assign(process.env, { HERDR_ENV: "1", HERDR_PANE_ID: "parent", HERDR_WORKSPACE_ID: "workspace" });
  const ctx: any = { cwd: root, ui: { setStatus() {}, confirm: async () => true, notify: (text: string) => notices.push(text) },
    sessionManager: { getSessionId: () => "parent", getEntries: () => entries, getBranch: () => entries } };
  const pi: any = {
    on: (name: string, handler: Function) => handlers.set(name, handler),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data: structuredClone(data) }),
    sendMessage: (message: unknown, options: unknown) => { messages.push({ message, options }); sendHook?.(); },
    registerTool: (definition: unknown) => { tool = definition; },
    registerCommand: (_name: string, definition: any) => { commandHandler = definition.handler; },
    exec: async (_command: string, args: string[]) => {
      commands.push(args);
      let result: any = {};
      const command = args.slice(0, 2).join(" ");
      if (command === "agent list") result = { agents: [...agents.values()] };
      else if (command === "agent get") {
        if (getFailure) {
          getFailure = false;
          return { code: 1, stdout: JSON.stringify({ error: { code: "timeout", message: "temporary timeout" } }), stderr: "" };
        }
        const hook = getHook;
        getHook = undefined;
        await hook?.();
        result = { agent: agents.get(args[2]!) };
      }
      else if (command === "worktree list") result = { worktrees: [] };
      else if (command === "worktree create") {
        result = { root_pane: { pane_id: "work-pane" }, workspace: { workspace_id: "tree" },
          worktree: { path: join(root, "dirty-tree"), branch: "crew/work" } };
      } else if (command === "worktree remove") {
        return { code: 1, stdout: JSON.stringify({ error: { code: "dirty_worktree_requires_force", message: "dirty" } }), stderr: "" };
      } else if (command === "tab create") {
        const pane = `pane-${++nextPane}`;
        result = { root_pane: { pane_id: pane }, tab: { tab_id: `tab-${nextPane}`, workspace_id: "workspace" } };
      } else if (command === "agent start") {
        await startupGate;
        const name = args[2]!;
        const sessionPath = join(root, `${name}.jsonl`);
        await writeFile(sessionPath, "");
        if (startup && args.includes("--crew-model-check")) {
          const child = await import(pathToFileURL(join(compiled, "result-tool.js")).href);
          const events = new Map<string, Function>();
          child.default({
            registerFlag() {}, registerTool() {},
            getFlag: (name: string) => args[args.indexOf(`--${name}`) + 1],
            on: (name: string, handler: Function) => events.set(name, handler),
          });
          const ctx = {
            model: { provider: "vendor", id: "vendor/model-v1.2" },
            modelRegistry: { getAll: () => startup.unknown ? [] : [startup] },
            sessionManager: { getSessionFile: () => startup.wrongSession ? "different" : sessionPath },
          };
          await events.get("session_start")?.({ reason: "startup" }, ctx);
          ctx.model = startup;
          await events.get("resources_discover")!({ reason: "startup" }, ctx);
        }
        const agent = { name, pane_id: args[args.indexOf("--pane") + 1], workspace_id: "workspace", cwd: root,
          agent_status: "idle", agent_session: { value: sessionPath } };
        agents.set(name, agent);
        result = { agent };
      } else if (command === "agent prompt") {
        await promptHook?.();
        if (promptFailure) return { code: 1, stdout: JSON.stringify({ error: { code: promptFailure, message: "prompt failed" } }), stderr: "" };
        agents.get(args[2]!)!.agent_status = "working";
      } else if (command === "pane read") return { code: 0, stdout: "approval", stderr: "" };
      else if (command === "tab get") result = { tab: { pane_count: paneCount } };
      else if (command === "tab close" || command === "pane close") {
        await closeGate;
        if (closeFailure) return { code: 1, stdout: JSON.stringify({ error: { code: "timeout", message: "close failed" } }), stderr: "" };
        for (const [name, agent] of agents) {
          if ((command === "pane close" ? agent.pane_id : `tab-${agent.pane_id.split("-")[1]}`) === args[2]) agents.delete(name);
        }
      }
      return { code: 0, stdout: JSON.stringify({ result }), stderr: "" };
    },
  };
  extension(pi, join(root, "ownership"));
  await handlers.get("session_start")!({}, ctx);
  const call = (args: any) => tool.execute("test", args, undefined, undefined, ctx);
  const finish = async (name: string) => {
    const record = await ownership.get(name);
    const pending = (record!.member as any).pending;
    await writeFile(pending.result, `# Result\n${name} verified\n`);
    await writeFile(agents.get(name)!.agent_session.value, JSON.stringify({ type: "custom", customType: "zentui-turn-summary", data: {} }) + "\n");
    agents.get(name)!.agent_status = "idle";
  };
  return { call, finish, entries, messages, handlers, agents, ctx, ownership, commands, notices,
    command: (args: string) => commandHandler(args, ctx),
    failClose: () => { closeFailure = true; },
    pauseClose: (gate: Promise<void>) => { closeGate = gate; },
    splitTab: () => { paneCount = 2; },
    onPrompt: (hook: () => Promise<void>) => { promptHook = hook; },
    onSend: (hook: () => void) => { sendHook = hook; },
    failNextGet: () => { getFailure = true; },
    onNextGet: (hook: () => Promise<void>) => { getHook = hook; },
    pauseStartup: (gate: Promise<void>) => { startupGate = gate; },
    failPrompt: (code: string) => { promptFailure = code; },
    cleanup: async () => {
      await handlers.get("session_shutdown")!({}, ctx);
      for (const [key, value] of Object.entries(oldEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 6_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "notification did not arrive");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("only Pi open can disable built-in MCP, independently of project trust", async () => {
  const h = await harness();
  try {
    const request = { action: "open", member: "local", mcp: false };
    await assert.rejects(h.call({ ...request, action: "ask" }), /Only open accepts mcp/);
    await assert.rejects(h.call({ ...request, kind: "claude", mcp: true }), /Only Pi members/);
    assert.ok(!h.commands.some((args) => args[1] === "create"));
    await h.call(request);
    await h.call({ ...request, member: "trusted", kind: "pi", trust: true, worktree: true });
    await h.call({ ...request, member: "configured", mcp: true });
    await h.call({ action: "open", member: "default" });
    const starts = h.commands.filter((args) => args[1] === "start");
    assert.deepEqual(starts.map((args) => args.slice(args.indexOf("--") + 1, args.indexOf("--name"))), [
      ["--no-approve", "--no-mcp"],
      ["--approve", "--no-mcp"],
      ["--no-approve"],
      ["--no-approve"],
    ]);
    assert.ok(starts.every((args) => args.includes("--extension")));
  } finally { await h.cleanup(); }
});

test("open verifies an exact Pi startup model before dispatch and leaves defaults alone", async () => {
  const startup = { provider: "vendor", id: "vendor/model-v1.2", unknown: false, wrongSession: false };
  const h = await harness(startup);
  const home = process.env.HOME;
  process.env.HOME = h.ctx.cwd;
  try {
    const request = { action: "open", member: "selected", model: "vendor/vendor/model-v1.2", task: "audit" };
    for (const model of ["", "bare", "p/*", "p/id:high", "p/--flag", "p/a b"]) {
      await assert.rejects(h.call({ ...request, model }), /exact provider/);
    }
    await assert.rejects(h.call({ ...request, kind: "claude" }), /Only Pi/);
    await assert.rejects(h.call({ ...request, action: "ask" }), /Only open/);
    assert.ok(!h.commands.some((args) => args[1] === "create"));
    for (const mismatch of [{ provider: "other" }, { id: "org/model-v1" }, { unknown: true }, { wrongSession: true }]) {
      const original = { ...startup };
      Object.assign(startup, mismatch);
      await assert.rejects(h.call(request), /did not confirm/);
      assert.equal(h.agents.has(request.member), false);
      assert.equal(await h.ownership.get(request.member), undefined);
      Object.assign(startup, original);
    }
    await assert.rejects(
      h.call({ ...request, member: "work", worktree: true, model: "vendor/@cf/other" }),
      /did not confirm.*dirty-tree/,
    );
    const removal = h.commands.find((args) => args[0] === "worktree" && args[1] === "remove");
    assert.ok(removal && !removal.includes("--force"));
    assert.equal(await h.ownership.get("work"), undefined);
    assert.ok(!h.commands.some((args) => args[1] === "prompt"));
    await h.call(request);
    const start = h.commands.filter((args) => args[1] === "start").at(-1)!;
    const pos = start.indexOf("--provider");
    assert.ok(pos > start.indexOf("--"));
    assert.deepEqual(start.slice(pos, pos + 4), ["--provider", "vendor", "--model", "vendor/vendor/model-v1.2"]);
    assert.ok(h.commands.some((args) => args[1] === "prompt"));
    await h.call({ action: "open", member: "usual" });
    const usual = h.commands.filter((args) => args[1] === "start").at(-1)!;
    assert.ok(!usual.some((arg) => ["--provider", "--model", "--crew-model-check"].includes(arg)));
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    await h.cleanup();
  }
});

test("collect closes the member and leaves its result readable by task id", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task_id: "audit", task: "audit" });
    await h.finish("api");
    const collected = await h.call({ action: "collect", member: "api" });
    assert.equal(collected.details.collected, true);
    assert.equal(collected.details.closed, true);
    assert.equal(h.agents.has("api"), false);
    assert.equal(await h.ownership.get("api"), undefined);
    const result = await h.call({ action: "result", task_id: "audit", section: "Result" });
    assert.match(result.content[0].text, /api verified/);
    await h.call({ action: "open", member: "api", task: "new task" });
  } finally { await h.cleanup(); }
});

test("retain keeps the member available for another task", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task: "audit" });
    await h.finish("api");
    const collected = await h.call({ action: "collect", member: "api", retain: true });
    assert.equal(collected.details.closed, false);
    assert.equal(h.agents.has("api"), true);
    await h.call({ action: "ask", member: "api", task_id: "follow-up", task: "check" });
    assert.equal((await h.ownership.get("api"))!.member && ((await h.ownership.get("api"))!.member as any).pending.taskId, "follow-up");
  } finally { await h.cleanup(); }
});

test("cleanup failure preserves collection and permits explicit close", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task: "audit" });
    await h.finish("api");
    h.failClose();
    const collected = await h.call({ action: "collect", member: "api" });
    assert.equal(collected.details.collected, true);
    assert.equal(collected.details.closed, false);
    assert.match(collected.details.cleanupError, /close failed/);
    assert.equal(((await h.ownership.get("api"))!.member as any).pending, undefined);
    assert.match(collected.content[0].text, /action "close"/);
    assert.match((await h.call({ action: "result", task_id: "api", section: "Result" })).content[0].text, /api verified/);
  } finally { await h.cleanup(); }
});

test("collection blocks a new dispatch until pane closure finishes", async () => {
  const h = await harness();
  let resume!: () => void;
  try {
    await h.call({ action: "open", member: "api", task: "audit" });
    await h.finish("api");
    h.pauseClose(new Promise<void>((resolve) => { resume = resolve; }));
    const collection = h.call({ action: "collect", member: "api" });
    await waitFor(() => h.commands.some((args) => args[0] === "tab" && args[1] === "close"));
    await assert.rejects(h.call({ action: "ask", member: "api", task: "next" }), /in progress/);
    resume();
    assert.equal((await collection).details.closed, true);
  } finally { resume?.(); await h.cleanup(); }
});

test("inline collection closes the pane only after the settled window", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task: "one line", inline: true });
    const agent = h.agents.get("api")!;
    await writeFile(agent.agent_session.value, JSON.stringify({ type: "message", message: {
      role: "assistant", content: [{ type: "text", text: "DONE - verified" }], stopReason: "stop",
    } }) + "\n" + JSON.stringify({ type: "custom", customType: "zentui-turn-summary", data: {} }) + "\n");
    agent.agent_status = "idle";
    assert.equal((await h.call({ action: "collect", member: "api" })).details.pending, true);
    await waitFor(() => h.messages.some((item) => item.message.details?.state === "done"));
    const collected = await h.call({ action: "collect", member: "api" });
    assert.equal(collected.details.closed, true);
    assert.equal(collected.details.final, "DONE - verified");
  } finally { await h.cleanup(); }
});

test("failed explicit close restores completion notifications", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task: "audit" });
    h.failClose();
    await assert.rejects(h.call({ action: "close", member: "api" }), /close failed/);
    await h.finish("api");
    await waitFor(() => h.messages.some((item) => item.message.details?.state === "done"));
    assert.equal(h.agents.has("api"), true);
  } finally { await h.cleanup(); }
});

test("command close cannot bypass an active collection", async () => {
  const h = await harness();
  let resume!: () => void;
  try {
    await h.call({ action: "open", member: "api", task: "audit" });
    await h.finish("api");
    h.pauseClose(new Promise<void>((resolve) => { resume = resolve; }));
    const collection = h.call({ action: "collect", member: "api" });
    await waitFor(() => h.commands.some((args) => args[0] === "tab" && args[1] === "close"));
    await h.command("close");
    assert.ok(h.notices.some((text) => /in progress/.test(text)));
    assert.ok(h.notices.some((text) => /remain open/.test(text)));
    assert.equal(h.commands.filter((args) => args[0] === "tab" && args[1] === "close").length, 1);
    resume();
    assert.equal((await collection).details.closed, true);
  } finally { resume?.(); await h.cleanup(); }
});

test("pending and blocked tasks keep their panes", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task: "audit" });
    assert.equal((await h.call({ action: "collect", member: "api" })).details.pending, true);
    h.agents.get("api")!.agent_status = "blocked";
    assert.equal((await h.call({ action: "collect", member: "api" })).details.blocked, true);
    assert.equal(h.commands.some((args) => args[1] === "close"), false);
  } finally { await h.cleanup(); }
});

test("auto-close preserves worktrees and other panes", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task: "audit" });
    const record = (await h.ownership.get("api"))!;
    const member = { ...(record.member as any), worktree: { path: join(h.ctx.cwd, "worktree"), branch: "crew/api", workspaceId: "worktree-workspace" } };
    await h.ownership.saveMember(record, member);
    h.entries.push({ type: "custom", customType: "herdr-crew", data: member });
    await h.handlers.get("session_start")!({}, h.ctx);
    h.splitTab();
    await h.finish("api");
    assert.equal((await h.call({ action: "collect", member: "api" })).details.closed, true);
    assert.ok(h.commands.some((args) => args[0] === "pane" && args[1] === "close"));
    assert.equal(h.commands.some((args) => args[0] === "worktree" && args[1] === "remove"), false);
    assert.equal(h.commands.some((args) => args[0] === "tab" && args[1] === "close"), false);
  } finally { await h.cleanup(); }
});

test("real extension routes grouped completion once and preserves ordinary notifications", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api", "tests"] })).details;
    await Promise.all(["api", "tests"].map((member) => h.call({ action: "open", member, batch_id: batchId, task: "audit" })));
    await h.finish("api");
    await h.call({ action: "collect", member: "api" });
    assert.equal(h.messages.length, 0);
    await h.finish("tests");
    await waitFor(() => h.messages.some((item) => item.message.customType === "herdr-crew-batch"));
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].message.details.allDone, true);
    assert.deepEqual(h.messages[0].options, { deliverAs: "followUp", triggerTurn: true });
    await h.call({ action: "open", member: "ordinary", task: "audit" });
    await h.finish("ordinary");
    await waitFor(() => h.messages.length === 2);
    assert.equal(h.messages[1].message.customType, "herdr-crew-event");
  } finally { await h.cleanup(); }
});

test("cancellation releases silently completed members without closing children", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api", "later"] })).details;
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    await h.finish("api");
    await h.call({ action: "status", batch_id: batchId });
    assert.equal(h.messages.length, 0);
    await h.call({ action: "batch_cancel", batch_id: batchId });
    await waitFor(() => h.messages.length === 1);
    assert.equal(h.messages[0].message.customType, "herdr-crew-event");
    assert.equal(h.agents.has("api"), true);
  } finally { await h.cleanup(); }
});

test("confirmed dispatch failure settles the batch as unsuccessful", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    h.failPrompt("agent_blocked");
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].message.details.allDone, false);
    assert.equal(h.messages[0].message.details.slots.api.state, "dispatch-failed");
  } finally { await h.cleanup(); }
});

test("blocker attention remains immediate and deduplicated before aggregate completion", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    h.agents.get("api")!.agent_status = "blocked";
    await waitFor(() => h.messages.length === 1);
    assert.equal(h.messages[0].message.details.state, "blocked");
    await h.call({ action: "status", batch_id: batchId });
    assert.equal(h.messages.length, 1);
    await h.finish("api");
    await waitFor(() => h.messages.length === 2);
    assert.equal(h.messages[1].message.customType, "herdr-crew-batch");
  } finally { await h.cleanup(); }
});

test("ambiguous dispatch remains tracked and concurrent dispatch cannot overwrite it", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    h.failPrompt("timeout");
    const dispatches = await Promise.allSettled([
      h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" }),
      h.call({ action: "open", member: "api", task: "duplicate" }),
    ]);
    assert.equal(dispatches[0].status, "rejected");
    assert.equal(dispatches[1].status, "rejected");
    const status = await h.call({ action: "status", batch_id: batchId });
    assert.equal(status.details.batch.slots.api.state, "dispatch-uncertain");
    assert.equal(h.messages.length, 0);
    await h.finish("api");
    await h.call({ action: "collect", member: "api" });
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].message.details.allDone, true);
  } finally { await h.cleanup(); }
});

test("reload restores collected outcomes and successful close settles an unresolved slot", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api", "tests"] })).details;
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    await h.call({ action: "open", member: "tests", batch_id: batchId, task: "audit" });
    await h.finish("api");
    await h.call({ action: "collect", member: "api" });
    await h.handlers.get("session_shutdown")!({}, h.ctx);
    await h.handlers.get("session_start")!({}, h.ctx);
    await h.call({ action: "close", member: "tests" });
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].message.details.allDone, false);
    assert.equal(h.messages[0].message.details.slots.api.state, "done");
    assert.equal(h.messages[0].message.details.slots.tests.state, "closed");
  } finally { await h.cleanup(); }
});

test("cancellation during startup releases the forthcoming task to ordinary notification", async () => {
  const h = await harness();
  let resume!: () => void;
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    h.pauseStartup(new Promise<void>((resolve) => { resume = resolve; }));
    const dispatch = h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    await waitFor(() => h.entries.some((entry) => entry.data?.slots?.api?.state === "preparing"));
    await h.call({ action: "batch_cancel", batch_id: batchId });
    resume();
    await dispatch;
    await h.finish("api");
    await waitFor(() => h.messages.length === 1);
    assert.equal(h.messages[0].message.customType, "herdr-crew-event");
  } finally { resume?.(); await h.cleanup(); }
});

test("ownership transfer terminates the old batch rather than following the child", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    const record = await h.ownership.get("api");
    await h.ownership.transfer(record!, "foreign");
    await waitFor(() => h.messages.some((item) => item.message.customType === "herdr-crew-batch"));
    const aggregate = h.messages.find((item) => item.message.customType === "herdr-crew-batch");
    assert.equal(aggregate.message.details.slots.api.state, "ownership-lost");
    assert.equal(aggregate.message.details.allDone, false);
  } finally { await h.cleanup(); }
});

test("ordinary status records ownership loss and immediate attention before removal", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api", "later"] })).details;
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    await h.ownership.transfer((await h.ownership.get("api"))!, "foreign");
    await h.call({ action: "status" });
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].message.details.state, "ownership-lost");
    await h.call({ action: "status", batch_id: batchId });
    assert.equal(h.messages.length, 1);
  } finally { await h.cleanup(); }
});

test("confirmed CLI rejection clears pending and reports dispatch failure", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    h.failPrompt("cli_usage");
    await assert.rejects(h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" }), /prompt failed/);
    assert.equal((h.messages[0].message.details.slots.api).state, "dispatch-failed");
    assert.equal((await h.ownership.get("api"))!.member && ( (await h.ownership.get("api"))!.member as any).pending, undefined);
  } finally { await h.cleanup(); }
});

test("temporary child-state query failure preserves the batch until completion", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    h.failNextGet();
    const status = await h.call({ action: "status", batch_id: batchId });
    assert.equal(status.details.batch.slots.api.state, "running");
    assert.equal(h.messages.length, 0);
    await h.finish("api");
    await h.call({ action: "collect", member: "api" });
    assert.equal(h.messages[0].message.details.allDone, true);
  } finally { await h.cleanup(); }
});

test("transfer between observation and completion lock records ownership loss", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    await h.finish("api");
    h.onNextGet(async () => { await h.ownership.transfer((await h.ownership.get("api"))!, "foreign"); });
    await waitFor(() => h.messages.some((item) => item.message.customType === "herdr-crew-batch"));
    assert.equal(h.messages.find((item) => item.message.customType === "herdr-crew-batch").message.details.slots.api.state, "ownership-lost");
  } finally { await h.cleanup(); }
});

test("branch change during startup does not dispatch an abandoned batch task", async () => {
  const h = await harness();
  let resume!: () => void;
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    h.pauseStartup(new Promise<void>((resolve) => { resume = resolve; }));
    const dispatch = h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    const rejected = assert.rejects(dispatch, /no longer on the active branch/);
    await waitFor(() => h.entries.some((entry) => entry.data?.slots?.api?.state === "preparing"));
    h.entries.length = 0;
    await h.handlers.get("session_tree")!({}, h.ctx);
    resume();
    await rejected;
    assert.equal(h.agents.get("api")!.agent_status, "idle");
    assert.equal(h.messages.length, 0);
  } finally { resume?.(); await h.cleanup(); }
});

test("tree navigation never turns abandoned batch children into individual notifications", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    h.entries.length = 0;
    await h.handlers.get("session_tree")!({}, h.ctx);
    await h.finish("api");
    await h.call({ action: "status" });
    assert.equal(h.messages.length, 0);
  } finally { await h.cleanup(); }
});

test("deadline wakes the parent once, survives reload, and keeps later completion", async () => {
  const h = await harness();
  const events = (state: string) => h.messages.filter((item) => item.message.details?.state === state);
  try {
    await h.call({ action: "open", member: "api", task: "audit", deadline_seconds: 1.5 });
    await h.handlers.get("session_shutdown")!({}, h.ctx);
    await h.handlers.get("session_start")!({}, h.ctx);
    assert.equal(h.messages.length, 0);
    await waitFor(() => events("deadline").length === 1);
    assert.match(events("deadline")[0].message.content, /Observed state: working/);
    await h.handlers.get("session_shutdown")!({}, h.ctx);
    await h.handlers.get("session_start")!({}, h.ctx);
    await h.finish("api");
    await waitFor(() => events("done").length === 1);
    assert.equal(h.messages.length, 2);
  } finally { await h.cleanup(); }
});

test("a task that settles or is collected before its deadline sends no reminder", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task: "audit", deadline_seconds: 1 });
    await h.finish("api");
    await h.call({ action: "collect", member: "api", retain: true });
    await h.call({ action: "ask", member: "api", task: "again" });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assert.equal(h.messages.length, 0);
  } finally { await h.cleanup(); }
});

test("a grouped deadline reminds without settling the batch", async () => {
  const h = await harness();
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api"] })).details;
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit", deadline_seconds: 0.5 });
    await waitFor(() => h.messages.length === 1);
    assert.equal(h.messages[0].message.details.state, "deadline");
    assert.equal((await h.call({ action: "status", batch_id: batchId })).details.batch.slots.api.state, "running");
    await h.finish("api");
    await waitFor(() => h.messages.length === 2);
    assert.equal(h.messages[1].message.details.allDone, true);
  } finally { await h.cleanup(); }
});

test("deadline input is rejected before a pane opens", async () => {
  const h = await harness();
  try {
    for (const deadline_seconds of [0, -1, Infinity, NaN]) {
      await assert.rejects(h.call({ action: "open", member: "api", task: "audit", deadline_seconds }), /positive number/);
    }
    await assert.rejects(h.call({ action: "open", member: "api", deadline_seconds: 5 }), /with a task accepts/);
    await assert.rejects(h.call({ action: "collect", member: "api", deadline_seconds: 5 }), /with a task accepts/);
    assert.ok(!h.commands.some((args) => args[1] === "create"));
  } finally { await h.cleanup(); }
});

test("result returns a small result whole and lists sections of a large one", async () => {
  const h = await harness();
  try {
    const opened = await h.call({ action: "open", member: "api", task_id: "audit", task: "audit" });
    const path = join(h.ctx.cwd, ".pi/crew/audit/result.md");
    assert.ok(opened.content[0].text.includes(`It writes ${path}.`));
    await h.finish("api");
    const collected = await h.call({ action: "collect", member: "api" });
    assert.ok(collected.content[0].text.includes(`Result: ${path} (`));
    assert.equal((await h.call({ action: "result", task_id: "audit" })).content[0].text, "# Result\napi verified\n");
    const limited = (await h.call({ action: "result", task_id: "audit", max_bytes: 5 })).content[0].text;
    assert.match(limited, /Sections:/);
    assert.doesNotMatch(limited, /api verified/);
  } finally { await h.cleanup(); }
});

test("collect prints the cleanup command for a preserved worktree", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "work", worktree: true, task: "edit" });
    await h.finish("work");
    const text = (await h.call({ action: "collect", member: "work" })).content[0].text;
    assert.ok(text.includes(`git -C '${h.ctx.cwd}' worktree remove '${join(h.ctx.cwd, "dirty-tree")}' && git -C '${h.ctx.cwd}' branch -d 'crew/work'`));
  } finally { await h.cleanup(); }
});

test("a reload between the send and the ownership write does not repeat the reminder", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task: "audit", deadline_seconds: 0.5 });
    let reload: Promise<unknown> | undefined;
    h.onSend(() => { reload ??= Promise.resolve().then(() => h.handlers.get("session_start")!({}, h.ctx)); });
    await waitFor(() => h.messages.length === 1);
    await reload;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assert.equal(h.messages.length, 1);
  } finally { await h.cleanup(); }
});

test("a blocked task gets its deadline reminder only after it is live again", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task: "audit", deadline_seconds: 2 });
    h.agents.get("api")!.agent_status = "blocked";
    await waitFor(() => h.messages.length === 1);
    assert.equal(h.messages[0].message.details.state, "blocked");
    // Keep the state query failing across the deadline.
    const failing = setInterval(() => h.failNextGet(), 5);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    clearInterval(failing);
    assert.equal(h.messages.length, 1);
    h.agents.get("api")!.agent_status = "working";
    await waitFor(() => h.messages.length === 2);
    assert.equal(h.messages[1].message.details.state, "deadline");
  } finally { await h.cleanup(); }
});

test("a pane refresh during a reminder keeps the sent marker", async () => {
  const h = await harness();
  let resume!: () => void;
  try {
    await h.call({ action: "open", member: "api", task: "audit", deadline_seconds: 1 });
    // Let the first watcher query pass, so the hook holds the trace lookup.
    await new Promise((resolve) => setTimeout(resolve, 300));
    h.onNextGet(() => new Promise<void>((resolve) => { resume = resolve; }));
    const trace = h.call({ action: "trace", member: "api" });
    await waitFor(() => h.messages.length === 1);
    h.agents.get("api")!.pane_id = "pane-moved";
    resume();
    await trace;
    const member = h.entries.filter((entry) => entry.customType === "herdr-crew").at(-1).data;
    assert.equal(member.paneId, "pane-moved");
    assert.equal(member.pending.deadlineNotified, true);
  } finally { resume?.(); await h.cleanup(); }
});

test("a failed ownership write after the send is repaired without a second reminder", async () => {
  const h = await harness();
  try {
    await h.call({ action: "open", member: "api", task: "audit", deadline_seconds: 0.5 });
    const append = h.entries.push.bind(h.entries);
    let failed = false;
    h.entries.push = (...items: any[]) => {
      const length = append(...items);
      if (!failed && items[0].data?.pending?.deadlineNotified) { failed = true; throw new Error("injected write failure"); }
      return length;
    };
    await waitFor(() => failed);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assert.equal(h.messages.length, 1);
    assert.equal(((await h.ownership.get("api"))!.member as any).pending.deadlineNotified, true);
  } finally { await h.cleanup(); }
});

test("batch cancellation and a pane refresh keep a reminder that is sent while their writes wait", async () => {
  const h = await harness();
  let release!: () => void;
  try {
    const { batchId } = (await h.call({ action: "batch", expected_members: ["api", "tests"] })).details;
    await h.call({ action: "open", member: "api", batch_id: batchId, task: "audit" });
    await h.call({ action: "open", member: "tests", batch_id: batchId, task: "audit", deadline_seconds: 1 });
    // Hold the first member's record, so cancellation waits across the second deadline.
    const record = (await h.ownership.get("api"))!;
    const held = h.ownership.runIfCurrent(record, () => new Promise<void>((resolve) => { release = resolve; }));
    await waitFor(() => !!release);
    const cancelled = h.call({ action: "batch_cancel", batch_id: batchId });
    h.agents.get("tests")!.pane_id = "pane-moved";
    const trace = h.call({ action: "trace", member: "tests" });
    await waitFor(() => h.messages.length === 1);
    release();
    await Promise.all([held, cancelled, trace]);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assert.equal(h.messages.length, 1);
    const saved = (await h.ownership.get("tests"))!.member as any;
    assert.equal(saved.paneId, "pane-moved");
    assert.equal(saved.pending.deadlineNotified, true);
    assert.equal(saved.pending.batchId, undefined);
    await h.finish("tests");
    await waitFor(() => h.messages.length === 2);
    assert.equal(h.messages[1].message.details.state, "done");
  } finally { release?.(); await h.cleanup(); }
});

test("a dispatch rollback that cannot reach the ownership record is reported", async () => {
  const h = await harness();
  try {
    h.failPrompt("agent_blocked");
    // Replace the record with a directory, so the rollback write fails.
    h.onPrompt(async () => {
      const record = join(h.ctx.cwd, "ownership", "api.json");
      await rm(record);
      await mkdir(record);
    });
    await assert.rejects(h.call({ action: "open", member: "api", task: "audit" }), /EISDIR/);
    const member = h.entries.filter((entry) => entry.customType === "herdr-crew").at(-1).data;
    assert.equal(member.pending, undefined);
  } finally { await h.cleanup(); }
});
