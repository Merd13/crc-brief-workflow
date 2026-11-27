import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Splits file text into lines. Counts the same way as the CRC extension. */
export function toLines(text) {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Reads files of the checked-out repository by repository-relative path.
 * Returns null for anything that is not a regular file inside `root`, and does not read it.
 * @param {string} root
 * @returns {(path: string) => string[] | null}
 */
export function workspaceReader(root) {
  const realRoot = realpathSync(root);
  return (path) => {
    if (typeof path !== "string" || path === "" || isAbsolute(path)) return null;
    if (path.split(/[\\/]/).includes("..")) return null;
    try {
      // realpath follows symlinks, so a link that points outside the repository is refused too.
      const real = realpathSync(resolve(realRoot, path));
      const rel = relative(realRoot, real);
      if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return null;
      if (!statSync(real).isFile()) return null;
      return toLines(readFileSync(real, "utf8"));
    } catch {
      return null;
    }
  };
}

/**
 * Removes code references that do not exist at the brief's head commit.
 * The item stays; each removed reference is recorded in meta.droppedAnchors.
 * @param {any} brief
 * @param {(path: string) => string[] | null} readLines
 */
export function checkAnchors(brief, readLines) {
  const dropped = [];
  const items = brief.items.map((item) => {
    const sourceRefs = item.sourceRefs.filter((ref) => {
      const lines = readLines(ref.path);
      if (!lines) {
        dropped.push({ itemId: item.id, path: ref.path, reason: "The file does not exist at the brief's head commit." });
        return false;
      }
      if (ref.endLine > lines.length) {
        dropped.push({
          itemId: item.id,
          path: ref.path,
          reason: `Lines ${ref.startLine}-${ref.endLine} are past the end of the file (${lines.length} lines).`,
        });
        return false;
      }
      return true;
    });
    return { ...item, sourceRefs };
  });
  const meta = dropped.length
    ? { ...brief.meta, droppedAnchors: [...(brief.meta.droppedAnchors ?? []), ...dropped] }
    : brief.meta;
  return { ...brief, items, meta };
}

/**
 * Reads the quote of each code reference from Claude Code's raw output.
 * The brief contract strips `quote` when it checks the shape, so this must run first.
 * Never throws. For item i and reference j, the result holds the quote when it is a string, else undefined.
 * @param {unknown} generation
 * @returns {(string | undefined)[][]}
 */
export function takeQuotes(generation) {
  const items = /** @type {any} */ (generation)?.items;
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const refs = item?.sourceRefs;
    if (!Array.isArray(refs)) return [];
    return refs.map((ref) => (typeof ref?.quote === "string" ? ref.quote : undefined));
  });
}

// Compares lines without regard to indentation, trailing space or runs of white space.
const normalize = (text) => text.trim().replace(/\s+/g, " ");

// A quote may run over several lines. Only its first non-blank line is compared.
const firstQuotedLine = (text) => normalize((text.split(/\r?\n/).find((line) => line.trim() !== "") ?? ""));

/**
 * Moves each code reference to the line that Claude Code quoted for it.
 * A reference with no usable quote, or with a file that cannot be read, is left alone.
 * A reference whose quote is not in the file is removed and recorded in meta.droppedAnchors.
 * @param {any} brief a brief that passed the shape check
 * @param {(string | undefined)[][]} quotes from takeQuotes, aligned by item and reference index
 * @param {(path: string) => string[] | null} readLines
 * @returns {{ brief: any, moved: number, moves: { itemId: string, path: string, from: string, to: string, candidates: number }[] }}
 */
export function correctAnchors(brief, quotes, readLines) {
  const dropped = [];
  const moves = [];
  const items = brief.items.map((item, i) => {
    const sourceRefs = [];
    item.sourceRefs.forEach((ref, j) => {
      const quote = firstQuotedLine(quotes[i]?.[j] ?? "");
      const lines = quote === "" ? null : readLines(ref.path);
      if (!lines) {
        sourceRefs.push(ref);
        return;
      }
      if (ref.startLine <= lines.length && normalize(lines[ref.startLine - 1]) === quote) {
        // A range that runs past the end of the file ends at the last line. That is not a move.
        sourceRefs.push(ref.endLine > lines.length ? { ...ref, endLine: lines.length } : ref);
        return;
      }
      let best = 0;
      let candidates = 0;
      lines.forEach((line, k) => {
        const n = k + 1;
        if (normalize(line) !== quote) return;
        candidates += 1;
        // Strictly smaller distance only, so a tie keeps the earlier line.
        if (best === 0 || Math.abs(n - ref.startLine) < Math.abs(best - ref.startLine)) best = n;
      });
      if (best === 0) {
        dropped.push({ itemId: item.id, path: ref.path, reason: "The quoted line was not found in the file." });
        return;
      }
      const endLine = Math.min(best + (ref.endLine - ref.startLine), lines.length);
      moves.push({ itemId: item.id, path: ref.path, from: `${ref.startLine}-${ref.endLine}`, to: `${best}-${endLine}`, candidates });
      sourceRefs.push({ ...ref, startLine: best, endLine });
    });
    return { ...item, sourceRefs };
  });
  const meta = dropped.length
    ? { ...brief.meta, droppedAnchors: [...(brief.meta.droppedAnchors ?? []), ...dropped] }
    : brief.meta;
  return { brief: { ...brief, items, meta }, moved: moves.length, moves };
}
