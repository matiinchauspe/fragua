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

/** Text the repo does not control, as inline code it cannot break out of: the reason is posted as markdown. */
export function code(text: string): string {
  const clean = text.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  const longest = Math.max(0, ...[...clean.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  // CommonMark strips one space from each end, so a backtick at the edge stays apart from the fence.
  const pad = /^[` ]|[` ]$/.test(clean) ? " " : "";
  return `${fence}${pad}${clean}${pad}${fence}`;
}

export function missingCheckReason(checkName: string, headSha: string, checkRuns: string[]): string {
  const listed = checkRuns.length === 0 ? "none" : checkRuns.map(code).join(", ");
  return `no check run is named ${code(checkName)} at ${code(headSha)}; the check runs there are: ${listed}`;
}

export function blockedComment(reason: string | undefined, runUrl: string): string {
  const why = reason === undefined || reason.trim() === "" ? NO_REASON : reason;
  return [`The agent review stopped: ${why}`, "", `Run: ${runUrl}`, "", "Re-add `agent:review` to retry.", ""].join("\n");
}

/** A tip the agent rewrote past the head would force-push over history the head still holds. */
export function descendsFrom(cwd: string, headSha: string, tip: string): boolean {
  return Bun.spawnSync(["git", "merge-base", "--is-ancestor", headSha, tip], { cwd, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}
