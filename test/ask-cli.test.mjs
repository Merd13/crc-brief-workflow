import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildAskRequest, findBrief, formatAnswer, helperEnv, parseArgs, readThread, run, startHelper } from "../host/ask-cli.mjs";
import { renderComment } from "../lib/render.mjs";
import { exampleBrief, runUrl } from "./helpers.mjs";

const pr = { org: "acme", repo: "payments", number: 248 };
const PR_ARG = "acme/payments#248";
const briefWith = (patch = {}) => {
  const b = exampleBrief();
  return { ...b, pr: { ...b.pr, ...patch.pr }, ...(patch.title ? { pr: { ...b.pr, ...patch.pr, title: patch.title } } : {}) };
};
const comment = (brief) => ({ body: renderComment(brief, { runUrl }).body });
const plain = (n) => Array.from({ length: n }, (_, i) => ({ body: `plain ${i}` }));

/** A fake fetch that serves pages of comments and records each request. */
function fakeFetch(comments, { status = 200 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (status !== 200) return { ok: false, status, json: async () => ({}) };
    const page = Number(new URL(url).searchParams.get("page"));
    return { ok: true, status: 200, json: async () => comments.slice((page - 1) * 100, page * 100) };
  };
  return { fetch, calls };
}

test("parseArgs reads the pull request and the options", () => {
  assert.deepEqual(
    parseArgs(["--pr", "acme/payments#7", "--item", "x", "--question", "Q?", "--thread", "t.json", "--model", "m", "--claude", "/c"]),
    { pr: { org: "acme", repo: "payments", number: 7 }, item: "x", question: "Q?", thread: "t.json", model: "m", claude: "/c" },
  );
  for (const bad of [[], ["--pr", "acme/payments"], ["--pr", "acme/payments#0"], ["--pr", "acme/payments#7", "--nope", "1"], ["--pr", "acme/payments#7", "--item"]])
    assert.throws(() => parseArgs(bad), /Usage/);
});

test("findBrief takes the newest brief comment, also from a later page", async () => {
  const comments = [
    ...plain(100),
    comment(briefWith({ title: "Old" })),
    { body: "plain" },
    comment(briefWith({ title: "New" })),
    comment(briefWith({ pr: { number: 249 } })),
  ];
  const { fetch, calls } = fakeFetch(comments);
  assert.equal((await findBrief({ pr, token: "t0ken", fetch })).pr.title, "New");
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.init.headers.Authorization, "Bearer t0ken");
    assert.match(c.url, /\/repos\/acme\/payments\/issues\/248\/comments\?per_page=100&page=\d/);
  }
});

test("findBrief returns null when no comment holds a valid brief", async () => {
  const broken = { body: "<!-- crc-brief:v1 -->\n<!-- crc-brief-data\n{not json" };
  const { fetch } = fakeFetch([...plain(3), broken]);
  assert.equal(await findBrief({ pr, token: "t0ken", fetch }), null);
});

test("findBrief reports a GitHub failure without the token", async () => {
  const { fetch } = fakeFetch([], { status: 403 });
  await assert.rejects(findBrief({ pr, token: "t0ken", fetch }), (e) => /GitHub answered 403/.test(e.message) && !e.message.includes("t0ken"));
});

test("buildAskRequest takes the item, the context and the brief's commit", () => {
  const brief = exampleBrief();
  const r = buildAskRequest({ brief, itemId: brief.items[0].id, question: "Q?", thread: [] });
  assert.deepEqual([r.id, r.type, r.kind], [1, "ask", "question"]);
  assert.deepEqual(r.pr, { org: brief.pr.org, repo: brief.pr.repo, number: brief.pr.number });
  assert.equal(r.commit, brief.pr.headSha);
  assert.deepEqual(r.context, { documented: brief.context.problem.documented, interpretation: brief.context.problem.interpretation, approach: brief.context.approach });
  assert.equal(r.item.title, brief.items[0].title);
  assert.equal("model" in r, false);
  assert.equal("token" in r, false);
  assert.equal(buildAskRequest({ brief, itemId: "nope", question: "Q?", thread: [] }), null);
  assert.equal(buildAskRequest({ brief, itemId: brief.items[0].id, question: "Q?", thread: [], model: "m" }).model, "m");
});

