/** Version of the extraction guidance that prompt/brief-prompt.md follows: Checks only. */
export const GUIDANCE_VERSION = "v0.3";
/** Version of the guidance that prompt/brief-prompt-with-learnings.md follows: Checks and Learnings. */
export const LEARNINGS_GUIDANCE_VERSION = "v0.2";

/**
 * Builds a brief in the contract format.
 * Claude Code supplies only the judgment parts (context, reading path, items).
 * The PR facts and the metadata come from the workflow, so the model cannot get them wrong.
 * @param {{ generation: any, pr: any, model: string, now: string, guidanceVersion?: string }} input
 *   `guidanceVersion` is recorded in the brief. It defaults to the version of the built-in prompt.
 */
export function assembleBrief({ generation, pr, model, now, guidanceVersion = GUIDANCE_VERSION }) {
  return {
    schemaVersion: 1,
    pr: {
      org: pr.org,
      repo: pr.repo,
      number: pr.number,
      url: pr.url,
      title: pr.title,
      headSha: pr.headSha,
      baseSha: pr.baseSha,
    },
    context: generation?.context,
    readingPath: generation?.readingPath,
    items: generation?.items,
    meta: { source: "generated", generatedAt: now, guidanceVersion, model },
  };
}
