// The steps that every local run shares: check the request, read the pull request, run Claude Code.
import { spawn } from "node:child_process";
import { prepare } from "../scripts/prepare.mjs";
import { HostError, validatePr } from "./checkout.mjs";

/** Claude Code is stopped after this long. */
export const CLAUDE_TIMEOUT_MS = 20 * 60 * 1000;
/** One git command is stopped after this long. A stalled fetch must not hold the run forever. */
export const GIT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Printable characters without spaces, as GitHub tokens are. Anything else is refused before use:
 * a line break would make the request library fail with the token in its error text.
 * @param {unknown} value
 * @returns {boolean}
 */
export const isToken = (value) => typeof value === "string" && /^[\x21-\x7e]{1,255}$/.test(value);

/**
 * The model name becomes a command-line argument. A leading "-" would make it an option.
 * @param {unknown} value
 * @returns {boolean}
 */
export const isModel = (value) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,99}$/.test(value);

const firstLine = (text) => String(text ?? "").trim().split("\n")[0] ?? "";

/**
 * Stops the run when the caller has cancelled it.
 * @param {AbortSignal} [signal]
 * @throws {HostError}
 */
export const stopIfCancelled = (signal) => {
  if (signal?.aborted) throw new HostError("cancelled", "The run was stopped.");
};

/**
 * Starts Claude Code and collects its output. It never rejects: a failure shows in `code` and `stderr`.
 * A `timeoutMs` in the call replaces the runner's own limit.
 * @param {string} claudePath
 * @param {number} [timeoutMs]
 * @returns {(call: { args: string[], cwd: string, signal?: AbortSignal, timeoutMs?: number }) => Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
export function claudeRunner(claudePath, timeoutMs = CLAUDE_TIMEOUT_MS) {
  return ({ args, cwd, signal, timeoutMs: callTimeoutMs }) =>
    new Promise((resolve) => {
      const limitMs = callTimeoutMs ?? timeoutMs;
      // stdin is closed: Claude Code otherwise waits for piped input before it starts.
      let child;
      try {
        child = spawn(claudePath, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        // For example an argument with a NUL character: spawn throws instead of emitting "error".
        resolve({ code: null, stdout: "", stderr: error.message });
        return;
      }
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const stop = () => child.kill("SIGTERM");
      const timer = setTimeout(() => ((timedOut = true), stop()), limitMs);
      signal?.addEventListener("abort", stop, { once: true });
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const finish = (code, extra = "") => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        resolve({ code, stdout, stderr: timedOut ? `Claude Code did not finish within ${Math.round(limitMs / 60000)} minutes.` : stderr + extra });
      };
      child.on("error", (error) => finish(null, error.message));
      child.on("close", (code) => finish(code));
    });
}

/**
 * Checks the parts of a request that every run has: the pull request, the token and the model.
 * @param {{ pr: unknown, token: unknown, model: unknown }} input
 * @returns {{ org: string, repo: string, number: number, fullName: string }}
 * @throws {HostError}
 */
export function checkRunRequest({ pr, token, model }) {
  const { org, repo, number } = validatePr(pr);
  if (!isToken(token)) throw new HostError("invalid", "The request has no usable GitHub token.");
  if (!isModel(model)) throw new HostError("invalid", "The model name is not valid.");
  return { org, repo, number, fullName: `${org}/${repo}` };
}

/**
 * Reads the pull request from GitHub.
 * @param {{ fullName: string, number: number, token: string, fetch: typeof fetch }} input
 * @returns {Promise<any>} The facts `prepare` returns.
 * @throws {HostError}
 */
export async function readPullRequest({ fullName, number, token, fetch }) {
  try {
    return await prepare({ repo: fullName, number, fetch, token });
  } catch (error) {
    if (error.code === "not_found") throw new HostError("not_found", error.message);
    if (error.code === "fork") throw new HostError("invalid", error.message);
    throw new HostError("github", `Could not read pull request #${number} of ${fullName} from GitHub. ${String(error.message).replaceAll(token, "[token]")}`);
  }
}

/**
 * Runs Claude Code and returns its structured output.
 * @param {{ runClaude: Function, args: string[], cwd: string, signal?: AbortSignal, token: string, timeoutMs?: number }} input
 * @returns {Promise<{ structured: unknown, turns: number, costUsd: number }>}
 * @throws {HostError}
 */
export async function runClaudeForOutput({ runClaude, args, cwd, signal, token, timeoutMs }) {
  const result = await runClaude({ args, cwd, signal, timeoutMs });
  stopIfCancelled(signal);

  let output = null;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    // Claude Code stopped before it could print its result.
  }
  if (result.code !== 0 || !output || output.is_error) {
    const reason = output?.result || firstLine(result.stderr) || `exit code ${result.code}`;
    throw new HostError("claude_failed", `Claude Code did not finish: ${String(reason).replaceAll(token, "[token]")}`);
  }
  if (output.structured_output === undefined || output.structured_output === null) {
    throw new HostError("claude_failed", "Claude Code returned no structured output.");
  }
  return { structured: output.structured_output, turns: output.num_turns ?? 0, costUsd: output.total_cost_usd ?? 0 };
}
