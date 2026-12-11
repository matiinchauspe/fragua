import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { blockedComment, NO_REASON } from "./outcome";

const text = readFileSync(path.join(import.meta.dir, "..", "..", "workflows", "review.yml"), "utf8");

function step(name: string, source = text): string {
  const lines = source.split("\n");
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (start < 0) throw new Error(`no step named "${name}" in workflows/review.yml`);
  const end = lines.findIndex((l, i) => i > start && /^ {6}- name:/.test(l));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

const stepNames = (source = text) => [...source.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => m[1]);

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

type Env = Record<string, unknown> | undefined;
type Defaults = { run?: Record<string, unknown> } | undefined;
type Step = { name?: string; run?: string; shell?: string; "working-directory"?: string; env?: Env };
type Workflow = { env?: Env; defaults?: Defaults; jobs: Record<string, { env?: Env; defaults?: Defaults; steps?: Step[] }> };

// The installed workflow is a template: its @@PLACEHOLDERS@@ are not valid YAML until `fragua install` fills them.
const parseWorkflow = (source: string) => Bun.YAML.parse(source.replace(/@@\w+@@/g, "placeholder")) as Workflow;

const BUN_CALL = /(?:^|(?<=[\s;&|(`'"\/=]))bunx?(?=[\s;&|)`'"]|$)|\$\{\{[^}]*\bbun-path\b[^}]*\}\}/gm;
const CANONICAL_ENTRY = /^bun "\$BASE_DIR\/\.crisol\/agent-workflows\/review\/[\w-]+\.ts"(?=\s|$)/;
const CHANGES_DIRECTORY = /(?<![\w-])(?:cd|pushd)(?![\w-])|(?<![\w-])env\b[^\n;&|]*?\s(?:-C|--chdir)/;
const SETS_BUN_VARIABLE = /(?<![\w${])BUN_\w*=/;
const SETS_BASE_DIR = /(?<![\w${])BASE_DIR=/;

function entryCwdViolations(source: string): string[] {
  const violations: string[] = [];
  const workflow = parseWorkflow(source);
  const scoped = (scope: string, env: Env, defaults: Defaults) => {
    if (defaults?.run?.["working-directory"] !== undefined) violations.push(`${scope} defaults set a working directory for every step`);
    for (const key of Object.keys(env ?? {}).filter((key) => key.startsWith("BUN_"))) violations.push(`${scope} env sets ${key}`);
  };
  scoped("the workflow", workflow.env, workflow.defaults);
  if (workflow.env && "BASE_DIR" in workflow.env) violations.push("the workflow env sets BASE_DIR, which only the job's env may set");
  for (const [id, job] of Object.entries(workflow.jobs)) {
    scoped(`job "${id}"`, job.env, job.defaults);
    (job.steps ?? []).forEach((step, at) => {
      const label = step.name ? `"${step.name}"` : `step ${at + 1} of job "${id}"`;
      scoped(label, step.env, undefined);
      if (step.env && "BASE_DIR" in step.env) violations.push(`${label} env sets BASE_DIR, which only the job's env may set`);
      const lines = (step.run ?? "").split("\n").filter((line) => !/^\s*#/.test(line));
      const commands = lines.join("\n");
      if (SETS_BUN_VARIABLE.test(commands)) violations.push(`${label} sets a BUN_ variable in its run`);
      if (SETS_BASE_DIR.test(commands)) violations.push(`${label} sets BASE_DIR in its run, which only the job's env may set`);
      const calls = lines.flatMap((line) => [...line.matchAll(BUN_CALL)].map((call) => ({ line, at: call.index })));
      if (calls.length === 0) return;
      for (const key of ["working-directory", "shell"] as const) if (step[key] !== undefined) violations.push(`${label} sets ${key}, and it runs bun`);
      if (CHANGES_DIRECTORY.test(commands)) violations.push(`${label} changes directory, and it runs bun`);
      for (const { line, at } of calls) {
        const call = line.trimStart();
        if (at !== line.length - call.length || !CANONICAL_ENTRY.test(call)) violations.push(`${label} calls bun outside the canonical entry form: ${call}`);
      }
      if (calls.length > 1) violations.push(`${label} runs more than one task entry`);
    });
  }
  return violations;
}

function edited(from: string, to: string): string {
  const found = text.split(from).length - 1;
  if (found !== 1) throw new Error(`workflows/review.yml carries ${found} copies of: ${from}`);
  return text.replace(from, to);
}

const ENTRY = 'bun "$BASE_DIR/.crisol/agent-workflows/review/review-inputs.ts"';
const PREFETCH_RUN = `        run: ${ENTRY}`;
const prefetchRunning = (...commands: string[]) =>
  edited(PREFETCH_RUN, ["        run: |", ...commands.map((c) => `          ${c}`)].join("\n"));
const PREFETCH_STEP = ["      - name: Prefetch the review inputs", "        env:", "          GH_TOKEN: ${{ github.token }}", "          PR_DIR: ${{ github.workspace }}/pr", PREFETCH_RUN, ""].join("\n");
const prefetchAs = (...lines: string[]) => edited(PREFETCH_STEP, [...lines, ""].join("\n"));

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
    expect(entryCwdViolations(text)).toEqual([]);
  });

  test("a job-level default working directory breaks that invariant", () => {
    const runsOn = "    runs-on: ubuntu-latest\n";
    for (const defaults of [
      "    defaults:\n      run:\n        working-directory: pr\n",
      "    defaults: # every step\n      run:\n        working-directory: pr # the checkout\n",
      "    defaults: { run: { working-directory: pr } }\n",
      "    defaults: { run: { working-directory: pr } } # the checkout\n",
    ]) {
      expect(entryCwdViolations(edited(runsOn, runsOn + defaults)).join("\n")).toContain("defaults");
    }
  });

  test("a workflow-level default working directory breaks that invariant", () => {
    for (const defaults of ["defaults:\n  run:\n    working-directory: pr\n", "defaults: { run: { working-directory: pr } } # the checkout\n"]) {
      expect(entryCwdViolations(edited("jobs:\n", defaults + "jobs:\n")).join("\n")).toContain("defaults");
    }
  });

  test("a working-directory or shell on any step that calls bun breaks that invariant, whatever its key order", () => {
    const fixtures = {
      "working-directory": [
        prefetchAs(`      - run: ${ENTRY}`, "        working-directory: pr"),
        prefetchAs("      - working-directory: pr", `        run: ${ENTRY}`, "        name: Prefetch the review inputs"),
        prefetchAs(`      - { working-directory: pr, run: '${ENTRY}' }`),
      ],
      shell: [
        prefetchAs("      - name: Prefetch the review inputs", "        shell: bash --noprofile --norc -eo pipefail {0}", `        run: ${ENTRY}`),
        prefetchAs(`      - run: ${ENTRY}`, `        shell: sh -c "cd pr && bash -e {0}"`),
      ],
    };
    for (const [key, list] of Object.entries(fixtures)) {
      for (const fixture of list) expect(entryCwdViolations(fixture).join("\n")).toContain(`sets ${key}`);
    }
  });

  test("a cd into the PR checkout before a bun call breaks that invariant", () => {
    for (const cd of ["cd pr", "cd ./pr/app", 'cd "$PR_DIR"', "cd ${PR_DIR}", 'cd "$GITHUB_WORKSPACE/pr"', "pushd ${{ github.workspace }}/pr"]) {
      expect(entryCwdViolations(prefetchRunning(cd, ENTRY)).join("\n")).toContain("changes directory");
      expect(entryCwdViolations(prefetchRunning(`${cd} && ${ENTRY}`)).join("\n")).toContain("changes directory");
    }
  });

  test("a cd, pushd or env -C to any path in a step that calls bun breaks that invariant", () => {
    const fixtures = [
      prefetchRunning("cd -- pr", ENTRY),
      prefetchRunning('cd "$GITHUB_WORKSPACE"/pr', ENTRY),
      prefetchRunning('cd "$BASE_DIR/../pr"', ENTRY),
      prefetchRunning("dir=pr", 'cd "$dir"', ENTRY),
      prefetchRunning("pushd /home/runner/work/app/app/pr > /dev/null", ENTRY),
      prefetchRunning(`env -C pr ${ENTRY}`),
      prefetchRunning(`env --chdir=pr ${ENTRY}`),
      edited(PREFETCH_RUN, `        run: >-\n          cd pr &&\n          ${ENTRY}`),
      edited(PREFETCH_RUN, `        run: 'cd pr && ${ENTRY}'`),
    ];
    for (const fixture of fixtures) expect(entryCwdViolations(fixture).join("\n")).toContain("changes directory");
  });

  test("a bun or bunx call outside the canonical entry form breaks that invariant", () => {
    const calls = [
      "bunx tsc --noEmit",
      "bun install",
      'bun "$GITHUB_WORKSPACE/pr/scripts/prefetch.ts"',
      'bun run "$BASE_DIR/.crisol/agent-workflows/review/review-inputs.ts"',
      'echo start; bun "$BASE_DIR/base/other.ts"',
    ];
    for (const call of calls) expect(entryCwdViolations(prefetchRunning(call)).join("\n")).toContain("canonical");
    const inScript = edited("npm install -g @anthropic-ai/claude-code", "bunx @anthropic-ai/claude-code --version");
    expect(entryCwdViolations(inScript).join("\n")).toContain("canonical");
  });

  test("a bun reached through a path, quotes, a step output or a lookup breaks that invariant", () => {
    const args = '"$BASE_DIR/.crisol/agent-workflows/review/review-inputs.ts"';
    const calls = [
      `~/.bun/bin/bun ${args}`,
      `"$HOME/.bun/bin/bun" ${args}`,
      `"bun" ${args}`,
      `'bun' ${args}`,
      `"\${{ steps.bun.outputs.bun-path }}" ${args}`,
      `$(command -v bun) ${args}`,
      'bun "$BASE_DIR/.crisol/agent-workflows/review/../../../../pr/evil.ts"',
      `${ENTRY}; bun "$GITHUB_WORKSPACE/pr/evil.ts"`,
    ];
    for (const call of calls) expect(entryCwdViolations(prefetchRunning(call)).join("\n")).toContain("canonical");
  });

  test("a BUN_ variable in any env breaks that invariant", () => {
    const fixtures = [
      edited("          PR_DIR: ${{ github.workspace }}/pr\n" + PREFETCH_RUN, "          PR_DIR: ${{ github.workspace }}/pr\n          BUN_OPTIONS: --preload ./pr/evil.ts\n" + PREFETCH_RUN),
      edited("        working-directory: pr\n", "        working-directory: pr\n        env: { BUN_INSTALL: ./pr }\n"),
      edited("      BASE_DIR: ${{ github.workspace }}/base\n", "      BASE_DIR: ${{ github.workspace }}/base\n      BUN_OPTIONS: --preload ./pr/evil.ts\n"),
      edited("jobs:\n", "env:\n  BUN_OPTIONS: --preload ./pr/evil.ts\njobs:\n"),
      edited("jobs:\n", "env: { BUN_CONFIG_REGISTRY: https://example.test }\njobs:\n"),
      prefetchRunning(`BUN_OPTIONS="--preload ./pr/evil.ts" ${ENTRY}`),
      edited('>> "$GITHUB_ENV"', '>> "$GITHUB_ENV"\n          echo "BUN_OPTIONS=--preload ./pr/evil.ts" >> "$GITHUB_ENV"'),
    ];
    for (const fixture of fixtures) expect(entryCwdViolations(fixture).join("\n")).toContain("BUN_");
  });

  test("BASE_DIR set anywhere but the job's env breaks that invariant", () => {
    const fixtures = [
      edited("jobs:\n", "env:\n  BASE_DIR: ${{ github.workspace }}/pr\njobs:\n"),
      edited("          PR_DIR: ${{ github.workspace }}/pr\n" + PREFETCH_RUN, "          PR_DIR: ${{ github.workspace }}/pr\n          BASE_DIR: ${{ github.workspace }}/pr\n" + PREFETCH_RUN),
      edited("run: echo \"HEAD_SHA=$(git rev-parse HEAD)\" >> \"$GITHUB_ENV\"", 'run: echo "BASE_DIR=$GITHUB_WORKSPACE/pr" >> "$GITHUB_ENV"'),
      prefetchRunning('BASE_DIR="$GITHUB_WORKSPACE/pr"', ENTRY),
      prefetchRunning('export BASE_DIR="$GITHUB_WORKSPACE/pr"', ENTRY),
    ];
    for (const fixture of fixtures) expect(entryCwdViolations(fixture).join("\n")).toContain("BASE_DIR");
  });

  test("a fixture whose edit no longer applies fails instead of testing today's workflow", () => {
    expect(() => edited("      - name: A step review.yml does not have\n", "")).toThrow("carries 0 copies");
    expect(() => edited("        run: |\n", "")).toThrow(/carries \d+ copies/);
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