test("readThread starts empty, reads turns, and refuses anything else", () => {
  const dir = mkdtempSync(join(tmpdir(), "ask-cli-"));
  assert.deepEqual(readThread(join(dir, "none.json")), []);
  const turn = { question: "Q?", answer: { text: "A.", view: "", couldNotConfirm: [], refs: [] } };
  writeFileSync(join(dir, "ok.json"), JSON.stringify([turn]));
  assert.deepEqual(readThread(join(dir, "ok.json")), [turn]);
  for (const [name, content] of [["a", "{"], ["b", "{}"], ["c", JSON.stringify([{ question: "Q?" }])]]) {
    writeFileSync(join(dir, name), content);
    assert.throws(() => readThread(join(dir, name)), /is not a thread file/);
  }
});

test("formatAnswer shows the view, the gaps, the code, the note and the numbers", () => {
  const base = { model: "claude-sonnet-5-5", refsMoved: 1, refsRemoved: 2, stats: { seconds: 41, turns: 6, costUsd: 0.0312 } };
  const text = formatAnswer({
    ...base,
    answer: { text: "Facts.", view: "Looks wrong.", couldNotConfirm: ["The provider."], refs: [{ path: "src/a.js", startLine: 2, endLine: 3, note: "The key." }] },
    behind: true,
  });
  for (const part of ["Facts.", "My view: Looks wrong.", "Could not confirm:", "The provider.", "Code:", "src/a.js:2-3  The key.",
    "The pull request has newer commits. This answer is about the older code.", "41 s · 6 turns · $0.03 · claude-sonnet-5-5 · 1 moved, 2 removed"])
    assert.ok(text.includes(part), part);
  const bare = formatAnswer({ ...base, answer: { text: "Facts.", view: "", couldNotConfirm: [], refs: [] }, behind: false });
  for (const part of ["My view", "Could not confirm", "Code:", "newer commits"]) assert.equal(bare.includes(part), false, part);
});

// ---- run ----
const answer = { text: "A.", view: "", couldNotConfirm: [], refs: [] };
const value = { answer, commit: "c", headSha: "c", behind: false, model: "m", refsMoved: 0, refsRemoved: 0, stats: { seconds: 1, turns: 1, costUsd: 0.01 } };

function setup({ comments = [comment(exampleBrief())], reply = { id: 1, ok: true, value }, env = { GH_TOKEN: "t0ken" }, claude = "/bin/claude", stage = "working" } = {}) {
  const lines = [];
  const requests = [];
  const { fetch, calls } = fakeFetch(comments);
  return {
    lines, requests, calls,
    go: (argv) => run({
      argv, env, fetch,
      log: (l) => lines.push(l),
      findClaude: () => claude ?? undefined,
      startHelper: async (request, options) => {
        requests.push({ request, options });
        options.onProgress(stage);
        return reply;
      },
    }),
  };
}
const ids = exampleBrief().items.map((i) => i.id);
const threadFile = () => join(mkdtempSync(join(tmpdir(), "ask-cli-")), "thread.json");

test("without --item, run lists the brief's items and starts no helper", async () => {
  const t = setup();
  assert.equal(await t.go(["--pr", PR_ARG]), 0);
  for (const id of ids) assert.ok(t.lines.some((l) => l.startsWith(id + "  [")), id);
  assert.equal(t.requests.length, 0);
});

test("a question prints the answer and adds the turn to the thread file", async () => {
  const t = setup();
  const file = threadFile();
  const argv = ["--pr", PR_ARG, "--item", ids[0], "--question", "Q1?", "--thread", file];
  assert.equal(await t.go(argv), 0);
  assert.equal(t.requests[0].request.token, "t0ken");
  assert.equal(t.requests[0].request.question, "Q1?");
  assert.deepEqual(t.requests[0].request.thread, []);
  assert.ok(t.lines.includes("working"));
  assert.ok(t.lines.some((l) => l.includes("A.")));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), [{ question: "Q1?", answer }]);
  assert.equal(readFileSync(file, "utf8").includes("t0ken"), false);
  assert.equal(await t.go(["--pr", PR_ARG, "--item", ids[0], "--question", "Q2?", "--thread", file]), 0);
  assert.deepEqual(t.requests[1].request.thread, [{ question: "Q1?", answer }]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).length, 2);
  assert.equal(t.lines.join("\n").includes("t0ken"), false);
});

