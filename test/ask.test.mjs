import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ask } from "../host/ask.mjs";
import { HostError } from "../host/checkout.mjs";
import { localClaudeArgs } from "../lib/claude-args.mjs";
import { runCommand } from "../lib/inputs.mjs";
import { PROMPT_RULE } from "../scripts/prepare.mjs";
import { advancePull, now, remoteWithPull, rewritePull } from "./helpers.mjs";

const home = fileURLToPath(new URL("..", import.meta.url));

const exampleAnswer = () => ({
  text: "The file has two lines.",
  view: "",
  couldNotConfirm: [],
  refs: [{ path: "a.txt", startLine: 2, endLine: 2, quote: "two", note: "The new line." }],
});
const answering = (structured_output) => async () => ({
  code: 0,
  stdout: JSON.stringify({ is_error: false, num_turns: 4, total_cost_usd: 0.25, structured_output }),
  stderr: "",
});
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined);

/** Everything a run needs, with GitHub and Claude Code replaced by fakes. */
function setup({ claude } = {}) {
  const { root, remote, baseSha, headSha } = remoteWithPull();
  const pull = {
    number: 7,
    html_url: "https://github.com/acme/payments/pull/7",
    title: "Change",
    body: "Body",
    user: { login: "octocat" },
    base: { ref: "main", sha: baseSha },
    head: { ref: "feature", sha: headSha, repo: { full_name: "acme/payments" } },
  };
  const commits = [{ sha: headSha, commit: { message: "Change" } }];
  const fetch = async (url) => {
    if (url.endsWith("/repos/acme/payments/pulls/7")) return new Response(JSON.stringify(pull), { status: 200 });
    if (url.includes("/pulls/7/commits")) return new Response(JSON.stringify(commits), { status: 200 });
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  };
  const run = (command, args, options) =>
    runCommand(command, args.map((arg) => (arg === "https://github.com/acme/payments.git" ? remote : arg)), options);
  const claudeCalls = [];
  const runClaude = async (call) => {
    const input = (name) => join(call.cwd, ".crc-brief", name);
    claudeCalls.push({
      ...call,
      askJson: readJson(input("ask.json")),
      prJson: readJson(input("pr.json")),
      diff: existsSync(input("diff.patch")) ? readFileSync(input("diff.patch"), "utf8") : undefined,
    });
    return (claude ?? answering(exampleAnswer()))(call);
  };
  const deps = { fetch, run, runClaude, cacheDir: join(root, "cache"), home, now: () => now };
  return { root, remote, pull, commits, deps, claudeCalls, headSha, baseSha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const item = { id: "retry-keeps-key", type: "check", title: "Retries keep the key", content: "Verify it.", sourceRefs: [{ path: "src/a.js", startLine: 2, endLine: 3 }] };
const context = { documented: "D", interpretation: "I", approach: "A" };
const turn = { question: "Earlier?", answer: { text: "Yes.", view: "", couldNotConfirm: [], refs: [] } };
const request = (commit, over = {}) => ({
  pr: { org: "acme", repo: "payments", number: 7 },
  token: "t0ken",
  kind: "question",
  commit,
  item,
  context,
  question: "What changed in a.txt?",
  ...over,
});
const hostError = (code, pattern) => (error) =>
  error instanceof HostError && error.code === code && (!pattern || pattern.test(error.message));

test("a question returns a checked answer for the brief's commit", async () => {
  const { deps, claudeCalls, headSha, cleanup } = setup();
  try {
    const stages = [];
    const result = await ask({ ...request(headSha), deps, onProgress: (stage) => stages.push(stage) });

    assert.deepEqual(stages, ["reading_pr", "fetching_code", "analyzing", "validating"]);
    assert.deepEqual(result.answer, {
      text: "The file has two lines.",
      view: "",
      couldNotConfirm: [],
      refs: [{ path: "a.txt", startLine: 2, endLine: 2, note: "The new line." }],
    });
    assert.equal(result.commit, headSha);
    assert.equal(result.headSha, headSha);
    assert.equal(result.behind, false);
    assert.equal(result.model, "claude-sonnet-5-5");
    assert.deepEqual([result.refsMoved, result.refsRemoved], [0, 0]);
    assert.equal(result.stats.turns, 4);
    assert.equal(result.stats.costUsd, 0.25);
    assert.equal(typeof result.stats.seconds, "number");

    assert.equal(claudeCalls.length, 1);
    const call = claudeCalls[0];
    const schema = readFileSync(join(home, "contract/answer.schema.json"), "utf8").trim();
    assert.deepEqual(call.args, localClaudeArgs({ model: "claude-sonnet-5-5", schema, prompt: call.args.at(-1) }));
    assert.equal(call.timeoutMs, 300000);
    assert.deepEqual(call.askJson, { question: "What changed in a.txt?", item, context, thread: [] });
    assert.equal(existsSync(call.cwd), false);
  } finally {
    cleanup();
  }
});

test("the prompt is the ask prompt with the fixed rule, and holds no reviewer text", async () => {
  const { deps, claudeCalls, headSha, cleanup } = setup();
  try {
    await ask({ ...request(headSha), deps });
    const prompt = claudeCalls[0].args.at(-1);
    assert.ok(prompt.includes(".crc-brief/ask.json") && prompt.includes("#7") && prompt.includes("acme/payments") && prompt.includes(headSha));
    assert.ok(prompt.endsWith(PROMPT_RULE));
    assert.equal(prompt.includes("What changed in a.txt?"), false);
  } finally {
    cleanup();
  }
});

test("the thread reaches Claude Code in ask.json", async () => {
  const { deps, claudeCalls, headSha, cleanup } = setup();
  try {
    await ask({ ...request(headSha, { thread: [turn] }), deps });
    assert.deepEqual(claudeCalls[0].askJson.thread, [turn]);
  } finally {
    cleanup();
  }
});

test("an answer on an older commit reads that commit and says it is behind", async () => {
  const { root, remote, pull, commits, deps, claudeCalls, headSha, cleanup } = setup();
  try {
    const newHead = advancePull({ root, remote });
    pull.head.sha = newHead;
    commits.push({ sha: newHead, commit: { message: "More" } });

    const result = await ask({ ...request(headSha), deps });
    assert.equal(result.behind, true);
    assert.equal(result.commit, headSha);
    assert.equal(result.headSha, newHead);
    const call = claudeCalls[0];
    assert.equal(call.prJson.headSha, headSha);
    // The newer commit's message is cut: Claude cannot read that commit.
    assert.deepEqual(call.prJson.commits.map((c) => c.sha), [headSha]);
    assert.ok(call.diff.includes("+two"));
    assert.equal(call.diff.includes("+three"), false);
  } finally {
    cleanup();
  }
});

test("an uppercase commit id is the head commit, not an older one", async () => {
  const { deps, claudeCalls, headSha, cleanup } = setup();
  try {
    const result = await ask({ ...request(headSha.toUpperCase()), deps });
    assert.equal(result.behind, false);
    assert.equal(result.commit, headSha);
    assert.deepEqual(claudeCalls[0].prJson.commits.map((c) => c.sha), [headSha]);
  } finally {
    cleanup();
  }
});

test("a commit that GitHub's list does not name leaves pr.json without commit messages", async () => {
  const { commits, deps, claudeCalls, headSha, cleanup } = setup();
  try {
    commits.splice(0, commits.length, { sha: "b".repeat(40), commit: { message: "Other" } });
    await ask({ ...request(headSha), deps });
    assert.deepEqual(claudeCalls[0].prJson.commits, []);
  } finally {
    cleanup();
  }
});

test("a commit the pull request no longer contains is commit_gone, and Claude Code does not run", async () => {
  const { root, remote, pull, commits, deps, claudeCalls, headSha, cleanup } = setup();
  try {
    // The first ask puts the old commit into the cache, where it stays after the force push.
    await ask({ ...request(headSha), deps });
    const newHead = rewritePull({ root, remote });
    pull.head.sha = newHead;
    commits.splice(0, commits.length, { sha: newHead, commit: { message: "More" } });

    await assert.rejects(
      ask({ ...request(headSha), deps }),
      hostError("commit_gone", /^The brief's commit is no longer part of this pull request\. Write a new brief first\.$/),
    );
    assert.equal(claudeCalls.length, 1);
  } finally {
    cleanup();
  }
});

test("a bad request runs nothing", async () => {
  const { deps, claudeCalls, headSha, cleanup } = setup();
  try {
    let commands = 0;
    const counted = { ...deps, run: (...args) => (commands++, deps.run(...args)), fetch: () => assert.fail("no request expected") };
    await assert.rejects(ask({ ...request(headSha, { kind: "evidence" }), deps: counted }), hostError("invalid", /kind/));
    await assert.rejects(ask({ ...request(headSha, { question: "" }), deps: counted }), hostError("invalid", /question/));
    await assert.rejects(ask({ ...request(headSha, { token: "a b" }), deps: counted }), hostError("invalid", /GitHub token/));
    assert.equal(commands, 0);
    assert.equal(claudeCalls.length, 0);
  } finally {
    cleanup();
  }
});

test("a ref into the helper's input folder is removed", async () => {
  const output = exampleAnswer();
  output.refs = [{ path: ".crc-brief/ask.json", startLine: 1, endLine: 1, quote: "{", note: "The question." }];
  const { deps, headSha, cleanup } = setup({ claude: answering(output) });
  try {
    const result = await ask({ ...request(headSha), deps });
    assert.deepEqual(result.answer.refs, []);
    assert.equal(result.refsRemoved, 1);
  } finally {
    cleanup();
  }
});

test("a shifted ref is moved and counted", async () => {
  const output = exampleAnswer();
  output.refs = [{ path: "a.txt", startLine: 1, endLine: 1, quote: "two", note: "The new line." }];
  const { deps, headSha, cleanup } = setup({ claude: answering(output) });
  try {
    const result = await ask({ ...request(headSha), deps });
    assert.deepEqual(result.answer.refs, [{ path: "a.txt", startLine: 2, endLine: 2, note: "The new line." }]);
    assert.equal(result.refsMoved, 1);
    assert.equal(result.refsRemoved, 0);
  } finally {
    cleanup();
  }
});

test("an answer that breaks the shape is invalid_answer with the field", async () => {
  const { deps, headSha, cleanup } = setup({ claude: answering({ text: "" }) });
  try {
    await assert.rejects(ask({ ...request(headSha), deps }), hostError("invalid_answer", /text/));
  } finally {
    cleanup();
  }
});

test("no structured output is claude_failed", async () => {
  const { deps, headSha, cleanup } = setup({
    claude: async () => ({ code: 0, stdout: JSON.stringify({ is_error: false, num_turns: 1 }), stderr: "" }),
  });
  try {
    await assert.rejects(ask({ ...request(headSha), deps }), hostError("claude_failed", /no structured output/));
  } finally {
    cleanup();
  }
});

test("the caller's model is used", async () => {
  const { deps, claudeCalls, headSha, cleanup } = setup();
  try {
    const result = await ask({ ...request(headSha), model: "claude-opus-5-5", deps });
    const args = claudeCalls[0].args;
    assert.equal(args[args.indexOf("--model") + 1], "claude-opus-5-5");
    assert.equal(result.model, "claude-opus-5-5");
  } finally {
    cleanup();
  }
});

test("stopping the run cancels it and removes the checkout", async () => {
  const controller = new AbortController();
  let cwd;
  const { deps, headSha, cleanup } = setup({
    claude: (call) =>
      new Promise((resolve) => {
        cwd = call.cwd;
        call.signal.addEventListener("abort", () => resolve({ code: null, stdout: "", stderr: "" }));
        controller.abort();
      }),
  });
  try {
    await assert.rejects(ask({ ...request(headSha), deps, signal: controller.signal }), hostError("cancelled"));
    assert.equal(existsSync(cwd), false);
  } finally {
    cleanup();
  }
});

test("the checkout is removed after a failure", async () => {
  const { deps, claudeCalls, headSha, cleanup } = setup({ claude: async () => ({ code: 1, stdout: "", stderr: "boom" }) });
  try {
    await assert.rejects(ask({ ...request(headSha), deps }), hostError("claude_failed"));
    assert.equal(existsSync(claudeCalls[0].cwd), false);
  } finally {
    cleanup();
  }
});

test("every git command gets the stop signal and a time limit", async () => {
  const { deps, headSha, cleanup } = setup();
  try {
    const controller = new AbortController();
    const seen = [];
    const run = (command, args, options) => (seen.push(options ?? {}), deps.run(command, args, options));
    await ask({ ...request(headSha), deps: { ...deps, run }, signal: controller.signal });
    assert.ok(seen.length >= 5);
    for (const options of seen) {
      assert.equal(options.signal, controller.signal);
      assert.ok(options.timeoutMs > 0);
    }
  } finally {
    cleanup();
  }
});

test("the token appears in no error message", async () => {
  const { deps, headSha, cleanup } = setup({ claude: async () => ({ code: 1, stdout: "", stderr: "boom" }) });
  try {
    await assert.rejects(ask({ ...request(headSha), deps }), (error) => !error.message.includes("t0ken"));
  } finally {
    cleanup();
  }
});
