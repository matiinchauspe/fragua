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
const BUNDLE = "fixes.bundle";
const KEPT_REF = "refs/fragua/kept";

export const NO_REASON = "the run failed before giving a reason; see the log";

export function outcomePath(dir: string): string {
  return path.join(dir, FILE);
}

export function bundlePath(dir: string): string {
  return path.join(dir, BUNDLE);
}

export function readOutcome(dir: string): Outcome {
  try {
    const parsed: unknown = JSON.parse(readFileSync(outcomePath(dir), "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Outcome) : {};
  } catch {
    return {};
  }
}

/** Keeps what earlier writers recorded, because the poll, the prefetch and review.ts each add a part. */
export function writeOutcome(dir: string, part: Outcome): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(outcomePath(dir), `${JSON.stringify({ ...readOutcome(dir), ...part })}\n`);
}

export function clearOutcome(dir: string): void {
  rmSync(outcomePath(dir), { force: true });
  rmSync(bundlePath(dir), { force: true });
}

/** The kept commits travel to `publish` as a bundle of head..tip; a bundle takes only refs, so the tip gets one. */
export function bundleKept(cwd: string, headSha: string, tip: string, dir: string): void {
  const git = (...args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(`\`git ${args.join(" ")}\` failed: ${proc.stderr.toString().trim()}`);
  };
  git("update-ref", KEPT_REF, tip);
  try {
    git("bundle", "create", bundlePath(dir), KEPT_REF, `^${headSha}`);
  } finally {
    Bun.spawnSync(["git", "update-ref", "-d", KEPT_REF], { cwd, stdout: "ignore", stderr: "ignore" });
  }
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