test("no brief on the pull request ends with exit 1 and no helper", async () => {
  const t = setup({ comments: plain(2) });
  assert.equal(await t.go(["--pr", PR_ARG, "--item", ids[0], "--question", "Q?"]), 1);
  assert.ok(t.lines.some((l) => l.includes("No brief was found on this pull request")));
  assert.equal(t.requests.length, 0);
});

test("an unknown item lists the real ids and ends with exit 1", async () => {
  const t = setup();
  assert.equal(await t.go(["--pr", PR_ARG, "--item", "nope", "--question", "Q?"]), 1);
  assert.ok(t.lines.some((l) => l.includes("No item nope in this brief. Its items are:")));
  for (const id of ids) assert.ok(t.lines.some((l) => l.startsWith(id + "  [")));
  assert.equal(t.requests.length, 0);
});

test("a thread file that is not a thread ends with exit 1 and stays as it is", async () => {
  const t = setup();
  const file = threadFile();
  writeFileSync(file, "{}");
  assert.equal(await t.go(["--pr", PR_ARG, "--item", ids[0], "--question", "Q?", "--thread", file]), 1);
  assert.ok(t.lines.some((l) => l.includes("is not a thread file")));
  assert.equal(readFileSync(file, "utf8"), "{}");
  assert.equal(t.requests.length, 0);
});

test("a helper that closes without a reply ends with exit 1 and adds no turn", async () => {
  const t = setup({ reply: null });
  const file = threadFile();
  assert.equal(await t.go(["--pr", PR_ARG, "--item", ids[0], "--question", "Q?", "--thread", file]), 1);
  assert.ok(t.lines.includes("The helper stopped without an answer."));
  assert.equal(existsSync(file), false);
});

test("a helper error is printed with its code, and adds no turn", async () => {
  const t = setup({ reply: { id: 1, ok: false, error: { code: "commit_gone", message: "M" } } });
  const file = threadFile();
  assert.equal(await t.go(["--pr", PR_ARG, "--item", ids[0], "--question", "Q?", "--thread", file]), 1);
  assert.ok(t.lines.includes("commit_gone: M"));
  assert.equal(existsSync(file), false);
});

test("a missing GH_TOKEN ends with exit 1 before any request", async () => {
  const t = setup({ env: {} });
  assert.equal(await t.go(["--pr", PR_ARG]), 1);
  assert.ok(t.lines.some((l) => l.includes("Set GH_TOKEN to a GitHub token")));
  assert.equal(t.calls.length, 0);
});

test("a missing Claude Code path ends with exit 1", async () => {
  const t = setup({ claude: null });
  assert.equal(await t.go(["--pr", PR_ARG, "--item", ids[0], "--question", "Q?"]), 1);
  assert.ok(t.lines.some((l) => l.includes("Could not find Claude Code")));
  assert.equal(t.requests.length, 0);
});

test("--question without --item is a usage error", async () => {
  const t = setup();
  assert.equal(await t.go(["--pr", PR_ARG, "--question", "Q?"]), 2);
  assert.equal(t.calls.length, 0);
});

test("--item without --question is a usage error", async () => {
  const t = setup();
  assert.equal(await t.go(["--pr", PR_ARG, "--item", ids[0]]), 2);
  assert.equal(t.requests.length, 0);
});

// ---- the terminal ----
const OSC52 = "\x1b]52;c;ZXZpbA==\x07";
const hasControl = (text) => /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text);

test("item titles from the brief are printed without control characters", async () => {
  const brief = exampleBrief();
  brief.items[0].title = `Evil${OSC52} title\u009b31m`;
  const t = setup({ comments: [comment(brief)] });
  assert.equal(await t.go(["--pr", PR_ARG]), 0);
  const line = t.lines.find((l) => l.startsWith(brief.items[0].id + "  ["));
  assert.ok(line.includes("Evil]52;c;ZXZpbA== title31m"), line);
  for (const l of t.lines) assert.equal(hasControl(l), false, JSON.stringify(l));
});

