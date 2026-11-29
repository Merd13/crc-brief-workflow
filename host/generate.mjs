// One local run: from a pull request to the rendered brief comment.
// It uses the same prompt, schema, validation and rendering as the GitHub Action.
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { workspaceReader } from "../lib/anchors.mjs";
import { localClaudeArgs } from "../lib/claude-args.mjs";
import { INPUT_DIR, writeBriefInputs } from "../lib/inputs.mjs";
import { LEARNINGS_GUIDANCE_VERSION } from "../lib/assemble.mjs";
import { buildComment } from "../scripts/post.mjs";
import { buildPrompt } from "../scripts/prepare.mjs";
import { HostError, isolatedGit, prepareCheckout } from "./checkout.mjs";
import { checkRunRequest, CLAUDE_TIMEOUT_MS, claudeRunner, GIT_TIMEOUT_MS, readPullRequest, runClaudeForOutput, stopIfCancelled } from "./steps.mjs";

export const DEFAULT_MODEL = "claude-opus-5-5";
export { CLAUDE_TIMEOUT_MS, GIT_TIMEOUT_MS, claudeRunner };

/** An uploaded instruction may be this long, measured in UTF-8 bytes (64 KB). */
export const MAX_INSTRUCTION_BYTES = 65536;

/**
 * The mark a brief carries when an uploaded instruction wrote it. The hash covers the text as sent,
 * before any placeholder is filled, so the same upload always gets the same mark.
 * @param {string} text
 * @returns {string} "custom:" and 8 hexadecimal characters
 */
export function customGuidanceVersion(text) {
  return "custom:" + createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
}

/**
 * The instruction that ships with this helper: Checks only, or with `learnings` also Learnings.
 * @param {string} home This repository's folder.
 * @param {{ learnings?: boolean }} [options]
 * @returns {string}
 */
export function builtInInstruction(home, { learnings = false } = {}) {
  return readFileSync(join(home, learnings ? "prompt/brief-prompt-with-learnings.md" : "prompt/brief-prompt.md"), "utf8");
}

// Refuses an instruction that cannot be used. This runs before any GitHub request, git command or Claude call.
function checkInstruction(instruction, { repo, number }) {
  if (instruction === undefined) return;
  if (typeof instruction !== "string" || instruction.trim() === "") {
    throw new HostError("invalid", "The instruction must be text that is not empty.");
  }
  if (instruction.includes("\0")) {
    throw new HostError("invalid", "The instruction contains a NUL character, which cannot be passed to Claude Code.");
  }
  if (Buffer.byteLength(instruction, "utf8") > MAX_INSTRUCTION_BYTES) {
    throw new HostError("invalid", `The instruction is longer than ${MAX_INSTRUCTION_BYTES / 1024} KB.`);
  }
  try {
    // A trial fill with the real names finds an unknown placeholder now, not after the checkout.
    buildPrompt(instruction, { repo, number, baseSha: "0".repeat(40), headSha: "0".repeat(40) });
  } catch (error) {
    throw new HostError("invalid", error.message);
  }
}

/**
 * @param {{ pr: unknown, token: string, model?: string, instruction?: string, learnings?: boolean, signal?: AbortSignal,
 *           onProgress?: (stage: "reading_pr" | "fetching_code" | "analyzing" | "validating") => void,
 *           deps: { fetch: typeof fetch, run: Function, runClaude: Function, cacheDir: string, home: string, now: () => string } }} input
 *   `deps.home` is this repository's folder; `deps.cacheDir` holds the helper's clones.
 *   `learnings`: use the built-in instruction that also asks for Learnings. An uploaded `instruction` wins.
 * @returns {Promise<{ body: string, compact: boolean, brief: any, headSha: string,
 *                     stats: { seconds: number, turns: number, costUsd: number, anchorsMoved: number } }>}
 * @throws {HostError}
 */
export async function generate({ pr, token, model = DEFAULT_MODEL, instruction, learnings = false, deps, onProgress = () => {}, signal }) {
  const { org, repo, number, fullName } = checkRunRequest({ pr, token, model });
  checkInstruction(instruction, { repo: fullName, number });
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
    token,
    run,
  });
  try {
    stopIfCancelled(signal);
    await writeBriefInputs({ cwd: checkout.dir, pr: facts, run: isolatedGit(run) });

    onProgress("analyzing");
    const prompt = buildPrompt(instruction ?? builtInInstruction(deps.home, { learnings }), {
      repo: fullName,
      number,
      baseSha: facts.baseSha,
      headSha: facts.headSha,
    });
    const schema = readFileSync(join(deps.home, "contract/generation.schema.json"), "utf8").trim();
    const { structured, turns, costUsd } = await runClaudeForOutput({
      runClaude: deps.runClaude,
      args: localClaudeArgs({ model, schema, prompt }),
      cwd: checkout.dir,
      signal,
      token,
    });

    onProgress("validating");
    // The helper's input files are not part of the pull request: a reference to them must not pass.
    rmSync(join(checkout.dir, INPUT_DIR), { recursive: true, force: true });
    const built = buildComment({
      structuredOutput: JSON.stringify(structured),
      pr: facts,
      model,
      now: deps.now(),
      guidanceVersion: instruction !== undefined ? customGuidanceVersion(instruction) : learnings ? LEARNINGS_GUIDANCE_VERSION : undefined,
      readLines: workspaceReader(checkout.dir),
      runUrl: undefined,
    });
    if (!built.ok) throw new HostError("invalid_brief", built.errors.join("\n"));
    return {
      body: built.body,
      compact: built.compact,
      brief: built.brief,
      headSha: facts.headSha,
      stats: {
        seconds: Math.round((Date.now() - started) / 1000),
        turns: turns,
        costUsd: costUsd,
        anchorsMoved: built.anchorsMoved,
      },
    };
  } finally {
    await checkout.cleanup();
  }
}
