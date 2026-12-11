#!/usr/bin/env bun
import { code, missingCheckReason, writeOutcome } from "./outcome";

interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  id: number;
  details_url: string | null;
  suite: number;
}

interface CheckSuite {
  id: number;
  status: string;
  latest_check_runs_count: number | null;
}

interface PollEnv {
  repo: string;
  headSha: string;
  checkName: string;
  githubRunId: string;
  outDir: string;
  waitSeconds: number;
  graceSeconds: number;
  pollSeconds: number;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

function readEnv(): PollEnv {
  return {
    repo: required("GH_REPO"),
    headSha: required("HEAD_SHA"),
    checkName: required("CHECK_NAME"),
    githubRunId: required("GITHUB_RUN_ID"),
    outDir: required("RUNNER_TEMP"),
    waitSeconds: Number(required("WAIT_SECONDS")),
    graceSeconds: Number(required("GRACE_SECONDS")),
    pollSeconds: Number(required("POLL_SECONDS")),
  };
}

const now = () => Math.floor(Date.now() / 1000);

const ATTEMPTS = 3;

class GhFailed extends Error {}

// gh exits 1 for every API error, so its stderr is all that tells a passing outage from a real one.
function transient(stderr: string): boolean {
  return /HTTP (5\d\d|429)\b|rate limit|error connecting to|dial tcp|connection (reset|refused)|i\/o timeout|TLS handshake timeout|unexpected EOF/i.test(stderr);
}

async function ghPaginate<T>(url: string, jq: string, deadline: number, backoffSeconds: number): Promise<T[]> {
  for (let attempt = 1; ; attempt++) {
    const proc = Bun.spawnSync(["gh", "api", "--paginate", url, "--jq", jq], { stdout: "pipe", stderr: "pipe" });
    const stderr = proc.stderr.toString();
    process.stderr.write(stderr);
    if (proc.exitCode === 0) {
      return proc.stdout
        .toString()
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as T);
    }
    const wait = backoffSeconds * 2 ** (attempt - 1);
    if (!transient(stderr) || attempt === ATTEMPTS || now() + wait > deadline) {
      throw new GhFailed(`\`gh api ${url}\` failed${attempt > 1 ? ` ${attempt} times in a row` : ""}`);
    }
    await Bun.sleep(wait * 1000);
  }
}

const FAIL = 1;

export async function pollCheck(env: PollEnv): Promise<number> {
  try {
    return await waitForCheck(env);
  } catch (error) {
    if (!(error instanceof GhFailed)) throw error;
    writeOutcome(env.outDir, { reason: error.message });
    console.log(`::error::${error.message}`);
    return FAIL;
  }
}

async function waitForCheck(env: PollEnv): Promise<number> {
  const { repo, headSha, checkName } = env;
  const reason = (text: string) => writeOutcome(env.outDir, { reason: text });
  const start = now();
  const deadline = start + env.waitSeconds;
  const graceEnd = start + env.graceSeconds;
  const ownRun = `/actions/runs/${env.githubRunId}/`;
  let names: string[] = [];
  const gh = <T>(url: string, jq: string) => ghPaginate<T>(url, jq, deadline, env.pollSeconds);

  const missing = (): number => {
    reason(missingCheckReason(checkName, headSha, names));
    const listed = names.map((name) => name.replace(/[\x00-\x1f]/g, " ")).join(", ") || "none";
    console.log(`::error::no check run named '${checkName}' at ${headSha}; the check runs there are: ${listed}`);
    return FAIL;
  };

  for (;;) {
    const all = await gh<CheckRun>(
      `repos/${repo}/commits/${headSha}/check-runs?per_page=100`,
      ".check_runs[] | {name, status, conclusion, id, details_url, suite: .check_suite.id}",
    );
    // This job's own check run is left out: a same-named job would wait on itself.
    const isOwn = (c: CheckRun) => (c.details_url ?? "").includes(ownRun);
    const runs = all.filter((c) => !isOwn(c));
    const named = runs.filter((c) => c.name === checkName).sort((a, b) => a.id - b.id);
    const check = named.at(-1);
    // The label this job adds starts a sibling run that skips.
    const others = runs.filter((c) => c.conclusion !== "skipped");
    const conclusion = check === undefined ? "none" : check.status !== "completed" ? "pending" : String(check.conclusion);
    const active = others.filter((c) => c.status !== "completed").length;
    const completed = others.filter((c) => c.status === "completed").length;
    const ownSuite = all.find(isOwn)?.suite ?? 0;
    names = [...new Set(runs.map((c) => c.name))].sort();

    switch (conclusion) {
      case "success":
      case "skipped":
      case "neutral":
        console.log(`'${checkName}' is ${conclusion} at ${headSha}`);
        return 0;
      case "pending":
        break;
      case "none": {
        // A `needs:` job has no check run until its dependency completes, so absence is not final
        // while a suite is alive. Suites with no check runs are ignored: an app that never reports
        // stays queued forever.
        const alive = (await gh<CheckSuite>(
          `repos/${repo}/commits/${headSha}/check-suites?per_page=100`,
          ".check_suites[] | {id, status, latest_check_runs_count}",
        )).filter((s) => s.id !== ownSuite && s.status !== "completed" && (s.latest_check_runs_count ?? 0) > 0).length;
        if (active === 0 && alive === 0 && (completed > 0 || now() >= graceEnd)) return missing();
        break;
      }
      default:
        reason(`${code(checkName)} is red at ${code(headSha)}; fix it and re-add \`agent:review\``);
        console.log(`::error::'${checkName}' is ${conclusion} at ${headSha}`);
        return FAIL;
    }

    if (now() >= deadline) {
      if (conclusion === "none") return missing();
      reason(`${code(checkName)} did not finish within ${Math.floor(env.waitSeconds / 60)} minutes at ${code(headSha)}; re-add \`agent:review\` once it has`);
      console.log(`::error::'${checkName}' still ${conclusion} at ${headSha}`);
      return FAIL;
    }
    console.log(`'${checkName}' is ${conclusion}; waiting`);
    await Bun.sleep(env.pollSeconds * 1000);
  }
}

if (import.meta.main) {
  try {
    process.exit(await pollCheck(readEnv()));
  } catch (error) {
    console.error(`check-poll: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(FAIL);
  }
}
