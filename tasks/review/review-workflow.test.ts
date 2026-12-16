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

function job(id: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === `  ${id}:`);
  if (start < 0) throw new Error(`no job named "${id}" in workflows/review.yml`);
  const end = lines.findIndex((l, i) => i > start && /^  [\w-]+:$/.test(l));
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

type RunState = { jobFailed: boolean; outcomes: Record<string, string>; outputs?: Record<string, string> };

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
    .replace(/steps\.([\w-]+)\.outputs\.([\w-]+)/g, (_, id: string, key: string) => JSON.stringify(state.outputs?.[`${id}.${key}`] ?? ""))
    .replace(/(?<![!=])==(?!=)/g, "===")
    .replace(/!=(?!=)/g, "!==");
  return new Function(`return (${js});`)() as boolean;
}

const CURRENT = { "entry.current": "true" };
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

const PUBLISH_ENTRY = ".crisol/agent-workflows/review/publish.ts";
const CURRENT_PUBLISH = readFileSync(path.join(import.meta.dir, "publish.ts"), "utf8");
const OLD_PUBLISH = [
  "function readEnv(): PublishEnv {",
  "  return {",
  '    repo: required("GH_REPO"),',
  '    outDir: required("RUNNER_TEMP"),',
  '    headSha: optional("HEAD_SHA"),',
  "  };",
  "}",
  "",
].join("\n");

function baseWith(root: string, files: string[], publishSource = CURRENT_PUBLISH): string {
  const base = path.join(root, "base");
  for (const file of files) {
    mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    writeFileSync(path.join(base, file), file === PUBLISH_ENTRY ? publishSource : "");
  }
  return base;
}

