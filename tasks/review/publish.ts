#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { blockedComment, bundlePath, code, descendsFrom, readOutcome } from "./outcome";
import { parseReviewRequest } from "./review-request";

interface PublishEnv {
  repo: string;
  prNumber: string;
  branch: string;
  runUrl: string;
  outcomeDir: string;
  token: string;
  prDir: string;
  headSha?: string;
  remoteUrl?: string;
  runAttempt?: string;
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
    outcomeDir: required("OUTCOME_DIR"),
    token: required("GH_TOKEN"),
    prDir: required("PR_DIR"),
    // From `start`, never from the Outcome: the job that wrote the Outcome ran the PR's code.
    headSha: optional("HEAD_SHA"),
    remoteUrl: optional("REMOTE_URL"),
    runAttempt: optional("GITHUB_RUN_ATTEMPT"),
  };
}

function gh(args: string[], input?: string): boolean {
  const proc = Bun.spawnSync(["gh", ...args], { stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "ignore", stderr: "inherit" });
  return proc.exitCode === 0;
}

const labels = (env: PublishEnv) => `repos/${env.repo}/issues/${env.prNumber}/labels`;
const addLabel = (env: PublishEnv, label: string) => gh(["api", "-X", "POST", labels(env), "-f", `labels[]=${label}`, "--silent"]);

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

// No hook in the head checkout may run while the token is in this process.
const gitOk = (cwd: string, ...args: string[]) =>
  Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd, stdout: "ignore", stderr: "inherit" }).exitCode === 0;

/** Resolves to the reason the push failed or was refused, or `undefined` when it pushed or had nothing to push. */
function pushKept(env: PublishEnv, headSha: string, tip: unknown): string | undefined {
  if (tip === undefined) {
    console.log("The review kept no fix; nothing to push.");
    return undefined;
  }
  if (typeof tip !== "string" || !SHA.test(tip)) return "the Outcome names a kept tip that is not a commit sha; nothing was pushed";
  if (tip === headSha) {
    console.log("The review made no fix; nothing to push.");
    return undefined;
  }
  const bundle = bundlePath(env.outcomeDir);
  if (!existsSync(bundle)) return `the Outcome keeps \`${tip}\` but carries no bundle of it; nothing was pushed`;
  if (!gitOk(env.prDir, "bundle", "verify", bundle) || !gitOk(env.prDir, "bundle", "unbundle", bundle)) {
    return `the Outcome's bundle fails \`git bundle verify\` against the head \`${headSha}\`; nothing was pushed`;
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

/** Reads the Outcome as untrusted: the job that wrote it ran the PR's code. */
export function publish(env: PublishEnv): number {
  const outcome = readOutcome(env.outcomeDir);
  let reason = typeof outcome.reason === "string" ? outcome.reason : undefined;
  let blocked = reason !== undefined || outcome.request === undefined;
  const block = (why?: string) => {
    blocked = true;
    if (why !== undefined) reason = why;
  };

  try {
    if (env.runAttempt !== undefined && env.runAttempt !== "1") {
      // The first attempt may have pushed, so the lease would fail and blame a human, or posted the review already.
      block(`this is attempt ${env.runAttempt} of the run, and a re-run reuses the first attempt's head and Outcome; nothing was pushed and no review was posted`);
    } else if (env.headSha === undefined) {
      block(`the head of ${code(env.branch)} could not be read when the Review started, so nothing was reviewed`);
    } else {
      // A Review that did not converge still leaves its green prefix, and it is pushed all the same.
      const pushFailure = pushKept(env, env.headSha, outcome.tip);
      if (pushFailure !== undefined) block(pushFailure);
    }

    if (!blocked && outcome.request !== undefined) {
      const parsed = parseReviewRequest(outcome.request);
      if ("reason" in parsed) {
        block(parsed.reason);
      } else if (!gh(["api", "-X", "POST", `repos/${env.repo}/pulls/${env.prNumber}/reviews`, "--input", "-", "--silent"], JSON.stringify(parsed.request))) {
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
    gh(["api", "-X", "POST", `repos/${env.repo}/issues/${env.prNumber}/comments`, "-f", `body=${blockedComment(reason, env.runUrl)}`, "--silent"]);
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
