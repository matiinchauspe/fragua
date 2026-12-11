import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const text = readFileSync(path.join(import.meta.dir, "..", "..", "workflows", "review.yml"), "utf8");

function step(name: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (start < 0) throw new Error(`no step named "${name}" in workflows/review.yml`);
  const end = lines.findIndex((l, i) => i > start && /^ {6}- name:/.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

function script(name: string): string {
  const body = step(name).split("\n");
  const run = body.findIndex((l) => l.trim() === "run: |");
  if (run < 0) throw new Error(`step "${name}" has no run block`);
  return body
    .slice(run + 1)
    .map((l) => l.slice(10))
    .join("\n");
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

  test("review.ts, push-fixes.sh and the lock stamp are read from the base checkout", () => {
    const review = step("Review the pull request");
    expect(review).toContain('bun "$BASE_DIR/.crisol/agent-workflows/review/review.ts"');
    expect(review).toContain('--lock "$BASE_DIR/.fragua/lock"');
    expect(step("Push the fixes with a lease")).toContain('bash "$BASE_DIR/.crisol/agent-workflows/review/push-fixes.sh"');
  });

  test("no step runs task code from a path the PR branch supplies", () => {
    const uses = text.split("\n").filter((l) => !/^\s*#/.test(l) && l.includes(".crisol/agent-workflows"));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toContain("$BASE_DIR/");
  });

  test("the review and the push keep the PR checkout as their working directory, where the Gates are read", () => {
    expect(step("Review the pull request")).toContain("working-directory: pr");
    expect(step("Push the fixes with a lease")).toContain("working-directory: pr");
  });

  test("the skill is read from the base checkout", () => {
    expect(step("Review the pull request")).toContain('--skill "$BASE_DIR/.agents/skills/yun-review-work/SKILL.md"');
  });

  test("the installed-base check runs before the check poll and the PR checkout", () => {
    const names = [...text.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
    const at = names.indexOf("Require an installed base");
    expect(at).toBeGreaterThan(names.indexOf("Checkout the base"));
    expect(at).toBeLessThan(names.indexOf("Refuse a red PR, wait for a pending one"));
  });

  test("Bun is set up before the check poll, and the poll runs its entry from the base checkout", () => {
    const names = [...text.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
    const poll = "Refuse a red PR, wait for a pending one";
    expect(names.indexOf("Set up Bun")).toBeGreaterThanOrEqual(0);
    expect(names.indexOf("Set up Bun")).toBeLessThan(names.indexOf(poll));
    expect(step(poll)).toContain('run: bun "$BASE_DIR/.crisol/agent-workflows/review/check-poll.ts"');
  });

  test("the prefetch runs its entry from the base checkout, in the PR checkout, and holds no logic of its own", () => {
    const prefetch = step("Prefetch the review inputs");
    expect(prefetch).toContain("working-directory: pr");
    expect(prefetch).toContain('run: bun "$BASE_DIR/.crisol/agent-workflows/review/review-inputs.ts"');
    const names = [...text.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);
    expect(names.indexOf("Prefetch the review inputs")).toBeGreaterThan(names.indexOf("Set up Bun"));
  });

  describe("Require an installed base", () => {
    let root: string;
    let base: string;
    let tmp: string;

    beforeEach(() => {
      root = mkdtempSync(path.join(tmpdir(), "installed-base-test-"));
      base = path.join(root, "base");
      tmp = path.join(root, "tmp");
      mkdirSync(tmp);
      mkdirSync(path.join(base, ".crisol/agent-workflows/review"), { recursive: true });
      mkdirSync(path.join(base, ".agents/skills/yun-review-work"), { recursive: true });
    });

    afterEach(() => rmSync(root, { recursive: true, force: true }));

    function check() {
      const proc = Bun.spawnSync(["bash", "-c", script("Require an installed base")], {
        env: { PATH: process.env.PATH, BASE_DIR: base, BASE_REF: "main", RUNNER_TEMP: tmp },
        stdout: "pipe",
        stderr: "pipe",
      });
      const reasonFile = path.join(tmp, "failure_reason.txt");
      return { code: proc.exitCode, reason: existsSync(reasonFile) ? readFileSync(reasonFile, "utf8") : "" };
    }

    function install() {
      mkdirSync(path.join(base, ".fragua"), { recursive: true });
      writeFileSync(path.join(base, ".fragua/lock"), "yunque@x\n");
      writeFileSync(path.join(base, ".agents/skills/yun-review-work/SKILL.md"), "skill\n");
      writeFileSync(path.join(base, ".crisol/agent-workflows/review/review.ts"), "");
    }

    test("an installed base passes", () => {
      install();
      expect(check()).toEqual({ code: 0, reason: "" });
    });

    test.each([
      [".crisol/agent-workflows/review"],
      [".fragua/lock"],
      [".agents/skills/yun-review-work/SKILL.md"],
    ])("a base without %s fails and the reason names it, says to merge the install, and to re-add the label", (missing) => {
      install();
      rmSync(path.join(base, missing), { recursive: true });
      const r = check();
      expect(r.code).toBe(1);
      expect(r.reason).toContain(`\`${missing}\``);
      expect(r.reason).toContain("merge the fragua install");
      expect(r.reason).toContain("re-add `agent:review`");
    });

    test("a base with nothing installed fails on the first missing path", () => {
      rmSync(base, { recursive: true });
      mkdirSync(base);
      const r = check();
      expect(r.code).toBe(1);
      expect(r.reason).toContain(".crisol/agent-workflows/review");
    });
  });
});
