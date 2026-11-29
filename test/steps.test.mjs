import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostError } from "../host/checkout.mjs";
import { checkRunRequest, claudeRunner, runClaudeForOutput } from "../host/steps.mjs";

function sleepingProgram() {
  const dir = mkdtempSync(join(tmpdir(), "crc-claude-"));
  const path = join(dir, "claude");
  writeFileSync(path, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(path, 0o755);
  return { dir, path };
}

test("a time limit given with the call replaces the runner's own, and the message names it", async () => {
  const { dir, path } = sleepingProgram();
  try {
    const started = Date.now();
    const result = await claudeRunner(path, 60 * 60 * 1000)({ args: [], cwd: dir, timeoutMs: 200 });
    assert.ok(Date.now() - started < 5000);
    assert.match(result.stderr, /Claude Code did not finish within 0 minutes\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runClaudeForOutput hands the time limit to the runner and returns the structured output", async () => {
  let seen;
  const runClaude = async (call) => ((seen = call), { code: 0, stdout: JSON.stringify({ is_error: false, num_turns: 3, total_cost_usd: 0.1, structured_output: { a: 1 } }), stderr: "" });
  const out = await runClaudeForOutput({ runClaude, args: ["x"], cwd: "/tmp", token: "t0ken", timeoutMs: 300000 });
  assert.deepEqual(out, { structured: { a: 1 }, turns: 3, costUsd: 0.1 });
  assert.equal(seen.timeoutMs, 300000);
});

test("runClaudeForOutput reports no structured output as claude_failed", async () => {
  const runClaude = async () => ({ code: 0, stdout: JSON.stringify({ is_error: false }), stderr: "" });
  await assert.rejects(runClaudeForOutput({ runClaude, args: [], cwd: "/tmp", token: "t" }),
    (e) => e instanceof HostError && e.code === "claude_failed" && e.message === "Claude Code returned no structured output.");
});

test("runClaudeForOutput removes the token from Claude Code's failure text", async () => {
  const runClaude = async () => ({ code: 1, stdout: "", stderr: "bad t0ken here" });
  await assert.rejects(runClaudeForOutput({ runClaude, args: [], cwd: "/tmp", token: "t0ken" }),
    (e) => e.code === "claude_failed" && !e.message.includes("t0ken") && e.message.includes("[token]"));
});

test("checkRunRequest returns the names and refuses a bad token or model", () => {
  assert.deepEqual(checkRunRequest({ pr: { org: "acme", repo: "payments", number: 7 }, token: "t0ken", model: "claude-sonnet-5-5" }),
    { org: "acme", repo: "payments", number: 7, fullName: "acme/payments" });
  assert.throws(() => checkRunRequest({ pr: { org: "acme", repo: "payments", number: 7 }, token: "a b", model: "m" }), (e) => e.code === "invalid");
  assert.throws(() => checkRunRequest({ pr: { org: "acme", repo: "payments", number: 7 }, token: "t0ken", model: "-x" }), (e) => e.code === "invalid");
});
