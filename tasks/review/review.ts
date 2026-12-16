#!/usr/bin/env bun
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { commentableLines, partitionByDiff } from "./diff-lines";
import { createGateRunner, readGates } from "./gate-runner";
import { deriveVerdict, EXTRACTION_REQUEST, parseExtraction } from "./findings";
import { describeWalk, walkGreenPrefix } from "./green-prefix";
import type { Commit } from "./green-prefix";
import { bundleKept, clearOutcome, readOutcome, writeOutcome } from "./outcome";
import { buildReviewRequest, readYunqueSha, reviewBody } from "./review-request";
import { fillTemplate } from "./template";

const AGENT = "claude-code";
const MODEL = "opus";
const MAX_ITERATIONS = 2;
const RUN_TIMEOUT_MINUTES = 30;
const EXTRACT_TIMEOUT_MINUTES = 5;
const INSTALL = ["bun install --frozen-lockfile"];
const GATE_TIMEOUT_MINUTES = 10;
const WALK_BUDGET_MINUTES = 20;
const MIN_CRISOL = "0.4.0";

export const TEMPLATE_PATH = path.join(import.meta.dir, "prompt.md");

interface RunResult {
  run: string;
  branch: string;
  status: string;
  reason?: string;
  fetchBack: boolean;
  finalMessage?: string;
}

export interface ReviewOptions {
  inputsDir: string;
  outDir: string;
  env: Record<string, string | undefined>;
  cwd: string;
  // The stamp is read from the base checkout, not the PR head.
  lockPath?: string;
  // Embedded in the Task, not written into the checkout: the head may lack it, and a file there
  // would be pushed with the run's commits.
  skillPath: string;
  templatePath?: string;
  install?: string[];
}

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`\`git ${args.join(" ")}\` failed: ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString();
}

function required(env: ReviewOptions["env"], name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

/**
 * The one place that names the agent and the model. On CI the runner is a disposable VM and the
 * agent holds no GitHub token, so the Run goes without a container; locally it keeps Docker.
 * --no-project-settings keeps the PR's own .claude settings and .mcp.json from loading.
 */
async function crisolRun(options: ReviewOptions, args: string[], timeoutMinutes: number): Promise<RunResult> {
  const hostMode = options.env.CI === "true" ? ["--no-container"] : [];
  const argv = ["crisol", "run", ...args, "--json", "--adapter", AGENT, "--model", MODEL, "--timeout", String(timeoutMinutes), "--no-project-settings", ...hostMode];
  // Call only after requireSafeCrisol: cwd is the PR checkout.
  const proc = Bun.spawn(argv, { cwd: options.cwd, env: options.env, stdout: "pipe", stderr: "inherit" });
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  // Crisol's exit code is not the outcome: a failed Run can still print its Run result.
  const line = stdout.trim().split("\n").at(-1);
  if (line === undefined || line === "") {
    throw new Error(`\`crisol run\` printed no Run result (exit ${proc.exitCode}); see the log`);
  }
  try {
    return JSON.parse(line) as RunResult;
  } catch {
    throw new Error(`\`crisol run\` printed something that is not a Run result: ${line.slice(0, 200)}`);
  }
}

function parseVersion(text: string): number[] | undefined {
  return /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text)?.slice(1).map(Number);
}

