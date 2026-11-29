#!/usr/bin/env node
// Asks the local helper one question about one item of a pull request's newest brief.
//   GH_TOKEN=$(gh auth token) node host/ask-cli.mjs --pr "<org>/<repo>#<number>"
//   GH_TOKEN=$(gh auth token) node host/ask-cli.mjs --pr "<org>/<repo>#<number>" --item <id> --question "<text>"
//       [--thread <file>] [--model <name>] [--claude <path>]
// Without --item, it lists the brief's items. Quote the --pr value: # breaks unquoted in some shells.
// With --thread, it reads earlier turns from the file and adds the new turn after a good answer.
// The token comes only from GH_TOKEN. It is never printed or written to a file, and the helper does not inherit GH_TOKEN.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseBriefFile } from "../contract/contract.mjs";
import { githubHeaders, isMain } from "../lib/actions.mjs";
import { parseAnswer } from "../lib/answer.mjs";
import { extractBrief } from "../lib/render.mjs";
import { createDecoder, encodeMessage } from "./protocol.mjs";

const USAGE = [
  "Usage: GH_TOKEN=$(gh auth token) node host/ask-cli.mjs --pr \"<org>/<repo>#<number>\" [--item <id> --question <text>]",
  "         [--thread <file>] [--model <name>] [--claude <path>]",
  "Example: node host/ask-cli.mjs --pr \"Merd13/crc-brief-workflow#12\"",
  "Without --item, the tool lists the brief's items. Quote the --pr value.",
].join("\n");
const OLDER_COMMIT_NOTE = "The pull request has newer commits. This answer is about the older code.";
// C0 and C1 control characters, except the line break. Escape sequences could rewrite the terminal,
// fake a link or write the clipboard.
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
const OPTIONS = { "--item": "item", "--question": "question", "--thread": "thread", "--model": "model", "--claude": "claude" };

/**
 * Removes control characters, except the line break, from text that came from GitHub, the brief or the helper.
 * @param {unknown} text
 * @returns {string}
 */
export const printable = (text) => String(text).replace(CONTROL, "");

/**
 * Returns a copy of the environment without GH_TOKEN, for the helper. The helper gets the token in the
 * request and gives it to git for the one fetch. Otherwise every git command and Claude Code would inherit it.
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string | undefined>}
 */
export function helperEnv(env) {
  const { GH_TOKEN, ...rest } = env;
  return rest;
}

/**
 * Reads the command line.
 * @param {string[]} argv
 * @returns {{ pr: { org: string, repo: string, number: number }, item?: string, question?: string, thread?: string, model?: string, claude?: string }}
 */
