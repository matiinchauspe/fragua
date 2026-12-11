#!/usr/bin/env bun
import { blockedComment, descendsFrom, readOutcome, writeOutcome } from "./outcome";

interface PublishEnv {
  repo: string;
  prNumber: string;
  branch: string;
  runUrl: string;
  outDir: string;
  token: string;
  prDir: string;
  headSha?: string;
  remoteUrl?: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

function optional(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

function readEnv(): PublishEnv {
  return {
    repo: required("GH_REPO"),
    prNumber: required("PR_NUMBER"),
    branch: required("BRANCH"),
    runUrl: required("RUN_URL"),
    outDir: required("RUNNER_TEMP"),
    token: required("GH_TOKEN"),
    prDir: required("PR_DIR"),
    // Unset when the Review stopped before the head was recorded, and then there is no tip to push.
    headSha: optional("HEAD_SHA"),
    remoteUrl: optional("REMOTE_URL"),
  };
}

function gh(args: string[], input?: string): boolean {
  const proc = Bun.spawnSync(["gh", ...args], { stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "ignore", stderr: "inherit" });
  return proc.exitCode === 0;
}

const labels = (env: PublishEnv) => `repos/${env.repo}/issues/${env.prNumber}/labels`;
const addLabel = (env: PublishEnv, label: string) => gh(["api", "-X", "POST", labels(env), "-f", `labels[]=${label}`, "--silent"]);

/** Resolves to the reason the push failed, or `undefined` when it pushed or had nothing to push. */
function pushKept(env: PublishEnv, tip: string | undefined): string | undefined {
  const { headSha } = env;
  if (tip === undefined) {
    console.log("The review kept no fix; nothing to push.");
    return undefined;
  }
  if (headSha === undefined) throw new Error("HEAD_SHA is not set");
  if (tip === headSha) {
    console.log("The review made no fix; nothing to push.");
    return undefined;
  }
  if (!descendsFrom(env.prDir, headSha, tip)) {
    return `the kept tip \`${tip}\` does not descend from the head \`${headSha}\` the review started from; nothing was pushed`;
  }

  const auth = Buffer.from(`x-access-token:${env.token}`).toString("base64");
  console.log(`::add-mask::${auth}`);
  const remote = env.remoteUrl ?? `https://github.com/${env.repo}.git`;
  const proc = Bun.spawnSync(
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      `http.https://github.com/.extraheader=AUTHORIZATION: basic ${auth}`,
      "push",
      `--force-with-lease=refs/heads/${env.branch}:${headSha}`,
      remote,
      `${tip}:refs/heads/${env.branch}`,
    ],
    { cwd: env.prDir, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode === 0) return undefined;
  const errors = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim();
  console.error(errors);
  // Only a failed lease is the human's push; an auth or network failure must not say so.
  if (errors.includes("stale info")) return "Branch advanced during review run";
  return `the push failed: ${errors.split("\n").at(-1)}`;
}

/** Carries out the Outcome. It runs after the agent, because the token it holds is minted then. */
export function publish(env: PublishEnv): number {
  const outcome = readOutcome(env.outDir);
  let blocked = outcome.reason !== undefined || outcome.request === undefined;
  const block = (reason?: string) => {
    blocked = true;
    if (reason !== undefined) writeOutcome(env.outDir, { reason });
  };

  try {
    // A Review that did not converge still leaves its green prefix, and it is pushed all the same.
    const pushFailure = pushKept(env, outcome.tip);
    if (pushFailure !== undefined) block(pushFailure);

    if (!blocked && outcome.request !== undefined) {
      if (!gh(["api", "-X", "POST", `repos/${env.repo}/pulls/${env.prNumber}/reviews`, "--input", "-", "--silent"], JSON.stringify(outcome.request))) {
        block("GitHub refused the review; the fixes, if any, are pushed");
      } else if (outcome.verdict === "ESCALATED" && !addLabel(env, "needs-a-human")) {
        block();
      }
    }
  } catch (error) {
    console.error(`publish: ${error instanceof Error ? error.message : String(error)}`);
    block();
  }

  if (blocked) {
    addLabel(env, "agent:blocked");
    gh(["api", "-X", "POST", `repos/${env.repo}/issues/${env.prNumber}/comments`, "-f", `body=${blockedComment(readOutcome(env.outDir).reason, env.runUrl)}`, "--silent"]);
  }
  // 404 when the label is already off; that is fine.
  gh(["api", "-X", "DELETE", `${labels(env)}/agent%3Ain-progress`, "--silent"]);
  return blocked ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exit(publish(readEnv()));
  } catch (error) {
    console.error(`publish: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
