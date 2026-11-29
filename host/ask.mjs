// One question about one brief item, answered by read-only Claude Code from the pull request's code.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkAnswerRefs, parseAnswer } from "../lib/answer.mjs";
import { workspaceReader } from "../lib/anchors.mjs";
import { localClaudeArgs } from "../lib/claude-args.mjs";
import { INPUT_DIR, writeBriefInputs } from "../lib/inputs.mjs";
import { buildPrompt } from "../scripts/prepare.mjs";
import { HostError, isCommitId, isolatedGit, prepareCheckout } from "./checkout.mjs";
import { checkRunRequest, GIT_TIMEOUT_MS, readPullRequest, runClaudeForOutput, stopIfCancelled } from "./steps.mjs";

export const ASK_DEFAULT_MODEL = "claude-sonnet-5-5";
export const ASK_TIMEOUT_MS = 5 * 60 * 1000;
/** A question may be this many characters long. */
export const MAX_QUESTION_CHARS = 2000;
/** A thread keeps at most this many earlier questions and answers. */
export const MAX_THREAD_TURNS = 4;
/** The item, context, question and thread together may be this long as JSON, in UTF-8 bytes (256 KB). */
export const MAX_REQUEST_BYTES = 256 * 1024;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isLine = (value) => Number.isInteger(value) && value >= 1;
const refuse = (message) => {
  throw new HostError("invalid", message);
};

function checkQuestion(value, name) {
  if (typeof value !== "string" || value.trim() === "") refuse(`The ${name} must be text that is not empty.`);
  if (value.length > MAX_QUESTION_CHARS) refuse(`The ${name} is longer than ${MAX_QUESTION_CHARS} characters.`);
  if (value.includes("\0")) refuse(`The ${name} contains a NUL character, which cannot be passed to Claude Code.`);
  return value;
}

function checkItem(item) {
  if (!isObject(item)) refuse("The item must be an object.");
  if (item.type !== "check" && item.type !== "learning") refuse('The item type must be "check" or "learning".');
  if (typeof item.title !== "string" || item.title === "") refuse("The item title must be text that is not empty.");
  if (typeof item.content !== "string") refuse("The item content must be text.");
  if (item.id !== undefined && typeof item.id !== "string") refuse("The item id must be text.");
  if (!Array.isArray(item.sourceRefs)) refuse("The item sourceRefs must be a list.");
  const sourceRefs = item.sourceRefs.map((ref, i) => {
    if (!isObject(ref) || typeof ref.path !== "string" || ref.path === "" || !isLine(ref.startLine) || !isLine(ref.endLine)) {
      refuse(`The item sourceRefs[${i}] needs a path and whole line numbers, 1 or more.`);
    }
    return { path: ref.path, startLine: ref.startLine, endLine: ref.endLine };
  });
  return { ...(item.id !== undefined && { id: item.id }), type: item.type, title: item.title, content: item.content, sourceRefs };
}

function checkContext(context) {
  if (!isObject(context)) refuse("The context must be an object.");
  for (const key of ["documented", "interpretation", "approach"]) {
    if (typeof context[key] !== "string") refuse(`The context ${key} must be text.`);
  }
  return { documented: context.documented, interpretation: context.interpretation, approach: context.approach };
}

function checkThread(thread) {
  if (!Array.isArray(thread)) refuse("The thread must be a list.");
  if (thread.length > MAX_THREAD_TURNS) refuse(`The thread has more than ${MAX_THREAD_TURNS} earlier questions.`);
  return thread.map((turn, i) => {
    if (!isObject(turn)) refuse(`The thread[${i}] must be an object.`);
    const question = checkQuestion(turn.question, `thread[${i}] question`);
    const parsed = parseAnswer(turn.answer, { quotes: false });
    if (!parsed.ok) refuse(`The thread[${i}] answer is not valid. ${parsed.errors[0]}`);
    return { question, answer: parsed.answer };
  });
}

/**
 * Refuses an ask request that cannot be used. This runs before any GitHub request, git command or Claude call.
 * The pull request, token and model are checked elsewhere.
 * @param {{ kind?: unknown, commit?: unknown, item?: unknown, context?: unknown, question?: unknown, thread?: unknown }} request
 * @returns {{ commit: string, item: any, context: any, question: string, thread: any[] }} fresh copies with only the known fields;
 *   the commit id in lowercase
 * @throws {HostError} code "invalid"
 */
export function checkAskRequest({ kind, commit, item, context, question, thread = [] }) {
  if (kind !== "question") refuse('The kind must be "question".');
  if (!isCommitId(commit)) refuse("The commit must be a full commit id.");
  const checked = {
    // GitHub writes commit ids in lowercase, and the helper compares them with GitHub's ids.
    commit: commit.toLowerCase(),
    item: checkItem(item),
    context: checkContext(context),
    question: checkQuestion(question, "question"),
    thread: checkThread(thread),
  };
  const { item: i, context: c, question: q, thread: t } = checked;
  if (Buffer.byteLength(JSON.stringify({ item: i, context: c, question: q, thread: t }), "utf8") > MAX_REQUEST_BYTES) {
    refuse(`The request is longer than ${MAX_REQUEST_BYTES / 1024} KB.`);
  }
  return checked;
}

