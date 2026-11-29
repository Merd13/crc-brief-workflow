// One question about one brief item, answered by read-only Claude Code from the pull request's code.
import { parseAnswer } from "../lib/answer.mjs";
import { HostError, isCommitId } from "./checkout.mjs";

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
 * @returns {{ commit: string, item: any, context: any, question: string, thread: any[] }} fresh copies with only the known fields
 * @throws {HostError} code "invalid"
 */
export function checkAskRequest({ kind, commit, item, context, question, thread = [] }) {
  if (kind !== "question") refuse('The kind must be "question".');
  if (!isCommitId(commit)) refuse("The commit must be a full commit id.");
  const checked = {
    commit,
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