export function parseArgs(argv) {
  const out = {};
  let prText;
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const given = argv[i + 1];
    if (name !== "--pr" && !(name in OPTIONS)) throw new Error(USAGE);
    if (given === undefined) throw new Error(USAGE);
    if (name === "--pr") prText = given;
    else out[OPTIONS[name]] = given;
  }
  const match = /^([^/\s#]+)\/([^/\s#]+)#(\d+)$/.exec(prText ?? "");
  if (!match || Number(match[3]) < 1) throw new Error(USAGE);
  return { pr: { org: match[1], repo: match[2], number: Number(match[3]) }, ...out };
}

/**
 * Finds the newest valid brief on a pull request.
 * @param {{ pr: { org: string, repo: string, number: number }, token: string, fetch: typeof fetch, apiUrl?: string }} input
 * @returns {Promise<object | null>}
 */
export async function findBrief({ pr, token, fetch, apiUrl = "https://api.github.com" }) {
  let found = null;
  for (let page = 1; ; page++) {
    const response = await fetch(`${apiUrl}/repos/${pr.org}/${pr.repo}/issues/${pr.number}/comments?per_page=100&page=${page}`, {
      headers: githubHeaders(token),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for the pull request's comments.`);
    const comments = await response.json();
    for (const comment of comments) {
      const brief = extractBrief(comment?.body);
      if (!brief || !parseBriefFile(brief).ok) continue;
      const p = brief.pr;
      const same = (a, b) => String(a).toLowerCase() === b.toLowerCase();
      if (same(p.org, pr.org) && same(p.repo, pr.repo) && p.number === pr.number) found = brief;
    }
    if (comments.length < 100) return found;
  }
}

/**
 * Builds the helper's `ask` request, without the token. Returns null when the brief has no such item.
 * @param {{ brief: any, itemId: string, question: string, thread: object[], model?: string }} input
 * @returns {object | null}
 */
export function buildAskRequest({ brief, itemId, question, thread, model }) {
  const item = brief.items.find((candidate) => candidate.id === itemId);
  if (!item) return null;
  const { org, repo, number, headSha } = brief.pr;
  return {
    id: 1,
    type: "ask",
    kind: "question",
    pr: { org, repo, number },
    commit: headSha,
    item: { id: item.id, type: item.type, title: item.title, content: item.content, sourceRefs: item.sourceRefs },
    context: { documented: brief.context.problem.documented, interpretation: brief.context.problem.interpretation, approach: brief.context.approach },
    question,
    thread,
    ...(model ? { model } : {}),
  };
}

/**
 * Reads the earlier turns from a thread file. A file that does not exist is an empty thread.
 * @param {string} path
 * @returns {{ question: string, answer: any }[]}
 */
export function readThread(path) {
  if (!existsSync(path)) return [];
  const bad = new Error(`${path} is not a thread file.`);
  let turns;
  try {
    turns = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw bad;
  }
  if (!Array.isArray(turns)) throw bad;
  for (const turn of turns) {
    if (typeof turn?.question !== "string" || !parseAnswer(turn.answer, { quotes: false }).ok) throw bad;
  }
  return turns;
}

/**
 * Turns the helper's reply value into plain text, without control characters.
 * @param {any} value
 * @returns {string}
 */
export function formatAnswer(value) {
  const { answer, behind, model, refsMoved, refsRemoved, stats } = value;
  const lines = [answer.text];
  if (answer.view) lines.push("", `My view: ${answer.view}`);
  if (answer.couldNotConfirm.length) lines.push("", "Could not confirm:", ...answer.couldNotConfirm.map((entry) => `- ${entry}`));
  if (answer.refs.length) lines.push("", "Code:", ...answer.refs.map((r) => `- ${r.path}:${r.startLine}-${r.endLine}  ${r.note}`));
  if (behind) lines.push("", OLDER_COMMIT_NOTE);
  lines.push("", `${stats.seconds} s · ${stats.turns} turns · $${stats.costUsd.toFixed(2)} · ${model} · ${refsMoved} moved, ${refsRemoved} removed`);
  return printable(lines.join("\n"));
}

const itemLines = (brief) => brief.items.map((item) => printable(`${item.id}  [${item.type}]  ${item.title}`));

/**
 * Runs the tool. Returns the exit code.
 * @param {{ argv: string[], env: Record<string, string | undefined>, fetch: typeof fetch,
 *           startHelper: (request: object, options: { claudePath: string, onProgress: (stage: string) => void }) => Promise<any>,
 *           log: (line: string) => void, findClaude: () => string | undefined }} deps
 * @returns {Promise<number>}
 */
export async function run({ argv, env, fetch, startHelper, log, findClaude }) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    log(error.message);
    return 2;
  }
  if (args.question !== undefined && args.item === undefined) {
    log(USAGE);
    return 2;
  }
  if (!env.GH_TOKEN) {
    log("Set GH_TOKEN to a GitHub token, for example: GH_TOKEN=$(gh auth token)");
    return 1;
  }
  let brief;
  try {
    brief = await findBrief({ pr: args.pr, token: env.GH_TOKEN, fetch });
  } catch (error) {
    log(error.message);
    return 1;
  }
  if (!brief) {
    log("No brief was found on this pull request. Write one with Generate brief first.");
    return 1;
  }
  if (args.item === undefined) {
    for (const line of itemLines(brief)) log(line);
    return 0;
  }
  if (args.question === undefined) {
    log(USAGE);
    return 2;
  }
  let turns = [];
  if (args.thread) {
    try {
      turns = readThread(args.thread);
    } catch (error) {
      log(error.message);
      return 1;
    }
  }
  const request = buildAskRequest({ brief, itemId: args.item, question: args.question, thread: turns, model: args.model });
  if (!request) {
    log(`No item ${args.item} in this brief. Its items are:`);
    for (const line of itemLines(brief)) log(line);
    return 1;
  }
  const claudePath = args.claude ?? findClaude();
  if (!claudePath) {
    log("Could not find Claude Code. Give its path with --claude <path>.");
    return 1;
  }
  const reply = await startHelper({ ...request, token: env.GH_TOKEN }, { claudePath, onProgress: (stage) => log(printable(stage)) });
  if (!reply) {
    log("The helper stopped without an answer.");
    return 1;
  }
  if (!reply.ok) {
    log(printable(`${reply.error.code}: ${reply.error.message}`));
    return 1;
  }
  log(formatAnswer(reply.value));
  if (args.thread) {
    writeFileSync(args.thread, JSON.stringify([...turns, { question: args.question, answer: reply.value.answer }], null, 2) + "\n");
  }
  return 0;
}

function defaultFindClaude() {
  try {
    return execFileSync("which", ["claude"], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Starts the helper, sends it one request and returns its reply, or null when it stops without one.
 * Ctrl+C reaches the helper too. This tool then closes the helper's input and waits for its last reply,
 * so the helper can stop its run and delete the checkout before the tool exits.
 * @param {object} request
 * @param {{ claudePath: string, onProgress: (stage: string) => void, script?: string }} options
 *   `script` replaces host/main.mjs, for tests.
 * @returns {Promise<any>}
 */
export function startHelper(request, { claudePath, onProgress, script = fileURLToPath(new URL("./main.mjs", import.meta.url)) }) {
  const child = spawn(process.execPath, [script, "--claude", claudePath], { stdio: ["pipe", "pipe", "inherit"], env: helperEnv(process.env) });
  const stop = () => child.stdin.end();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return new Promise((resolve) => {
    let done = false;
    const finish = (reply) => {
      if (done) return;
      done = true;
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      child.stdin.end();
      resolve(reply);
    };
    const feed = createDecoder(
      (message) => {
        if (message?.type === "progress") onProgress(message.stage);
        else finish(message);
      },
      () => finish(null),
    );
    child.stdout.on("data", feed);
    child.stdout.on("end", () => finish(null));
    child.on("error", () => finish(null));
    child.stdin.on("error", () => {});
    child.stdin.write(encodeMessage(request));
  });
}

if (isMain(import.meta.url)) {
  process.exit(await run({ argv: process.argv.slice(2), env: process.env, fetch, startHelper, log: (line) => console.log(line), findClaude: defaultFindClaude }));
}
