import { checkAnchors, correctAnchors } from "./anchors.mjs";

/** The most code references one answer keeps. Longer lists are cut, not refused. */
export const MAX_ANSWER_REFS = 10;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isLine = (value) => Number.isInteger(value) && value >= 1;

/**
 * Checks the shape of an answer from Claude Code and returns a fresh copy.
 * With `quotes: true`, each reference needs a quote. With `quotes: false`, a quote is an error.
 * @param {unknown} value
 * @param {{ quotes: boolean }} options
 * @returns {{ ok: true, answer: { text: string, view: string, couldNotConfirm: string[], refs: any[] } } | { ok: false, errors: string[] }}
 */
export function parseAnswer(value, { quotes }) {
  if (!isObject(value)) return { ok: false, errors: ["answer must be an object."] };
  const errors = [];
  const v = /** @type {any} */ (value);
  const allowed = new Set(["text", "view", "couldNotConfirm", "refs"]);
  for (const key of Object.keys(v)) if (!allowed.has(key)) errors.push(`${key} is not allowed.`);

  if (typeof v.text !== "string" || v.text.trim() === "") errors.push("text must be a string with at least one character that is not white space.");
  if (typeof v.view !== "string") errors.push("view must be a string.");

  const couldNotConfirm = [];
  if (!Array.isArray(v.couldNotConfirm)) errors.push("couldNotConfirm must be a list of strings.");
  else
    v.couldNotConfirm.forEach((entry, i) => {
      if (typeof entry === "string") couldNotConfirm.push(entry);
      else errors.push(`couldNotConfirm[${i}] must be a string.`);
    });

  const refs = [];
  if (!Array.isArray(v.refs)) errors.push("refs must be a list.");
  else
    v.refs.forEach((entry, i) => {
      const at = `refs[${i}]`;
      if (!isObject(entry)) {
        errors.push(`${at} must be an object.`);
        return;
      }
      const r = /** @type {any} */ (entry);
      const keys = new Set(["path", "startLine", "endLine", "note", ...(quotes ? ["quote"] : [])]);
      for (const key of Object.keys(r)) if (!keys.has(key)) errors.push(`${at}.${key} is not allowed.`);
      if (typeof r.path !== "string" || r.path === "") errors.push(`${at}.path must be a string that is not empty.`);
      if (!isLine(r.startLine)) errors.push(`${at}.startLine must be a whole number, 1 or more.`);
      if (!isLine(r.endLine)) errors.push(`${at}.endLine must be a whole number, 1 or more.`);
      else if (isLine(r.startLine) && r.endLine < r.startLine) errors.push(`${at}.endLine must not be before startLine.`);
      if (typeof r.note !== "string") errors.push(`${at}.note must be a string.`);
      if (quotes && (typeof r.quote !== "string" || r.quote === "")) errors.push(`${at}.quote must be a string that is not empty.`);
      refs.push({ ...r });
    });

  if (errors.length) return { ok: false, errors };
  return { ok: true, answer: { text: v.text, view: v.view, couldNotConfirm, refs } };
}

/**
 * Moves each code reference of an answer to its quoted line, removes the ones that do not exist,
 * keeps the first MAX_ANSWER_REFS and removes `quote` from each. Does not change `answer`.
 * @param {{ text: string, view: string, couldNotConfirm: string[], refs: any[] }} answer passed parseAnswer with quotes: true
 * @param {(path: string) => string[] | null} readLines
 * @returns {{ answer: any, moved: number, removed: number }}
 */
export function checkAnswerRefs(answer, readLines) {
  // The anchor checks copy each reference with spread, so `note` travels with its reference.
  const sourceRefs = answer.refs.map(({ path, startLine, endLine, note }) => ({ path, startLine, endLine, note }));
  const brief = { items: [{ id: "answer", sourceRefs }], meta: {} };
  const corrected = correctAnchors(brief, [answer.refs.map((r) => r.quote)], readLines);
  const checked = checkAnchors(corrected.brief, readLines);
  const removed = (checked.meta.droppedAnchors ?? []).length;
  const refs = checked.items[0].sourceRefs
    .slice(0, MAX_ANSWER_REFS)
    .map(({ path, startLine, endLine, note }) => ({ path, startLine, endLine, note }));
  return { answer: { ...answer, couldNotConfirm: [...answer.couldNotConfirm], refs }, moved: corrected.moved, removed };
}
