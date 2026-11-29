import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MAX_ANSWER_REFS, checkAnswerRefs, parseAnswer } from "../lib/answer.mjs";

const ref = (over = {}) => ({ path: "src/a.js", startLine: 2, endLine: 3, quote: "two", note: "The key is read here.", ...over });
const answer = (over = {}) => ({ text: "The retry reads the key.", view: "", couldNotConfirm: [], refs: [ref()], ...over });
const readLines = (path) => (path === "src/a.js" ? ["one", "two", "three", "four"] : null);

test("a valid answer passes and comes back as a copy", () => {
  const input = answer();
  const result = parseAnswer(input, { quotes: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.answer, input);
  assert.notEqual(result.answer, input);
  assert.notEqual(result.answer.refs[0], input.refs[0]);
});

test("each shape fault is named", () => {
  const bad = (value, pattern) => {
    const r = parseAnswer(value, { quotes: true });
    assert.equal(r.ok, false);
    assert.match(r.errors.join("\n"), pattern);
  };
  bad(null, /answer/);
  bad(answer({ text: "  " }), /text/);
  bad(answer({ view: 1 }), /view/);
  bad(answer({ couldNotConfirm: ["a", 2] }), /couldNotConfirm\[1\]/);
  bad(answer({ refs: [ref({ path: "" })] }), /refs\[0\]\.path/);
  bad(answer({ refs: [ref({ startLine: 0 })] }), /refs\[0\]\.startLine/);
  bad(answer({ refs: [ref({ startLine: 5, endLine: 4 })] }), /refs\[0\]\.endLine/);
  bad(answer({ refs: [ref({ quote: undefined })] }), /refs\[0\]\.quote/);
  bad(answer({ refs: [ref({ note: undefined })] }), /refs\[0\]\.note/);
  bad(answer({ extra: 1 }), /extra/);
  bad(answer({ refs: [ref({ extra: 1 })] }), /refs\[0\]\.extra/);
});

test("an earlier answer of a thread has no quote, and one with a quote is refused", () => {
  const { quote, ...plain } = ref();
  assert.equal(parseAnswer(answer({ refs: [plain] }), { quotes: false }).ok, true);
  assert.equal(parseAnswer(answer(), { quotes: false }).ok, false);
});

test("a ref on its quoted line is kept, without its quote", () => {
  const input = answer();
  const out = checkAnswerRefs(input, readLines);
  assert.deepEqual(out.answer.refs, [{ path: "src/a.js", startLine: 2, endLine: 3, note: "The key is read here." }]);
  assert.equal(out.moved, 0);
  assert.equal(out.removed, 0);
});

test("a shifted ref moves to its quote and is counted", () => {
  const out = checkAnswerRefs(answer({ refs: [ref({ startLine: 3, endLine: 4 })] }), readLines);
  assert.equal(out.answer.refs[0].startLine, 2);
  assert.equal(out.answer.refs[0].endLine, 3);
  assert.equal(out.moved, 1);
  assert.equal(out.removed, 0);
});

test("a ref whose quote is not in the file is removed and counted, and the answer stays", () => {
  const out = checkAnswerRefs(answer({ refs: [ref({ quote: "nowhere" })] }), readLines);
  assert.deepEqual(out.answer.refs, []);
  assert.equal(out.removed, 1);
  assert.equal(out.answer.text, "The retry reads the key.");
});

test("a ref to a file that does not exist is removed and counted", () => {
  const out = checkAnswerRefs(answer({ refs: [ref({ path: ".crc-brief/ask.json" })] }), readLines);
  assert.deepEqual(out.answer.refs, []);
  assert.equal(out.removed, 1);
});

test("an eleventh ref is cut and not counted as removed", () => {
  const refs = Array.from({ length: MAX_ANSWER_REFS + 1 }, () => ref());
  const out = checkAnswerRefs(answer({ refs }), readLines);
  assert.equal(out.answer.refs.length, 10);
  assert.equal(out.removed, 0);
});

test("checkAnswerRefs does not change the answer it was given", () => {
  const input = answer({ refs: [ref({ startLine: 3, endLine: 4 }), ref({ quote: "nowhere" })] });
  const before = structuredClone(input);
  checkAnswerRefs(input, readLines);
  assert.deepEqual(input, before);
});

test("the schema asks for what parseAnswer checks", () => {
  const schema = JSON.parse(readFileSync(new URL("../contract/answer.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(schema.required, ["text", "view", "couldNotConfirm", "refs"]);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.refs.items.required, ["path", "startLine", "endLine", "quote", "note"]);
  assert.equal(schema.properties.refs.items.additionalProperties, false);
  assert.equal(schema.properties.refs.maxItems, undefined);
  assert.equal(schema.properties.text.minLength, 1);
});
