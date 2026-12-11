import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { blockedComment, NO_REASON } from "./outcome";

const text = readFileSync(path.join(import.meta.dir, "..", "..", "workflows", "review.yml"), "utf8");

function step(name: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (start < 0) throw new Error(`no step named "${name}" in workflows/review.yml`);
  const end = lines.findIndex((l, i) => i > start && /^ {6}- name:/.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

const stepNames = () => [...text.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);

function script(name: string): string {
  const lines = step(name).split("\n");
  const at = lines.findIndex((l) => l.trim() === "run: |");
  if (at < 0) throw new Error(`step "${name}" has no run block`);
  const body = lines.slice(at + 1);
  const indent = body[0].length - body[0].trimStart().length;
  return body.map((l) => l.slice(indent)).join("\n");
}

type RunState = { jobFailed: boolean; outcomes: Record<string, string>; files: string[] };

// Mirrors Actions for the expressions this workflow uses: an if: with no status function is
// implicitly success() && (...). An unknown step id throws, where Actions would read it as ''
// and let a typo pass.
function runs(name: string, state: RunState): boolean {
  const match = step(name).match(/^\s*if: (.+)$/m);
  if (!match) return !state.jobFailed;
  let expr = match[1].trim();
  if (!/\b(always|success|failure|cancelled)\(\)/.test(expr)) expr = `success() && (${expr})`;
  const js = expr
    .replace(/\balways\(\)/g, "true")
    .replace(/\bsuccess\(\)/g, String(!state.jobFailed))
    .replace(/\bfailure\(\)/g, String(state.jobFailed))
    .replace(/\bcancelled\(\)/g, "false")
    .replace(/steps\.([\w-]+)\.outcome/g, (_, id: string) => {
      if (!(id in state.outcomes)) throw new Error(`step "${name}" reads steps.${id}, which the test state does not set`);
      return JSON.stringify(state.outcomes[id]);
    })
    .replace(/hashFiles\('([^']+)'\)/g, (_, file: string) => JSON.stringify(state.files.includes(file) ? "hash" : ""))
    .replace(/(?<![!=])==(?!=)/g, "===")
    .replace(/!=(?!=)/g, "!==");
  return new Function(`return (${js});`)() as boolean;
}

const PUBLISH_TS = "base/.crisol/agent-workflows/review/publish.ts";
const PUBLISH_STEPS = ["Publish the Outcome", "Block when the base cannot publish"];
const publishing = (state: RunState) => PUBLISH_STEPS.filter((name) => runs(name, state));

const REVIEW_DIR = ".crisol/agent-workflows/review";
const invokedEntries = (source = text) => [...source.matchAll(/bun "\$BASE_DIR\/\.crisol\/agent-workflows\/review\/([^"]+)"/g)].map((m) => m[1]);
const INSTALL = [".fragua/lock", ".agents/skills/yun-review-work/SKILL.md"];

function installedBaseCheck(files: string[]): { exitCode: number; reason: string | undefined } {
  const root = mkdtempSync(path.join(tmpdir(), "installed-base-"));
  const base = path.join(root, "base");
  const temp = path.join(root, "temp");
  mkdirSync(temp, { recursive: true });
  for (const file of files) {
    mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    writeFileSync(path.join(base, file), "");
  }
  const proc = Bun.spawnSync(["bash", "-c", script("Require an installed base")], {
    env: { PATH: process.env.PATH, BASE_DIR: base, BASE_REF: "main", RUNNER_TEMP: temp },
    stdout: "pipe",
    stderr: "pipe",
  });
  const outcome = path.join(temp, "outcome.json");
  const reason = existsSync(outcome) ? JSON.parse(readFileSync(outcome, "utf8")).reason : undefined;
  rmSync(root, { recursive: true, force: true });
  return { exitCode: proc.exitCode, reason };
}

describe("the review workflow", () => {
  test("the base is checked out into a path of its own, apart from the PR checkout", () => {
    const base = step("Checkout the base");
    const pr = step("Checkout the pull request");
    expect(base).toContain("ref: ${{ github.event.pull_request.base.ref }}");
    expect(base).toContain("path: base");
    expect(pr).toContain("path: pr");
    expect(text).toContain("BASE_DIR: ${{ github.workspace }}/base");
  });

  test("review.ts, publish.ts and the lock stamp are read from the base checkout", () => {
    const review = step("Review the pull request");
    expect(review).toContain('bun "$BASE_DIR/.crisol/agent-workflows/review/review.ts"');
    expect(review).toContain('--lock "$BASE_DIR/.fragua/lock"');
    expect(step("Publish the Outcome")).toContain('bun "$BASE_DIR/.crisol/agent-workflows/review/publish.ts"');
  });

  test("no step runs task code from a path the PR branch supplies", () => {
    const uses = text.split("\n").filter((l) => !/^\s*#/.test(l) && !l.includes("hashFiles(") && l.includes(".crisol/agent-workflows"));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toContain("$BASE_DIR/");
  });

  test("no step that runs a task entry starts in a working directory of its own", () => {
    const entrySteps = stepNames().filter((name) => invokedEntries(step(name)).length > 0);
    expect(entrySteps).toHaveLength(invokedEntries().length);
    expect(entrySteps.filter((name) => step(name).includes("working-directory"))).toEqual([]);
  });

  test("each entry that works in the PR checkout is handed its path", () => {
    expect(step("Prefetch the review inputs")).toContain("PR_DIR: ${{ github.workspace }}/pr");
    expect(step("Review the pull request")).toContain('--cwd "$GITHUB_WORKSPACE/pr"');
    expect(step("Publish the Outcome")).toContain("PR_DIR: ${{ github.workspace }}/pr");
  });

  test("the skill is read from the base checkout", () => {
    expect(step("Review the pull request")).toContain('--skill "$BASE_DIR/.agents/skills/yun-review-work/SKILL.md"');
  });

  test("the installed-base check runs before the check poll and the PR checkout", () => {
    const names = stepNames();
    const at = names.indexOf("Require an installed base");
    expect(at).toBeGreaterThan(names.indexOf("Checkout the base"));
    expect(at).toBeLessThan(names.indexOf("Refuse a red PR, wait for a pending one"));
  });

  test("Bun is set up before the check poll, and the poll runs its entry from the base checkout", () => {
    const names = stepNames();
    const poll = "Refuse a red PR, wait for a pending one";
    expect(names.indexOf("Set up Bun")).toBeGreaterThanOrEqual(0);
    expect(names.indexOf("Set up Bun")).toBeLessThan(names.indexOf(poll));
    expect(step(poll)).toContain('run: bun "$BASE_DIR/.crisol/agent-workflows/review/check-poll.ts"');
  });

  test("the prefetch runs its entry from the base checkout and holds no logic of its own", () => {
    expect(step("Prefetch the review inputs")).toContain('run: bun "$BASE_DIR/.crisol/agent-workflows/review/review-inputs.ts"');
    const names = stepNames();
    expect(names.indexOf("Prefetch the review inputs")).toBeGreaterThan(names.indexOf("Set up Bun"));
  });

  test("the installed-base check records its reason in outcome.json", () => {
    const check = step("Require an installed base");
    for (const found of [".crisol/agent-workflows/review", ".fragua/lock", ".agents/skills/yun-review-work/SKILL.md"]) expect(check).toContain(found);
    expect(check).toContain('> "$RUNNER_TEMP/outcome.json"');
  });

  test("the installed-base check passes a base that carries the install and every entry the workflow runs", () => {
    const entries = invokedEntries().map((entry) => `${REVIEW_DIR}/${entry}`);
    expect(installedBaseCheck([...INSTALL, ...entries])).toEqual({ exitCode: 0, reason: undefined });
  });

  test("a base with no install at all is told to merge the fragua install first", () => {
    expect(installedBaseCheck([])).toEqual({
      exitCode: 1,
      reason: "the base branch `main` has no `.crisol/agent-workflows/review`; merge the fragua install into it first, then re-add `agent:review`",
    });
  });

  test("the workflow runs the four task entries from the base", () => {
    expect(invokedEntries()).toEqual(["check-poll.ts", "review-inputs.ts", "review.ts", "publish.ts"]);
  });

  test("a base missing any entry the workflow runs is told it carries an older fragua install, naming that entry", () => {
    const entries = invokedEntries();
    for (const missing of entries) {
      const present = entries.filter((entry) => entry !== missing).map((entry) => `${REVIEW_DIR}/${entry}`);
      expect(installedBaseCheck([...INSTALL, ...present])).toEqual({
        exitCode: 1,
        reason: `the base branch \`main\` carries an older fragua install without \`${REVIEW_DIR}/${missing}\`; merge the fragua upgrade into it first, then re-add \`agent:review\``,
      });
    }
  });

  test("one step publishes the Outcome, after the publish token and the agent", () => {
    const names = stepNames();
    const publish = step("Publish the Outcome");
    expect(names.indexOf("Publish the Outcome")).toBe(names.indexOf("Mint the publish token") + 1);
    expect(names.indexOf("Mint the publish token")).toBeGreaterThan(names.indexOf("Review the pull request"));
    expect(publish).toContain("GH_TOKEN: ${{ steps.publish-token.outputs.token }}");
  });

  test("the fallback blocks, comments and clears in-progress, in the words blockedComment() uses", () => {
    const names = stepNames();
    const fallback = step("Block when the base cannot publish");
    expect(names.indexOf("Block when the base cannot publish")).toBe(names.indexOf("Publish the Outcome") + 1);
    expect(fallback).toContain("GH_TOKEN: ${{ steps.publish-token.outputs.token }}");
    expect(fallback).toContain("labels[]=agent:blocked");
    expect(fallback).toContain("labels/agent%3Ain-progress");
    expect(fallback).toContain('"$RUNNER_TEMP/outcome.json"');
    const comment = blockedComment("REASON", "URL").replace("REASON", "%s").replace("URL", "%s").replaceAll("\n", "\\n");
    expect(fallback).toContain(`printf '${comment}'`);
    expect(fallback).toContain(`reason="${NO_REASON}"`);
  });

  test("a Review that stopped before Bun was set up blocks through the fallback instead of publishing", () => {
    for (const bun of ["skipped", "failure"]) {
      expect(publishing({ jobFailed: true, outcomes: { "publish-token": "success", bun }, files: [PUBLISH_TS] })).toEqual(["Block when the base cannot publish"]);
    }
  });

  test("with Bun set up and publish.ts in the base, only the publish step runs", () => {
    for (const jobFailed of [false, true]) {
      expect(publishing({ jobFailed, outcomes: { "publish-token": "success", bun: "success" }, files: [PUBLISH_TS] })).toEqual(["Publish the Outcome"]);
    }
  });

  test("with publish.ts missing from the base, only the fallback runs", () => {
    for (const bun of ["success", "skipped"]) {
      expect(publishing({ jobFailed: true, outcomes: { "publish-token": "success", bun }, files: [] })).toEqual(["Block when the base cannot publish"]);
    }
  });

  test("without the publish token, neither publishing step runs", () => {
    expect(publishing({ jobFailed: true, outcomes: { "publish-token": "failure", bun: "skipped" }, files: [PUBLISH_TS] })).toEqual([]);
  });

  test("the agent step never holds the publish token", () => {
    expect(step("Review the pull request")).not.toContain("publish-token");
  });

  test("no step reads or writes the files the Outcome replaced", () => {
    for (const file of ["failure_reason.txt", "verdict.txt", "green-prefix.txt", "review-request.json", "push-fixes"]) expect(text).not.toContain(file);
  });
});