// GitHub lists the commits oldest first. Claude reads the code at `commit`, so it gets no message of a later commit.
function commitsUpTo(commits, commit) {
  const end = commits.findIndex((c) => c.sha === commit);
  return end === -1 ? [] : commits.slice(0, end + 1);
}

/**
 * Answers a reviewer's question about one brief item, from the code at the commit the brief was written for.
 * @param {{ pr: unknown, token: string, model?: string, kind: unknown, commit: unknown, item: unknown, context: unknown,
 *           question: unknown, thread?: unknown, signal?: AbortSignal,
 *           onProgress?: (stage: "reading_pr" | "fetching_code" | "analyzing" | "validating") => void,
 *           deps: { fetch: typeof fetch, run: Function, runClaude: Function, cacheDir: string, home: string, now: () => string } }} input
 *   `deps` is the object `generate` takes.
 * @returns {Promise<{ answer: { text: string, view: string, couldNotConfirm: string[], refs: any[] }, commit: string,
 *                     headSha: string, behind: boolean, model: string, refsMoved: number, refsRemoved: number,
 *                     stats: { seconds: number, turns: number, costUsd: number } }>}
 *   `behind` is true when the pull request has newer commits than `commit`.
 * @throws {HostError}
 */
export async function ask({ pr, token, model = ASK_DEFAULT_MODEL, kind, commit, item, context, question, thread, deps, onProgress = () => {}, signal }) {
  const { org, repo, number, fullName } = checkRunRequest({ pr, token, model });
  const checked = checkAskRequest({ kind, commit, item, context, question, thread });
  const started = Date.now();
  // Every command can be stopped: by the caller, and by a time limit.
  const run = (command, args, options) => deps.run(command, args, { ...options, signal, timeoutMs: GIT_TIMEOUT_MS });

  onProgress("reading_pr");
  const facts = await readPullRequest({ fullName, number, token, fetch: deps.fetch });
  stopIfCancelled(signal);

  onProgress("fetching_code");
  const checkout = await prepareCheckout({
    cacheDir: deps.cacheDir,
    org,
    repo,
    number,
    headSha: facts.headSha,
    baseSha: facts.baseSha,
    commit: checked.commit,
    token,
    run,
  });
  try {
    stopIfCancelled(signal);
    // The inputs describe the pull request as it was at the brief's commit: the diff and the commits end there.
    const pullAtCommit = { ...facts, headSha: checked.commit, commits: commitsUpTo(facts.commits, checked.commit) };
    await writeBriefInputs({ cwd: checkout.dir, pr: pullAtCommit, run: isolatedGit(run) });
    // The reviewer's text goes into a file, never into the prompt: no reviewer text becomes a command-line argument.
    const { question: q, item: i, context: c, thread: t } = checked;
    writeFileSync(join(checkout.dir, INPUT_DIR, "ask.json"), JSON.stringify({ question: q, item: i, context: c, thread: t }, null, 2) + "\n");

    onProgress("analyzing");
    const prompt = buildPrompt(readFileSync(join(deps.home, "prompt/ask-prompt.md"), "utf8"), {
      repo: fullName,
      number,
      baseSha: facts.baseSha,
      headSha: checked.commit,
    });
    const schema = readFileSync(join(deps.home, "contract/answer.schema.json"), "utf8").trim();
    const { structured, turns, costUsd } = await runClaudeForOutput({
      runClaude: deps.runClaude,
      args: localClaudeArgs({ model, schema, prompt }),
      cwd: checkout.dir,
      signal,
      token,
      timeoutMs: ASK_TIMEOUT_MS,
    });

    onProgress("validating");
    // The helper's input files are not part of the pull request: a reference to them must not pass.
    rmSync(join(checkout.dir, INPUT_DIR), { recursive: true, force: true });
    const parsed = parseAnswer(structured, { quotes: true });
    if (!parsed.ok) throw new HostError("invalid_answer", parsed.errors.join("\n"));
    const refs = checkAnswerRefs(parsed.answer, workspaceReader(checkout.dir));
    return {
      answer: refs.answer,
      commit: checked.commit,
      headSha: facts.headSha,
      behind: checked.commit !== facts.headSha,
      model,
      refsMoved: refs.moved,
      refsRemoved: refs.removed,
      stats: { seconds: Math.round((Date.now() - started) / 1000), turns, costUsd },
    };
  } finally {
    await checkout.cleanup();
  }
}
