import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { checkAnchors, correctAnchors, takeQuotes, toLines, workspaceReader } from "../lib/anchors.mjs";
import { exampleBrief } from "./helpers.mjs";

const lines = (n) => new Array(n).fill("");

test("toLines counts like the extension", () => {
  assert.deepEqual(toLines(""), []);
  assert.deepEqual(toLines("x\ny\n"), ["x", "y"]);
  assert.deepEqual(toLines("x\r\ny"), ["x", "y"]);
  assert.deepEqual(toLines("x\n\n"), ["x", ""]);
});

test("keeps an anchor inside the file", () => {
  const brief = exampleBrief();
  const checked = checkAnchors(brief, () => lines(64));
  assert.deepEqual(checked.items, brief.items);
  assert.equal("droppedAnchors" in checked.meta, false);
});

test("drops an anchor past the end of the file and keeps the item", () => {
  const brief = exampleBrief();
  const checked = checkAnchors(brief, () => lines(60));
  assert.equal(checked.items.length, 2);
  assert.deepEqual(checked.items[0].sourceRefs, [{ path: "src/billing/retry-payment.ts", startLine: 45, endLine: 54 }]);
  assert.deepEqual(checked.items[1].sourceRefs, []);
  assert.deepEqual(checked.meta.droppedAnchors, [
    {
      itemId: "check-retryable-failures",
      path: "src/billing/retry-payment.ts",
      reason: "Lines 55-64 are past the end of the file (60 lines).",
    },
  ]);
});

test("drops an anchor whose file is missing", () => {
  const checked = checkAnchors(exampleBrief(), () => null);
  assert.deepEqual(checked.items.map((i) => i.sourceRefs), [[], []]);
  assert.equal(checked.meta.droppedAnchors.length, 2);
  assert.equal(checked.meta.droppedAnchors[0].reason, "The file does not exist at the brief's head commit.");
});

test("does not change the brief it was given", () => {
  const brief = exampleBrief();
  checkAnchors(brief, () => null);
  assert.deepEqual(brief, exampleBrief());
});