test("the answer, the progress and an error are printed without control characters", async () => {
  const evil = { ...value, answer: { ...answer, text: `First${OSC52}\nSecond`, view: `V\x1b[2J`, refs: [{ path: "a\x1b.js", startLine: 1, endLine: 1, note: "N\u0085" }] } };
  const t = setup({ reply: { id: 1, ok: true, value: evil }, stage: "analyzing\x1b]0;x\x07" });
  assert.equal(await t.go(["--pr", PR_ARG, "--item", ids[0], "--question", "Q?"]), 0);
  const printed = t.lines.join("\n");
  for (const l of t.lines) assert.equal(hasControl(l.replaceAll("\n", "")), false, JSON.stringify(l));
  assert.ok(printed.includes("First]52;c;ZXZpbA==\nSecond"), printed);
  assert.ok(t.lines.includes("analyzing]0;x"), JSON.stringify(t.lines));
  assert.equal(formatAnswer(evil).includes("\x1b"), false);

  const failing = setup({ reply: { id: 1, ok: false, error: { code: "unknown\x1b", message: `M${OSC52}` } } });
  assert.equal(await failing.go(["--pr", PR_ARG, "--item", ids[0], "--question", "Q?"]), 1);
  assert.ok(failing.lines.includes("unknown: M]52;c;ZXZpbA=="), JSON.stringify(failing.lines));
});

test("findBrief compares the organization and the repository without case", async () => {
  const { fetch } = fakeFetch([comment(exampleBrief())]);
  const found = await findBrief({ pr: { org: pr.org.toUpperCase(), repo: "PayMents", number: pr.number }, token: "t0ken", fetch });
  assert.notEqual(found, null);
});

test("helperEnv removes GH_TOKEN and keeps the rest", () => {
  const env = { GH_TOKEN: "t0ken", PATH: "/bin", HOME: "/h" };
  assert.deepEqual(helperEnv(env), { PATH: "/bin", HOME: "/h" });
  assert.equal(env.GH_TOKEN, "t0ken");
});

/** Writes a stand-in for host/main.mjs that answers with the given program body. */
function fakeHelper(body) {
  const dir = mkdtempSync(join(tmpdir(), "ask-cli-helper-"));
  const protocol = new URL("../host/protocol.mjs", import.meta.url).href;
  const path = join(dir, "helper.mjs");
  writeFileSync(path, `import { createDecoder, encodeMessage } from ${JSON.stringify(protocol)};
const send = (m) => process.stdout.write(encodeMessage(m));
let request;
process.stdin.on("data", createDecoder((m) => { request = m; onRequest(m); }, () => {}));
// A stand-in never outlives a failed test.
setTimeout(() => process.exit(3), 3000);
${body}
`);
  return path;
}

test("startHelper starts the helper without GH_TOKEN in its environment", async () => {
  const script = fakeHelper(`function onRequest(m) { send({ id: m.id, ok: true, value: { envToken: process.env.GH_TOKEN ?? null, token: m.token } }); }
process.stdin.on("end", () => process.exit(0));`);
  const saved = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "t0ken";
  try {
    const reply = await startHelper({ id: 1, type: "ask", token: "t0ken" }, { claudePath: "/bin/claude", onProgress: () => {}, script });
    assert.deepEqual(reply.value, { envToken: null, token: "t0ken" });
  } finally {
    if (saved === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = saved;
  }
});

test("Ctrl+C in the tool closes the helper's input and waits for its last reply", { timeout: 10000 }, async () => {
  // The fake helper stops only when its input closes, as the real one does.
  const script = fakeHelper(`function onRequest(m) { send({ id: m.id, type: "progress", stage: "analyzing" }); }
process.stdin.on("end", () => { send({ id: request.id, ok: false, error: { code: "cancelled", message: "The run was stopped." } }); process.exit(0); });`);
  const before = process.listenerCount("SIGINT");
  const reply = await startHelper({ id: 1, type: "ask" }, { claudePath: "/bin/claude", onProgress: () => process.emit("SIGINT"), script });
  assert.equal(reply?.error?.code, "cancelled");
  assert.equal(process.listenerCount("SIGINT"), before);
});
