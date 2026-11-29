import assert from "node:assert/strict";
import test from "node:test";
import { checkAskRequest } from "../host/ask.mjs";
import { HostError } from "../host/checkout.mjs";

const item = { id: "retry-keeps-key", type: "check", title: "Retries keep the key", content: "Verify it.", sourceRefs: [{ path: "src/a.js", startLine: 2, endLine: 3 }] };
const context = { documented: "D", interpretation: "I", approach: "A" };
const turn = { question: "Earlier?", answer: { text: "Yes.", view: "", couldNotConfirm: [], refs: [] } };
const base = (over = {}) => ({ kind: "question", commit: "a".repeat(40), item, context, question: "Where is the key read?", ...over });
const invalid = (over, pattern) => assert.throws(() => checkAskRequest(base(over)), (e) => e instanceof HostError && e.code === "invalid" && pattern.test(e.message));

test("a first question passes, and its thread is empty", () => {
  const out = checkAskRequest(base());
  assert.deepEqual(out, { commit: "a".repeat(40), item, context, question: "Where is the key read?", thread: [] });
  assert.notEqual(out.item, item);
});
test("four earlier turns pass, five do not", () => {
  assert.equal(checkAskRequest(base({ thread: [turn, turn, turn, turn] })).thread.length, 4);
  invalid({ thread: [turn, turn, turn, turn, turn] }, /thread/i);
});
test("only the kind question is accepted", () => { invalid({ kind: "evidence" }, /kind/i); invalid({ kind: undefined }, /kind/i); });
test("the commit is required and must be a commit id", () => { invalid({ commit: undefined }, /commit/i); invalid({ commit: "main" }, /commit/i); });
test("an uppercase commit id comes back in lowercase, as GitHub writes it", () => {
  assert.equal(checkAskRequest(base({ commit: "AbC".repeat(13) + "d" })).commit, "abc".repeat(13) + "d");
});
test("the question has limits", () => {
  invalid({ question: "" }, /question/i);
  invalid({ question: " \n " }, /question/i);
  invalid({ question: "a\0b" }, /question/i);
  invalid({ question: "x".repeat(2001) }, /question/i);
  assert.equal(checkAskRequest(base({ question: "x".repeat(2000) })).question.length, 2000);
});
test("an earlier turn is checked like a question and an answer", () => {
  invalid({ thread: "no" }, /thread/i);
  invalid({ thread: [{ question: "", answer: turn.answer }] }, /thread\[0\]/);
  invalid({ thread: [{ question: "Q?", answer: { text: "" } }] }, /thread\[0\]/);
});
test("the item and the context are checked for shape, not for length", () => {
  invalid({ item: { ...item, type: "decision" } }, /item/i);
  invalid({ item: { ...item, sourceRefs: [{ path: "", startLine: 1, endLine: 1 }] } }, /item/i);
  invalid({ context: { documented: "D", interpretation: "I" } }, /context/i);
  const long = "y".repeat(50000);
  assert.equal(checkAskRequest(base({ item: { ...item, content: long }, context: { ...context, approach: long } })).item.content.length, 50000);
});
test("a request over 256 KB is refused", () => { invalid({ item: { ...item, content: "y".repeat(262144) } }, /256 KB/); });
test("unknown fields are left out of the result", () => {
  assert.equal("extra" in checkAskRequest(base({ item: { ...item, extra: 1 } })).item, false);
});