test("workspaceReader refuses paths outside the root", () => {
  const parent = mkdtempSync(join(tmpdir(), "crc-anchors-"));
  try {
    const root = join(parent, "repo");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "a.txt"), "x\ny\n");
    writeFileSync(join(parent, "secret.txt"), "s\n");
    const read = workspaceReader(root);
    assert.deepEqual(read("a.txt"), ["x", "y"]);
    assert.equal(read("../secret.txt"), null);
    assert.equal(read("../" + basename(root) + "/a.txt"), null);
    assert.equal(read("../../etc/passwd"), null);
    assert.equal(read("/etc/passwd"), null);
    assert.equal(read(join(root, "a.txt")), null);
    assert.equal(read("missing.txt"), null);
    assert.equal(read("."), null);
    assert.equal(read("src"), null);
    // A link inside the repository that points outside it must not be read either.
    symlinkSync(join(parent, "secret.txt"), join(root, "link.txt"));
    symlinkSync(parent, join(root, "linkdir"));
    symlinkSync(join(root, "a.txt"), join(root, "inner-link.txt"));
    assert.equal(read("link.txt"), null);
    assert.equal(read("linkdir/secret.txt"), null);
    assert.deepEqual(read("inner-link.txt"), ["x", "y"]);
    assert.equal(read("a.txt\0.md"), null);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// Tests for correcting references by their quote.
const FILE = ["import x", "", "function retry() {", "  return 1;", "}", "export default retry;"];
const PATH = "src/billing/retry-payment.ts";
const briefWith = (...refs) => {
  const brief = exampleBrief();
  brief.items = [{ ...brief.items[0], sourceRefs: refs.map(([startLine, endLine]) => ({ path: PATH, startLine, endLine })) }];
  return brief;
};
const correct = (refs, quotes, file = FILE) => correctAnchors(briefWith(...refs), [quotes], () => file);
const range = (r) => [r.startLine, r.endLine];

test("a quote that matches the stated line keeps the reference", () => {
  const r = correct([[3, 4]], ["function retry() {"]);
  assert.equal(r.moved, 0);
  assert.deepEqual(r.brief.items[0].sourceRefs, briefWith([3, 4]).items[0].sourceRefs);
});

test("a reference shifted down is moved to its quote, keeping its length", () => {
  const r = correct([[1, 2]], ["function retry() {"]);
  assert.equal(r.moved, 1);
  assert.deepEqual(range(r.brief.items[0].sourceRefs[0]), [3, 4]);
});

test("a reference shifted up is moved to its quote", () => {
  const r = correct([[6, 6]], ["function retry() {"]);
  assert.equal(r.moved, 1);
  assert.deepEqual(range(r.brief.items[0].sourceRefs[0]), [3, 3]);
});

test("the nearest of two matching lines wins, and a tie goes to the earlier line", () => {
  const file = ["a", "x", "b", "c", "x", "d", "e", "x"];
  assert.deepEqual(range(correct([[5, 5]], ["x"], file).brief.items[0].sourceRefs[0]), [5, 5]);
  assert.deepEqual(range(correct([[6, 6]], ["x"], file).brief.items[0].sourceRefs[0]), [5, 5]);
  assert.deepEqual(range(correct([[3, 3]], ["x"], file).brief.items[0].sourceRefs[0]), [2, 2]);
  assert.deepEqual(range(correct([[3, 3]], ["x"], ["x", "q", "r", "q", "x"]).brief.items[0].sourceRefs[0]), [1, 1]);
});

test("a start line past the end of the file is moved when the quote matches inside it", () => {
  const r = correct([[50, 52]], ["export default retry;"]);
  assert.equal(r.moved, 1);
  assert.deepEqual(range(r.brief.items[0].sourceRefs[0]), [6, 6]);
});

test("a move that would pass the end of the file ends at the last line", () => {
  const r = correct([[1, 5]], ["}"]);
  assert.deepEqual(range(r.brief.items[0].sourceRefs[0]), [5, 6]);
});

test("a quote found nowhere removes the reference and records why", () => {
  const r = correct([[1, 2]], ["not in the file"]);
  assert.equal(r.moved, 0);
  assert.equal(r.brief.items.length, 1);
  assert.deepEqual(r.brief.items[0].sourceRefs, []);
  assert.deepEqual(r.brief.meta.droppedAnchors, [
    { itemId: r.brief.items[0].id, path: PATH, reason: "The quoted line was not found in the file." },
  ]);
});

test("one of two references removed keeps the other and the item", () => {
  const r = correct([[1, 2], [3, 4]], ["not in the file", "function retry() {"]);
  assert.equal(r.brief.items.length, 1);
  assert.deepEqual(r.brief.items[0].sourceRefs.map(range), [[3, 4]]);
  assert.equal(r.brief.meta.droppedAnchors.length, 1);
});

test("whitespace differences do not prevent a match", () => {
  const r = correct([[1, 1]], ["   function  retry() {"]);
  assert.deepEqual(range(r.brief.items[0].sourceRefs[0]), [3, 3]);
  assert.equal(r.moved, 1);
});

test("a Windows line ending matches", () => {
  const r = correct([[1, 1]], ["function retry() {"], toLines("a\r\nfunction retry() {\r\n"));
  assert.deepEqual(range(r.brief.items[0].sourceRefs[0]), [2, 2]);
});

test("no quote, or a blank quote, keeps today's behavior", () => {
  for (const quotes of [[undefined], ["   "], [""], []]) {
    const r = correct([[1, 2]], quotes);
    assert.equal(r.moved, 0);
    assert.deepEqual(range(r.brief.items[0].sourceRefs[0]), [1, 2]);
    assert.equal("droppedAnchors" in r.brief.meta, false);
  }
  assert.equal(correctAnchors(briefWith([1, 2]), [], () => FILE).moved, 0);
});

test("a missing file is left for checkAnchors", () => {
  const brief = briefWith([1, 2]);
  const r = correctAnchors(brief, [["function retry() {"]], () => null);
  assert.deepEqual(r.brief.items[0].sourceRefs, brief.items[0].sourceRefs);
  const checked = checkAnchors(r.brief, () => null);
  assert.equal(checked.meta.droppedAnchors[0].reason, "The file does not exist at the brief's head commit.");
});

test("correctAnchors does not change the brief it was given", () => {
  const brief = briefWith([1, 2]);
  correctAnchors(brief, [["function retry() {"]], () => FILE);
  assert.deepEqual(brief, briefWith([1, 2]));
});

test("takeQuotes reads quotes by position and ignores anything else", () => {
  assert.deepEqual(
    takeQuotes({ items: [{ sourceRefs: [{ quote: "a" }, { quote: 5 }, {}, null] }, { sourceRefs: "x" }, null, {}] }),
    [["a", undefined, undefined, undefined], [], [], []],
  );
  for (const input of [null, undefined, 3, "x", {}, { items: "x" }]) assert.deepEqual(takeQuotes(input), []);
});

test("only the first non-blank line of a quote is compared", () => {
  const kept = correct([[3, 4]], ["\n  function retry() {\n  return 1;\n}"]);
  assert.equal(kept.moved, 0);
  assert.deepEqual(kept.brief.items[0].sourceRefs, briefWith([3, 4]).items[0].sourceRefs);
  assert.equal("droppedAnchors" in kept.brief.meta, false);
  const moved = correct([[1, 2]], ["function retry() {\r\n  return 1;\r\n}"]);
  assert.equal(moved.moved, 1);
  assert.deepEqual(range(moved.brief.items[0].sourceRefs[0]), [3, 4]);
});

test("a move is traced with its old and new range and the number of matching lines", () => {
  const file = ["a", "x", "b", "c", "x", "d"];
  const r = correct([[3, 4]], ["x"], file);
  assert.equal(r.moved, 1);
  assert.deepEqual(r.moves, [{ itemId: r.brief.items[0].id, path: PATH, from: "3-4", to: "2-3", candidates: 2 }]);
});

test("a matching start line with an end line past the file ends at the last line, unmoved", () => {
  const r = correct([[3, 40]], ["function retry() {"]);
  assert.equal(r.moved, 0);
  assert.deepEqual(r.moves, []);
  assert.deepEqual(range(r.brief.items[0].sourceRefs[0]), [3, 6]);
});