/** Probed outside the PR checkout: an older crisol would load its bunfig.toml just to print a version. */
function requireSafeCrisol(env: ReviewOptions["env"]): void {
  let found = "";
  try {
    const proc = Bun.spawnSync(["crisol", "--version"], { cwd: tmpdir(), env, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode === 0) found = proc.stdout.toString().trim();
  } catch {}
  const version = parseVersion(found);
  const min = parseVersion(MIN_CRISOL)!;
  const at = version?.findIndex((n, i) => n !== min[i]) ?? -1;
  if (version === undefined || (at !== -1 && version[at]! < min[at]!)) {
    const reported = found === "" ? "nothing" : `\`${found.slice(0, 80)}\``;
    throw new Error(`\`crisol --version\` reported ${reported}, and the Review needs Crisol ${MIN_CRISOL} or later, which loads no bunfig.toml or .env from the PR checkout and accepts --no-project-settings`);
  }
}

function contextFiles(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .map((name) => path.join(dir, name))
    .filter((file) => statSync(file).isFile())
    // Crisol refuses a blank --context file, and a fresh PR leaves several inputs blank.
    .filter((file) => readFileSync(file, "utf8").trim() !== "");
}

function outcomeReason(result: RunResult): string {
  if (result.status === "parked") return `the agent parked the Run: ${result.finalMessage?.trim() || "no final message"}`;
  return `the Crisol Run ended ${result.status}${result.reason ? `: ${result.reason}` : ""}`;
}

function commitsAbove(cwd: string, base: string, tip: string): Commit[] {
  return git(cwd, ["rev-list", "--reverse", "--topo-order", "--format=%H%x09%s", "--no-commit-header", `${base}..${tip}`])
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [sha, ...subject] = line.split("\t");
      return { sha: sha!, subject: subject.join("\t") };
    });
}

// Read at the PR head, as Crisol does: a commit of the agent's must not pick its own Gates.
function baseGates(cwd: string, headSha: string): string[] {
  const config = Bun.spawnSync(["git", "show", `${headSha}:.crisol/config.toml`], { cwd, stdout: "pipe", stderr: "pipe" });
  return config.exitCode === 0 ? readGates(config.stdout.toString()) : [];
}

/** A Run that did not converge may still hold good fixes: the Gates only judged its last state. */
async function keepGreenPrefix(options: ReviewOptions, run: RunResult, headSha: string, gates: string[]): Promise<Error> {
  const { cwd, env, outDir } = options;
  const reason = outcomeReason(run);
  if (!run.fetchBack) return new Error(`${reason}; its branch did not come back, so no fix is kept`);

  const runner = createGateRunner({
    cwd,
    headSha,
    install: options.install ?? INSTALL,
    gates,
    env: Object.fromEntries(["PATH", "HOME", "CI", "LANG", "TMPDIR"].flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]!]]))),
    gateTimeoutMs: GATE_TIMEOUT_MINUTES * 60_000,
    budgetMs: WALK_BUDGET_MINUTES * 60_000,
  });
  try {
    const walk = await walkGreenPrefix(commitsAbove(cwd, headSha, run.branch), runner.check);
    const last = walk.pushed.at(-1);
    if (last !== undefined) writeOutcome(outDir, { tip: last.sha });
    return new Error([reason, describeWalk(walk)].filter((part) => part !== "").join("\n\n"));
  } finally {
    runner.dispose();
  }
}

async function runReview(options: ReviewOptions): Promise<void> {
  const { env, cwd, outDir } = options;
  const pr = required(env, "PR_NUMBER");
  const branch = required(env, "BRANCH");
  const headSha = required(env, "HEAD_SHA");
  const baseRef = required(env, "BASE_REF");

  const gates = baseGates(cwd, headSha);
  if (gates.every((gate) => gate.trim() === "")) {
    throw new Error(`\`.crisol/config.toml\` at \`${headSha}\` declares no Gate, so the review would push fixes nothing verified; no fix is kept`);
  }

  // Crisol's Clone sees only the host's local refs, so the fixed point travels as a sha.
  const fixedPoint = git(cwd, ["merge-base", `origin/${baseRef}`, headSha]).trim();
  const taskText = [
    `- Pull request: #${pr}, branch \`${branch}\``,
    `- Head: \`${headSha}\``,
    `- Fixed point: \`${fixedPoint}\`, where this branch left \`origin/${baseRef}\``,
  ].join("\n");
  const skill = readFileSync(options.skillPath, "utf8").trimEnd();
  const task = `${fillTemplate(readFileSync(options.templatePath ?? TEMPLATE_PATH, "utf8"), taskText).trimEnd()}\n\n## The yun-review-work skill\n\n${skill}\n`;
  const taskFile = path.join(outDir, "task.md");
  writeFileSync(taskFile, task);

  const contexts = contextFiles(options.inputsDir).flatMap((file) => ["--context", file]);
  requireSafeCrisol(env);
  const run = await crisolRun(
    options,
    ["--file", taskFile, ...contexts, "--base", headSha, "--max-iterations", String(MAX_ITERATIONS)],
    RUN_TIMEOUT_MINUTES,
  );
  if (run.status === "not-converged") throw await keepGreenPrefix(options, run, headSha, gates);
  if (run.status !== "verified") throw new Error(outcomeReason(run));
  if (!run.fetchBack) throw new Error(`Fetch-back did not bring \`${run.branch}\` into the checkout`);

  // Pushed before the extraction pass: the Gates passed on the tip, whatever the review text turns out to be.
  const tip = git(cwd, ["rev-parse", `${run.branch}^{commit}`]).trim();
  writeOutcome(outDir, { tip });
  try {
    await extractAndWrite(options, run, tip);
  } catch (error) {
    const pushed = describeWalk({ pushed: commitsAbove(cwd, headSha, tip), dropped: [] });
    throw new Error([error instanceof Error ? error.message : String(error), pushed].filter((part) => part !== "").join("\n\n"));
  }
}

