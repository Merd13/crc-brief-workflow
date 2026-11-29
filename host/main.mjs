#!/usr/bin/env node
// The local helper. Chrome starts it when the CRC extension opens a native messaging port
// and closes its input when the port closes. It answers four requests: "ping", "instruction", "generate" and "ask".
// Standard output carries only framed messages; anything else goes to standard error.
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../lib/actions.mjs";
import { runCommand } from "../lib/inputs.mjs";
import { HostError, removeStaleRuns } from "./checkout.mjs";
import { ask } from "./ask.mjs";
import { builtInInstruction, claudeRunner, generate } from "./generate.mjs";
import { createDecoder, encodeMessage } from "./protocol.mjs";

/** Version of the message format. The extension can tell an old helper by it. */
export const HOST_VERSION = "4";

const isId = (value) => typeof value === "string" || typeof value === "number";
/** An error message is cut to this length, so an answer always fits in one message to Chrome. */
const MAX_ERROR_LENGTH = 4000;
const cut = (text) => (text.length > MAX_ERROR_LENGTH ? text.slice(0, MAX_ERROR_LENGTH) + "…" : text);

/**
 * Handles one request and sends its replies.
 * @param {unknown} message
 * @param {{ send: (message: object) => void, claudePath: string, run: Function, generate: Function, ask: Function, readInstruction: () => string,
 *           state: { controller?: AbortController, running?: "generate" | "ask" }, logError?: (error: unknown) => void }} context
 */
export async function handleMessage(message, context) {
  const { send } = context;
  if (typeof message !== "object" || message === null || Array.isArray(message) || !isId(message.id)) {
    send({ id: null, ok: false, error: { code: "invalid", message: "Malformed request." } });
    return;
  }
  const { id, type } = message;
  const fail = (code, text) => send({ id, ok: false, error: { code, message: cut(String(text)) } });

  if (type === "ping") {
    const claude = { path: context.claudePath, version: null };
    try {
      claude.version = String(await context.run(context.claudePath, ["--version"])).trim().split("\n")[0];
    } catch {
      claude.error = `Could not start Claude Code at ${context.claudePath}. Install it, then run the helper's installer again.`;
    }
    send({ id, ok: true, value: { hostVersion: HOST_VERSION, node: process.version, claude } });
    return;
  }

  if (type === "instruction") {
    try {
      send({ id, ok: true, value: { text: context.readInstruction() } });
    } catch (error) {
      (context.logError ?? console.error)(error);
      fail("unknown", "The local helper could not read its instruction.");
    }
    return;
  }

  if (type === "generate" || type === "ask") {
    // One run at a time per process.
    const { running } = context.state;
    if (running === "generate") return fail("busy", "The local helper is already writing a brief.");
    if (running === "ask") return fail("busy", "The local helper is already answering a question.");
    const controller = new AbortController();
    context.state.controller = controller;
    context.state.running = type;
    const onProgress = (stage) => send({ id, type: "progress", stage });
    try {
      if (type === "generate") {
        const result = await context.generate({
          pr: message.pr,
          token: message.token,
          model: message.model,
          instruction: message.instruction,
          // Only true asks for Learnings; anything else is the Checks-only default.
          learnings: message.learnings === true,
          signal: controller.signal,
          onProgress,
        });
        send({
          id,
          ok: true,
          value: { body: result.body, compact: result.compact, headSha: result.headSha, items: result.brief.items.length, stats: result.stats },
        });
      } else {
        // The message's "context" is the brief's summary. It is not the helper's context.
        const value = await context.ask({
          pr: message.pr,
          token: message.token,
          model: message.model,
          kind: message.kind,
          commit: message.commit,
          item: message.item,
          context: message.context,
          question: message.question,
          thread: message.thread,
          signal: controller.signal,
          onProgress,
        });
        send({ id, ok: true, value });
      }
    } catch (error) {
      if (error instanceof HostError) fail(error.code, error.message);
      else {
        // The details stay on this machine: they may hold local paths.
        (context.logError ?? console.error)(error);
        fail("unknown", "The local helper failed unexpectedly.");
      }
    } finally {
      context.state.controller = undefined;
      context.state.running = undefined;
    }
    return;
  }

  fail("invalid", "Unknown request type.");
}

/** Where the helper keeps its clones. */
export function cacheDirFor(platform, env, home) {
  if (platform === "darwin") return join(home, "Library", "Caches", "crc-brief-host");
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "crc-brief-host");
}

/**
 * Returns the one way the helper stops: it stops a running brief or question, waits until every request
 * has finished (a run deletes its checkout as it ends), then exits. Later calls do nothing more.
 * @param {{ state: { controller?: AbortController }, pending: Set<Promise<unknown>>, exit: (code: number) => void }} input
 * @returns {() => Promise<void>}
 */
export function shutdownOnce({ state, pending, exit }) {
  let stopping;
  return () => {
    stopping ??= (async () => {
      state.controller?.abort();
      await Promise.allSettled([...pending]);
      exit(0);
    })();
    return stopping;
  };
}

function main() {
  const flag = process.argv.indexOf("--claude");
  const claudePath = flag === -1 ? undefined : process.argv[flag + 1];
  // A full path only: a relative one would be looked up inside the pull request's checkout.
  if (!claudePath || !isAbsolute(claudePath)) {
    console.error("Usage: node host/main.mjs --claude <full path of the claude program>. Run host/install.mjs instead of starting this by hand.");
    process.exit(2);
  }
  const deps = {
    fetch,
    run: runCommand,
    runClaude: claudeRunner(claudePath),
    cacheDir: cacheDirFor(process.platform, process.env, homedir()),
    home: fileURLToPath(new URL("..", import.meta.url)),
    now: () => new Date().toISOString(),
  };
  removeStaleRuns(deps.cacheDir);
  const context = {
    send: (message) => process.stdout.write(encodeMessage(message)),
    claudePath,
    run: runCommand,
    generate: (input) => generate({ ...input, deps }),
    ask: (input) => ask({ ...input, deps }),
    readInstruction: () => builtInInstruction(deps.home),
    state: {},
  };
  const pending = new Set();
  const feed = createDecoder(
    (message) => {
      const work = handleMessage(message, context).catch((error) => console.error(error));
      pending.add(work);
      work.finally(() => pending.delete(work));
    },
    (error) => console.error(error.message),
  );
  process.stdin.on("data", feed);
  // The port closed (the extension disconnected, or Chrome quit), or the helper was told to stop
  // (Ctrl+C in a terminal): stop a running brief or question, let it remove its checkout, then leave.
  const shutdown = shutdownOnce({ state: context.state, pending, exit: (code) => process.exit(code) });
  process.stdin.on("end", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (isMain(import.meta.url)) main();
