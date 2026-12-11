import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Verdict } from "./findings";
import type { ReviewRequest } from "./review-request";

export interface Outcome {
  tip?: string;
  verdict?: Verdict;
  request?: ReviewRequest;
  /** A Review with a reason publishes no review. */
  reason?: string;
}

const FILE = "outcome.json";

export const NO_REASON = "the run failed before giving a reason; see the log";

export function outcomePath(dir: string): string {
  return path.join(dir, FILE);
}

export function readOutcome(dir: string): Outcome {
  try {
    return JSON.parse(readFileSync(outcomePath(dir), "utf8")) as Outcome;
  } catch {
    return {};
  }
}

/** Keeps what earlier writers recorded, because the poll, review.ts and publish.ts each add a part. */
export function writeOutcome(dir: string, part: Outcome): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(outcomePath(dir), `${JSON.stringify({ ...readOutcome(dir), ...part })}\n`);
}

export function clearOutcome(dir: string): void {
  rmSync(outcomePath(dir), { force: true });
}

export function blockedComment(reason: string | undefined, runUrl: string): string {
  const why = reason === undefined || reason.trim() === "" ? NO_REASON : reason;
  return [`The agent review stopped: ${why}`, "", `Run: ${runUrl}`, "", "Re-add `agent:review` to retry.", ""].join("\n");
}

/** A tip the agent rewrote past the head would force-push over history the head still holds. */
export function descendsFrom(cwd: string, headSha: string, tip: string): boolean {
  return Bun.spawnSync(["git", "merge-base", "--is-ancestor", headSha, tip], { cwd, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}
