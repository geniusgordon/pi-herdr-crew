import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { publishResult } from "./result-publish.js";

const flag = "crew-model-check";

function receiptPath(id: string): string {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid crew model check ID.");
  return join(homedir(), ".pi", "agent", "crew", "model-checks", `${id}.json`);
}

export function modelArgs(model: string, kind: string, id: string): string[] {
  if (kind !== "pi") throw new Error("Only Pi members support model selection.");
  if (!/^[a-zA-Z0-9_][\w.-]*(?:\/@?[a-zA-Z0-9_][\w.@-]*)+$/.test(model)) {
    throw new Error("Use an exact provider/model ID without patterns or a thinking suffix.");
  }
  const slash = model.indexOf("/");
  return ["--provider", model.slice(0, slash), "--model", model, `--${flag}`, id];
}

// Pi can resolve a partial CLI name or synthesize an unknown ID. Check the child's own catalog.
export function reportStartupModel(pi: ExtensionAPI): void {
  pi.registerFlag(flag, { type: "string", description: "Crew startup model check ID" });
  let reported = false;
  // Resources discovery follows every session_start handler, including those that change the model.
  pi.on("resources_discover", async (event, ctx) => {
    if (event.reason !== "startup") return;
    const id = pi.getFlag(flag);
    if (reported || typeof id !== "string" || !id) return;
    reported = true;
    const model = ctx.model;
    const known = model && ctx.modelRegistry.getAll().some((m) => m.provider === model.provider && m.id === model.id);
    await publishResult(receiptPath(id), JSON.stringify({
      session: ctx.sessionManager.getSessionFile(),
      model: known ? `${model.provider}/${model.id}` : null,
    }));
  });
}

export async function verifyStartupModel(id: string, session: string, model: string, signal?: AbortSignal): Promise<void> {
  const path = receiptPath(id);
  const deadline = Date.now() + 10_000;
  for (;;) {
    signal?.throwIfAborted();
    let data: string;
    try {
      data = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (Date.now() >= deadline) throw new Error(`Pi did not confirm startup model ${model}.`);
      await delay(100, undefined, { signal });
      continue;
    }
    const receipt = JSON.parse(data);
    if (receipt.session !== session || receipt.model !== model) {
      throw new Error(`Pi did not confirm ${model} for this session (reported ${receipt.model ?? "unregistered model"}).`);
    }
    return;
  }
}

export async function clearModelCheck(id: string): Promise<void> {
  await rm(receiptPath(id), { force: true });
}