function installedBaseCheck(files: string[], publishSource?: string): { exitCode: number; reason: string | undefined } {
  const root = mkdtempSync(path.join(tmpdir(), "installed-base-"));
  const base = baseWith(root, files, publishSource);
  const temp = path.join(root, "temp");
  mkdirSync(temp, { recursive: true });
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

const OLD_BASE_REASON =
  "the base branch `main` carries an older fragua install whose `.crisol/agent-workflows/review/publish.ts` predates the three-job Review; merge the fragua upgrade into it first, then re-add `agent:review`";
const MISSING_PUBLISH_REASON =
  "the base branch `main` carries an older fragua install without `.crisol/agent-workflows/review/publish.ts`; merge the fragua upgrade into it first, then re-add `agent:review`";

function runPublishJobOn(publishSource: string | undefined, outcomeReason?: string): { current: string; steps: string[]; comment: string | undefined } {
  const root = mkdtempSync(path.join(tmpdir(), "publish-side-"));
  const base = baseWith(root, publishSource === undefined ? [] : [PUBLISH_ENTRY], publishSource);
  const temp = path.join(root, "temp");
  const outcomeDir = path.join(temp, "outcome");
  mkdirSync(outcomeDir, { recursive: true });
  if (outcomeReason !== undefined) writeFileSync(path.join(outcomeDir, "outcome.json"), JSON.stringify({ reason: outcomeReason }));
  mkdirSync(path.join(root, "bin"));
  writeFileSync(path.join(root, "bin", "gh"), "#!/usr/bin/env bash\nexit 0\n");
  Bun.spawnSync(["chmod", "+x", path.join(root, "bin", "gh")]);
  const output = path.join(root, "output");
  writeFileSync(output, "");
  const env = {
    PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
    BASE_DIR: base,
    BASE_REF: "main",
    RUNNER_TEMP: temp,
    OUTCOME_DIR: outcomeDir,
    GITHUB_OUTPUT: output,
    GH_REPO: "o/r",
    PR_NUMBER: "7",
    RUN_URL: "URL",
  };
  try {
    const entry = Bun.spawnSync(["bash", "-e", "-c", stepOf("publish", "Read the base's publish entry").run!], { env, stdout: "pipe", stderr: "pipe" });
    if (entry.exitCode !== 0) throw new Error(`the entry check exited ${entry.exitCode}: ${entry.stderr.toString()}`);
    const current = readFileSync(output, "utf8").match(/^current=(.*)$/m)?.[1] ?? "";
    const steps = publishing({ jobFailed: false, outcomes: { "publish-token": "success", bun: "success" }, outputs: { "entry.current": current } });
    let comment: string | undefined;
    if (steps.includes("Block when the base cannot publish")) {
      Bun.spawnSync(["bash", "-e", "-c", script("Block when the base cannot publish")], { env });
      comment = readFileSync(path.join(temp, "blocked-comment.md"), "utf8");
    }
    return { current, steps, comment };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
    const runsOn = "    timeout-minutes: 80\n";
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
      edited("      - name: Checkout the pull request\n", "      - name: Checkout the pull request\n        env: { BUN_INSTALL: ./pr }\n"),
      edited("      CHECK_NAME: @@CHECK_NAME@@\n", "      CHECK_NAME: @@CHECK_NAME@@\n      BUN_OPTIONS: --preload ./pr/evil.ts\n"),
      edited("jobs:\n", "env:\n  BUN_OPTIONS: --preload ./pr/evil.ts\njobs:\n"),
      edited("jobs:\n", "env: { BUN_CONFIG_REGISTRY: https://example.test }\njobs:\n"),
      prefetchRunning(`BUN_OPTIONS="--preload ./pr/evil.ts" ${ENTRY}`),
      edited('>> "$GITHUB_PATH"', '>> "$GITHUB_PATH"\n          echo "BUN_OPTIONS=--preload ./pr/evil.ts" >> "$GITHUB_ENV"'),
    ];
    for (const fixture of fixtures) expect(entryCwdViolations(fixture).join("\n")).toContain("BUN_");
  });

  test("BASE_DIR set anywhere but the job's env breaks that invariant", () => {
    const fixtures = [
      edited("jobs:\n", "env:\n  BASE_DIR: ${{ github.workspace }}/pr\njobs:\n"),
      edited("          PR_DIR: ${{ github.workspace }}/pr\n" + PREFETCH_RUN, "          PR_DIR: ${{ github.workspace }}/pr\n          BASE_DIR: ${{ github.workspace }}/pr\n" + PREFETCH_RUN),
      edited('echo "sha=$sha" >> "$GITHUB_OUTPUT"', 'echo "BASE_DIR=$GITHUB_WORKSPACE/pr" >> "$GITHUB_ENV"'),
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

  test("a base whose publish.ts predates the three-job layout is told it carries an older fragua install", () => {
    const entries = invokedEntries().map((entry) => `${REVIEW_DIR}/${entry}`);
    expect(installedBaseCheck([...INSTALL, ...entries], OLD_PUBLISH)).toEqual({ exitCode: 1, reason: OLD_BASE_REASON });
  });

  test("the publish job reads a current publish.ts in the base as able to publish, and publishes", () => {
    expect(runPublishJobOn(CURRENT_PUBLISH)).toEqual({ current: "true", steps: ["Publish the Outcome"], comment: undefined });
  });

  test("the publish job blocks on a base whose publish.ts predates the three-job layout, naming the older install", () => {
    for (const outcomeReason of [undefined, OLD_BASE_REASON]) {
      expect(runPublishJobOn(OLD_PUBLISH, outcomeReason)).toEqual({
        current: "false",
        steps: ["Block when the base cannot publish"],
        comment: blockedComment(OLD_BASE_REASON, "URL"),
      });
    }
  });

  test("the publish job blocks on a base with no publish.ts, keeping the reason review gave", () => {
    const reason = "the base branch `main` has no `.fragua/lock`; merge the fragua install into it first, then re-add `agent:review`";
    expect(runPublishJobOn(undefined, reason)).toEqual({ current: "false", steps: ["Block when the base cannot publish"], comment: blockedComment(reason, "URL") });
    expect(runPublishJobOn(undefined).comment).toBe(blockedComment(MISSING_PUBLISH_REASON, "URL"));
  });

  test("one step publishes the Outcome, in the publish job, after its token", () => {
    const names = stepNames(job("publish"));
    expect(names.filter((name) => name === "Publish the Outcome")).toHaveLength(1);
    expect(names.indexOf("Mint the publish token")).toBe(0);
    expect(names.indexOf("Publish the Outcome")).toBeGreaterThan(names.indexOf("Take the Outcome"));
    expect(stepNames(job("review"))).not.toContain("Publish the Outcome");
    expect(step("Publish the Outcome")).toContain("GH_TOKEN: ${{ steps.publish-token.outputs.token }}");
  });

  test("the fallback blocks, comments and clears in-progress, in the words blockedComment() uses", () => {
    const names = stepNames();
    const fallback = step("Block when the base cannot publish");
    expect(names.indexOf("Block when the base cannot publish")).toBe(names.indexOf("Publish the Outcome") + 1);
    expect(fallback).toContain("GH_TOKEN: ${{ steps.publish-token.outputs.token }}");
    expect(fallback).toContain("labels[]=agent:blocked");
    expect(fallback).toContain("labels/agent%3Ain-progress");
    expect(fallback).toContain('"$OUTCOME_DIR/outcome.json"');
    const comment = blockedComment("REASON", "URL").replace("REASON", "%s").replace("URL", "%s").replaceAll("\n", "\\n");
    expect(fallback).toContain(`printf '${comment}'`);
    expect(fallback).toContain(`reason="${NO_REASON}"`);
  });

  test("a Review that stopped before Bun was set up blocks through the fallback instead of publishing", () => {
    for (const bun of ["skipped", "failure"]) {
      expect(publishing({ jobFailed: true, outcomes: { "publish-token": "success", bun }, outputs: CURRENT })).toEqual(["Block when the base cannot publish"]);
    }
  });

  test("with Bun set up and publish.ts in the base, only the publish step runs", () => {
    for (const jobFailed of [false, true]) {
      expect(publishing({ jobFailed, outcomes: { "publish-token": "success", bun: "success" }, outputs: CURRENT })).toEqual(["Publish the Outcome"]);
    }
  });

  test("with publish.ts missing from the base, only the fallback runs", () => {
    for (const bun of ["success", "skipped"]) {
      expect(publishing({ jobFailed: true, outcomes: { "publish-token": "success", bun }, outputs: { "entry.current": "false" } })).toEqual(["Block when the base cannot publish"]);
    }
  });

  test("without the publish token, neither publishing step runs", () => {
    expect(publishing({ jobFailed: true, outcomes: { "publish-token": "failure", bun: "skipped" }, outputs: CURRENT })).toEqual([]);
  });

  test("the agent step never holds the publish token", () => {
    expect(step("Review the pull request")).not.toContain("publish-token");
  });

  test("no step reads or writes the files the Outcome replaced", () => {
    for (const file of ["failure_reason.txt", "verdict.txt", "green-prefix.txt", "review-request.json", "push-fixes"]) expect(text).not.toContain(file);
  });
});

type JobStep = { name?: string; id?: string; if?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> };
type Job = { needs?: string | string[]; if?: string; "runs-on"?: string; env?: Record<string, unknown>; outputs?: Record<string, string>; steps: JobStep[] };
const jobsOf = (source = text) => (parseWorkflow(source) as unknown as { jobs: Record<string, Job> }).jobs;
const jobs = jobsOf();
const stepOf = (id: string, name: string) => {
  const found = jobs[id]!.steps.find((s) => s.name === name);
  if (found === undefined) throw new Error(`job "${id}" has no step named "${name}"`);
  return found;
};

const appSecretsIn = (id: string, source = text) => JSON.stringify(jobsOf(source)[id]).match(/FACTORY_APP_\w+/g) ?? [];

function jobRuns(id: string, results: Record<string, string>, context: Record<string, string> = {}): boolean {
  const expr = jobs[id]!.if!;
  const js = expr
    .replace(/\balways\(\)/g, "true")
    .replace(/needs\.([\w-]+)\.result/g, (_, need: string) => {
      if (!(need in results)) throw new Error(`job "${id}" reads needs.${need}.result, which the test does not set`);
      return JSON.stringify(results[need]);
    })
    .replace(/\b(?:needs\.[\w-]+\.outputs\.[\w-]+|github\.[\w.]+)/g, (name: string) => {
      if (!(name in context)) throw new Error(`job "${id}" reads ${name}, which the test does not set`);
      return JSON.stringify(context[name]);
    })
    .replace(/(?<![!=])==(?!=)/g, "===")
    .replace(/!=(?!=)/g, "!==");
  return new Function(`return (${js});`)() as boolean;
}

function recordHead(gh: string, branch = "feat/x"): string {
  const root = mkdtempSync(path.join(tmpdir(), "record-head-"));
  mkdirSync(path.join(root, "bin"));
  writeFileSync(path.join(root, "bin", "gh"), `#!/usr/bin/env bash\necho "$*" >> "${root}/gh.log"\n${gh}\n`);
  Bun.spawnSync(["chmod", "+x", path.join(root, "bin", "gh")]);
  const output = path.join(root, "output");
  writeFileSync(output, "");
  const body = stepOf("start", "Record the head sha").run!;
  const proc = Bun.spawnSync(["bash", "-e", "-c", body], {
    env: { PATH: `${path.join(root, "bin")}:${process.env.PATH}`, GH_REPO: "o/r", BRANCH: branch, GITHUB_OUTPUT: output },
  });
  const result = { exitCode: proc.exitCode, output: readFileSync(output, "utf8"), calls: readFileSync(path.join(root, "gh.log"), "utf8") };
  rmSync(root, { recursive: true, force: true });
  if (result.exitCode !== 0) throw new Error(`Record the head sha exited ${result.exitCode}`);
  return `${result.calls}${result.output}`;
}

const SHA = "a".repeat(40);
const callsBun = (source: string) => new RegExp(BUN_CALL.source, "m").test(source);

describe("a Review runs as three jobs", () => {
  test("the review job references no FACTORY_APP_* secret; start and publish do", () => {
    expect(Object.keys(jobs)).toEqual(["start", "review", "publish"]);
    expect(appSecretsIn("review")).toEqual([]);
    expect(appSecretsIn("start")).toContain("FACTORY_APP_PRIVATE_KEY");
    expect(appSecretsIn("publish")).toContain("FACTORY_APP_PRIVATE_KEY");
    expect(JSON.stringify((parseWorkflow(text) as { env?: unknown }).env ?? {})).not.toContain("secrets.");
  });

  test("a FACTORY_APP_* secret anywhere in the review job breaks that invariant", () => {
    const fixtures = [
      edited("          CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n", "          CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}\n          KEY: ${{ secrets.FACTORY_APP_PRIVATE_KEY }}\n"),
      edited("      CHECK_NAME: @@CHECK_NAME@@\n", "      CHECK_NAME: @@CHECK_NAME@@\n      APP: ${{ secrets.FACTORY_APP_ID }}\n"),
    ];
    for (const fixture of fixtures) expect(appSecretsIn("review", fixture)).not.toEqual([]);
  });

  test("start checks out nothing and runs no PR code: no checkout, no bun, no PR path", () => {
    const start = job("start");
    expect(jobs.start!.steps.map((s) => s.uses ?? "run")).toEqual(["actions/create-github-app-token@v2", "run", "run"]);
    expect(start).not.toContain("actions/checkout");
    expect(callsBun(start)).toBe(false);
    expect(start).not.toContain("/pr");
  });

  test("start mints the start token and swaps the labels as before", () => {
    expect(stepOf("start", "Mint the start token").with).toMatchObject({ "permission-pull-requests": "write" });
    const swap = stepOf("start", "Start");
    expect(swap.env).toEqual({ GH_TOKEN: "${{ steps.start-token.outputs.token }}" });
    expect(swap.run).toContain("labels/agent%3Areview");
    expect(swap.run).toContain("labels/agent%3Ablocked");
    expect(swap.run).toContain("labels[]=agent:in-progress");
  });

  test("start outputs the branch's current head sha, read from the API", () => {
    expect(jobs.start!.outputs).toEqual({ "head-sha": "${{ steps.head.outputs.sha }}" });
    expect(stepOf("start", "Record the head sha").id).toBe("head");
    expect(recordHead(`echo ${SHA}`)).toBe(`api repos/o/r/git/ref/heads/feat/x --jq .object.sha\nsha=${SHA}\n`);
  });

  test("a head that cannot be read, or reads as something other than a sha, is output empty and start still succeeds", () => {
    expect(recordHead("exit 1")).toEndWith("\nsha=\n");
    expect(recordHead('echo "$(printf "x\\nINJECTED=1")"')).toEndWith("\nsha=\n");
  });

  test("start resolves the head of a branch whose name holds #, %, ? or a space", () => {
    const github = [
      'path="$2"',
      "case \"$path\" in *'#'* | *'?'* | *' '*) exit 1 ;; esac",
      '[[ "$path" =~ %([^0-9A-Fa-f]|.[^0-9A-Fa-f]|.?$) ]] && exit 1',
      '[ "$(printf \'%b\' "${path//%/\\\\x}")" = "repos/o/r/git/ref/heads/$BRANCH" ] || exit 1',
      `echo ${SHA}`,
    ].join("\n");
    expect(recordHead(github)).toEndWith(`\nsha=${SHA}\n`);
    for (const branch of ["fix/issue#12", "feat/50%-off", "what?/now", "my branch", "a/%41#b ?c"]) {
      expect(recordHead(github, branch)).toEndWith(`\nsha=${SHA}\n`);
    }
  });

  test("review does not run on a re-run of the Review, and publish still does", () => {
    const context = (attempt: string, sha = SHA) => ({ "needs.start.outputs.head-sha": sha, "github.run_attempt": attempt });
    expect(jobRuns("review", { start: "success" }, context("1"))).toBe(true);
    for (const attempt of ["2", "3", "10"]) {
      expect(jobRuns("review", { start: "success" }, context(attempt))).toBe(false);
      expect(jobRuns("publish", { start: "success", review: "skipped" })).toBe(true);
    }
    expect(jobRuns("review", { start: "success" }, context("1", ""))).toBe(false);
  });

  test("review needs start's head, checks out that sha and reviews it", () => {
    expect(jobs.review!.needs).toBe("start");
    expect(jobs.review!.env!.HEAD_SHA).toBe("${{ needs.start.outputs.head-sha }}");
    expect(stepOf("review", "Checkout the pull request").with).toMatchObject({ ref: "${{ needs.start.outputs.head-sha }}", path: "pr", "persist-credentials": false });
    expect(job("review")).not.toContain("github.event.pull_request.head.sha");
    expect(text).not.toContain("ref: ${{ github.event.pull_request.head.ref }}");
  });

  test("review uploads the Outcome as an artifact, outcome.json and the bundle, however it ended", () => {
    const upload = stepOf("review", "Hand on the Outcome");
    expect(upload.if).toBe("always()");
    expect(upload.uses).toBe("actions/upload-artifact@v4");
    expect(upload.with!.name).toBe("outcome");
    expect(String(upload.with!.path).trim().split("\n")).toEqual(["${{ runner.temp }}/outcome.json", "${{ runner.temp }}/fixes.bundle"]);
    expect(stepNames(job("review")).at(-1)).toBe("Hand on the Outcome");
    expect(step("Review the pull request")).toContain('--out "$RUNNER_TEMP"');
  });

  test("publish runs on a runner of its own whenever start succeeded, whatever review did", () => {
    expect(jobs.publish!.needs).toEqual(["start", "review"]);
    expect(jobs.publish!["runs-on"]).toBe("ubuntu-latest");
    for (const review of ["success", "failure", "skipped", "cancelled"]) expect(jobRuns("publish", { start: "success", review })).toBe(true);
    for (const start of ["failure", "skipped", "cancelled"]) expect(jobRuns("publish", { start, review: "skipped" })).toBe(false);
  });

  test("publish runs the task code from the base checkout and checks the head out as data only", () => {
    expect(stepOf("publish", "Checkout the base").with).toMatchObject({ ref: "${{ github.event.pull_request.base.ref }}", path: "base", "persist-credentials": false });
    const head = stepOf("publish", "Checkout the head");
    expect(head.with).toMatchObject({ ref: "${{ needs.start.outputs.head-sha }}", path: "pr", "persist-credentials": false });
    expect(jobs.publish!.env!.BASE_DIR).toBe("${{ github.workspace }}/base");
    const runs = jobs.publish!.steps.flatMap((s) => (s.run === undefined ? [] : [s.run]));
    expect(runs.filter(callsBun)).toEqual(['bun "$BASE_DIR/.crisol/agent-workflows/review/publish.ts"']);
  });

  test("publish takes the head sha from start and the Outcome from the artifact", () => {
    expect(jobs.publish!.env!.HEAD_SHA).toBe("${{ needs.start.outputs.head-sha }}");
    expect(jobs.publish!.env!.BRANCH).toBe("${{ github.event.pull_request.head.ref }}");
    const take = stepOf("publish", "Take the Outcome");
    expect(take.uses).toBe("actions/download-artifact@v4");
    expect(take.with).toEqual({ name: "outcome", path: "${{ runner.temp }}/outcome" });
    expect(stepOf("publish", "Publish the Outcome").env!.OUTCOME_DIR).toBe("${{ runner.temp }}/outcome");
    expect(stepOf("publish", "Block when the base cannot publish").env!.OUTCOME_DIR).toBe("${{ runner.temp }}/outcome");
  });

  test("a missing artifact does not stop the publish step", () => {
    expect((stepOf("publish", "Take the Outcome") as { "continue-on-error"?: boolean })["continue-on-error"]).toBe(true);
    expect(stepOf("publish", "Publish the Outcome").if).toStartWith("always() && ");
  });
});

// Allowed by name only, so an action nobody has checked fails closed.
const CACHE_FREE_ACTIONS = ["actions/create-github-app-token", "actions/checkout", "actions/download-artifact"];
const isSetupBun = (step: JobStep) => step.uses?.split("@")[0] === "oven-sh/setup-bun";
const noCache = (step: JobStep) => step.with?.["no-cache"] === true || step.with?.["no-cache"] === "true";

function cacheBackedSteps(source = text): string[] {
  const found: string[] = [];
  for (const id of ["start", "publish"]) {
    for (const step of jobsOf(source)[id]!.steps) {
      if (step.uses === undefined) continue;
      if (CACHE_FREE_ACTIONS.includes(step.uses.split("@")[0]!)) continue;
      if (isSetupBun(step) && noCache(step)) continue;
      found.push(`${id}: ${step.name ?? step.uses}`);
    }
  }
  return found;
}

function bunVersion(step: JobStep, source = text): string {
  const version = String(step.with?.["bun-version"]);
  const fromEnv = version.match(/^\$\{\{\s*env\.(\w+)\s*\}\}$/);
  if (fromEnv === null) return version;
  return String((parseWorkflow(source) as { env?: Record<string, unknown> }).env?.[fromEnv[1]!]);
}

const plantedIn = (id: "start" | "publish", lines: string[]) => {
  const anchor = id === "start" ? "      - name: Start\n" : "      - name: Take the Outcome\n";
  return edited(anchor, [...lines, ""].join("\n") + anchor);
};

describe("publish runs no tool the review job could have planted", () => {
  test("every setup-bun step sits in review or publish, skips the cache and pins a released version", () => {
    const setups = Object.entries(jobs).flatMap(([id, j]) => j.steps.filter(isSetupBun).map((step) => ({ id, step })));
    expect(setups.map(({ id }) => id)).toEqual(["review", "publish"]);
    for (const { step } of setups) {
      expect(noCache(step)).toBe(true);
      expect(bunVersion(step)).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  test("no step in start or publish restores from the Actions cache", () => {
    expect(cacheBackedSteps()).toEqual([]);
  });

  test("a cache-backed step planted in start or publish breaks that invariant", () => {
    const fixtures = [
      plantedIn("start", ["      - uses: actions/cache@v4", "        with: { path: ~/.bun, key: bun }"]),
      plantedIn("publish", ["      - name: Restore", "        uses: actions/cache/restore@v4", "        with: { path: ~/.bun, key: bun }"]),
      plantedIn("start", ["      - uses: actions/setup-go@v5", "        with: { go-version: '1.24' }"]),
      plantedIn("publish", ["      - uses: actions/setup-node@v4", "        with: { cache: npm }"]),
      plantedIn("publish", ["      - uses: ./pr/.github/actions/setup"]),
    ];
    for (const fixture of fixtures) expect(cacheBackedSteps(fixture)).not.toEqual([]);
  });

  test("a setup-bun in publish that leaves the cache on breaks that invariant", () => {
    const publishBun = /(id: bun\n[\s\S]*?)\n {10}no-cache: true/;
    for (const fixture of [text.replace(publishBun, "$1"), text.replace(publishBun, "$1\n          no-cache: false")]) {
      expect(fixture).not.toBe(text);
      expect(cacheBackedSteps(fixture)).toEqual(["publish: Set up Bun"]);
    }
  });
});