async function extractAndWrite(options: ReviewOptions, run: RunResult, tip: string): Promise<void> {
  const { cwd, outDir } = options;
  const baseRef = required(options.env, "BASE_REF");
  const requestFile = path.join(outDir, "extract.md");
  writeFileSync(requestFile, EXTRACTION_REQUEST);
  const extracted = await crisolRun(options, ["--continue", run.branch, "--file", requestFile, "--extract"], EXTRACT_TIMEOUT_MINUTES);
  const parsed = parseExtraction(extracted.finalMessage ?? "");
  if (!parsed.ok) throw new Error(parsed.reason);
  const { extraction } = parsed;

  const diff = git(cwd, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", `origin/${baseRef}...${tip}`]);
  const { inline, dropped } = partitionByDiff(extraction.findings, commentableLines(diff));
  const { verdict, mismatch } = deriveVerdict(extraction);
  const lockPath = options.lockPath ?? path.join(git(cwd, ["rev-parse", "--show-toplevel"]).trim(), ".fragua/lock");
  const yunqueSha = readYunqueSha(readFileSync(lockPath, "utf8"));
  const body = reviewBody({ verdict, summary: extraction.summary, mismatch, dropped, stamp: { agent: AGENT, model: MODEL, yunqueSha } });

  writeOutcome(outDir, { verdict, request: buildReviewRequest({ commitId: tip, body, inline }) });
}

/** Nothing here calls GitHub: the agent runs in this process, and publish.ts holds the token it must never see. */
export async function review(options: ReviewOptions): Promise<number> {
  mkdirSync(options.outDir, { recursive: true });
  // A stale Outcome from an earlier call would read as this Review's.
  clearOutcome(options.outDir);
  const fail = (error: unknown) => {
    const reason = [readOutcome(options.outDir).reason, error instanceof Error ? error.message : String(error)].filter((part) => part !== undefined).join("\n\n");
    writeOutcome(options.outDir, { reason });
    console.error(`review: ${reason}`);
    return 1;
  };
  let code = 0;
  try {
    await runReview(options);
  } catch (error) {
    code = fail(error);
  }
  // A blocked Review may still keep a green prefix; bundle it regardless.
  const { tip } = readOutcome(options.outDir);
  const headSha = options.env.HEAD_SHA;
  if (tip !== undefined && headSha !== undefined && tip !== headSha) {
    try {
      bundleKept(options.cwd, headSha, tip, options.outDir);
    } catch (error) {
      code = fail(new Error(`the kept fixes could not be bundled for publish: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
  return code;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { inputs: { type: "string" }, out: { type: "string" }, lock: { type: "string" }, skill: { type: "string" }, cwd: { type: "string" } } });
  if (values.inputs === undefined || values.out === undefined || values.skill === undefined || values.cwd === undefined) {
    console.error("Usage: bun review.ts --inputs <dir> --out <dir> --skill <path> --cwd <pr checkout> [--lock <path>]");
    process.exit(2);
  }
  process.exit(await review({ inputsDir: values.inputs, outDir: values.out, env: process.env, cwd: path.resolve(values.cwd), lockPath: values.lock, skillPath: values.skill }));
}
