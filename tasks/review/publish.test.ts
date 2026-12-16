import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundleKept, bundlePath, writeOutcome } from "./outcome";
import type { Outcome } from "./outcome";

const ENTRY = path.join(import.meta.dir, "publish.ts");
const RUN_URL = "https://github.com/o/r/actions/runs/9";

// Logs every call as one JSON line, with the stdin of `--input -`; REFUSE_REVIEW and FAIL_LABEL make one call fail.
const FAKE_GH = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = args.includes("-") ? await Bun.stdin.text() : "";
appendFileSync(process.env.GH_LOG, JSON.stringify({ args, stdin }) + "\\n");
const line = args.join(" ");
if (process.env.REFUSE_REVIEW && line.includes("/reviews")) process.exit(1);
if (process.env.FAIL_LABEL && line.includes("needs-a-human")) process.exit(1);
`;

let root: string;
let origin: string;
let reviewer: string;
let clone: string;
let out: string;
let ghLog: string;
let head: string;
let tip: string;

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

function publish(over: Record<string, string> = {}) {
  return Bun.spawnSync(["bun", ENTRY], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
      HOME: process.env.HOME!,
      GH_LOG: ghLog,
      OUTCOME_DIR: out,
      PR_DIR: clone,
      GH_REPO: "o/r",
      PR_NUMBER: "7",
      BRANCH: "feature",
      HEAD_SHA: head,
      RUN_URL,
      GH_TOKEN: "t",
      REMOTE_URL: origin,
      ...over,
    },
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "publish-test-"));
  origin = path.join(root, "origin.git");
  reviewer = path.join(root, "reviewer");
  clone = path.join(root, "clone");
  out = path.join(root, "out");
  ghLog = path.join(root, "gh.log");
  mkdirSync(path.join(root, "bin"));
  writeFileSync(path.join(root, "bin", "gh"), FAKE_GH);
  chmodSync(path.join(root, "bin", "gh"), 0o755);
  mkdirSync(out);
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, reviewer);
  git(reviewer, "config", "user.email", "t@example.com");
  git(reviewer, "config", "user.name", "t");
  writeFileSync(path.join(reviewer, "a.txt"), "a\n");
  git(reviewer, "add", ".");
  git(reviewer, "commit", "-qm", "base");
  git(reviewer, "push", "-q", "origin", "main:feature");
  head = git(reviewer, "rev-parse", "HEAD");
  tip = commit(reviewer, "a.txt", "fixed\n");
  // The publish job's own checkout of the head: it has never seen the review job's commits.
  git(root, "clone", "-q", "-b", "feature", origin, clone);
});

function commit(cwd: string, file: string, text: string): string {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", `edit ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

function handOn(outcome: Outcome, bundleFrom = head) {
  writeOutcome(out, outcome);
  if (typeof outcome.tip === "string" && outcome.tip !== head) bundleKept(reviewer, bundleFrom, outcome.tip, out);
}

afterEach(() => rmSync(root, { recursive: true, force: true }));

const remoteTip = () => git(origin, "rev-parse", "feature");
const request = { commit_id: "x", event: "COMMENT" as const, body: "**APPROVED**", comments: [] };
const verified = (over: Outcome = {}): Outcome => ({ tip, verdict: "APPROVED", request, ...over });
const calls = (): { args: string[]; stdin: string }[] =>
  existsSync(ghLog) ? readFileSync(ghLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
const posted = () => calls().map((c) => c.args.join(" "));
const reviews = () => calls().filter((c) => c.args.join(" ").includes("/pulls/7/reviews"));
const reasonPosted = () => comment()?.replace(/^body=The agent review stopped: /, "").split(`\n\nRun: `)[0];
const comment = () => calls().find((c) => c.args.join(" ").includes("/issues/7/comments"))?.args.find((a) => a.startsWith("body="));
const IN_PROGRESS = "api -X DELETE repos/o/r/issues/7/labels/agent%3Ain-progress --silent";
const BLOCKED = "api -X POST repos/o/r/issues/7/labels -f labels[]=agent:blocked --silent";

function pushByHuman(): string {
  const human = mkdtempSync(path.join(root, "human-"));
  git(root, "clone", "-q", "-b", "feature", origin, human);
  git(human, "config", "user.email", "h@example.com");
  git(human, "config", "user.name", "h");
  writeFileSync(path.join(human, "b.txt"), "human\n");
  git(human, "add", ".");
  git(human, "commit", "-qm", "human work");
  git(human, "push", "-q", "origin", "feature");
  return git(human, "rev-parse", "HEAD");
}

const NO_REASON_COMMENT = `body=The agent review stopped: the run failed before giving a reason; see the log\n\nRun: ${RUN_URL}\n\nRe-add \`agent:review\` to retry.\n`;

function orphanCommit(): string {
  git(reviewer, "checkout", "-q", "--orphan", "rewritten");
  return commit(reviewer, "a.txt", "rewritten\n");
}

describe("publish.ts", () => {
  test("a verified Outcome pushes the fixes from its bundle, posts the review and takes in-progress off", () => {
    handOn(verified());

    expect(publish().exitCode).toBe(0);

    expect(remoteTip()).toBe(tip);
    expect(reviews()).toHaveLength(1);
    expect(JSON.parse(reviews()[0]!.stdin)).toEqual(request);
    expect(posted()).toEqual(["api -X POST repos/o/r/pulls/7/reviews --input - --silent", IN_PROGRESS]);
  });

  test("a request that asks to APPROVE is posted as a COMMENT, with fields it does not define dropped", () => {
    handOn(verified({ request: { ...request, event: "APPROVE", draft: false } as unknown as Outcome["request"] }));

    expect(publish().exitCode).toBe(0);

    expect(JSON.parse(reviews()[0]!.stdin)).toEqual(request);
  });

  test("a body over the bound blocks with its reason and posts no review; the fixes stay pushed", () => {
    handOn(verified({ request: { ...request, body: "x".repeat(70_000) } }));

    expect(publish().exitCode).toBe(1);

    expect(remoteTip()).toBe(tip);
    expect(reviews()).toHaveLength(0);
    expect(reasonPosted()).toBe("the review body is 70000 characters, over the 65536 GitHub takes; no review was posted");
    expect(posted()).toContain(BLOCKED);
    expect(posted().at(-1)).toBe(IN_PROGRESS);
  });

  test("a request that is not a review request blocks with its reason and posts no review", () => {
    handOn(verified({ request: "APPROVE" as unknown as Outcome["request"] }));

    expect(publish().exitCode).toBe(1);

    expect(reviews()).toHaveLength(0);
    expect(reasonPosted()).toStartWith("the Outcome's review request is not a review request:");
    expect(posted()).toContain(BLOCKED);
  });

  test("ESCALATED adds needs-a-human after the review", () => {
    handOn(verified({ verdict: "ESCALATED" }));

    expect(publish().exitCode).toBe(0);

    expect(posted()).toEqual([
      "api -X POST repos/o/r/pulls/7/reviews --input - --silent",
      "api -X POST repos/o/r/issues/7/labels -f labels[]=needs-a-human --silent",
      IN_PROGRESS,
    ]);
  });

  test("a push made during the Review fails the lease: blocked with the exact comment, no review, human's work intact", () => {
    const humanTip = pushByHuman();
    handOn(verified());

    expect(publish().exitCode).toBe(1);

    expect(remoteTip()).toBe(humanTip);
    expect(reviews()).toHaveLength(0);
    expect(posted()).toHaveLength(3);
    expect(posted()[0]).toBe(BLOCKED);
    expect(posted()[1]).toStartWith("api -X POST repos/o/r/issues/7/comments -f body=");
    expect(posted()[2]).toBe(IN_PROGRESS);
    expect(comment()).toBe(`body=The agent review stopped: Branch advanced during review run\n\nRun: ${RUN_URL}\n\nRe-add \`agent:review\` to retry.\n`);
  });

  test("a push that fails for another reason does not blame the human", () => {
    handOn(verified());

    expect(publish({ REMOTE_URL: path.join(root, "missing.git") }).exitCode).toBe(1);

    expect(reasonPosted()).toStartWith("the push failed:");
    expect(reviews()).toHaveLength(0);
    expect(posted()).toContain(BLOCKED);
  });

  test("a review GitHub refuses blocks with its reason; the fixes stay pushed", () => {
    handOn(verified());

    expect(publish({ REFUSE_REVIEW: "1" }).exitCode).toBe(1);

    expect(remoteTip()).toBe(tip);
    expect(reasonPosted()).toBe("GitHub refused the review; the fixes, if any, are pushed");
    expect(posted()).toContain(BLOCKED);
    expect(posted().at(-1)).toBe(IN_PROGRESS);
  });

  test("a label that fails on ESCALATED blocks with the fallback reason", () => {
    handOn(verified({ verdict: "ESCALATED" }));

    expect(publish({ FAIL_LABEL: "1" }).exitCode).toBe(1);

    expect(comment()).toBe(NO_REASON_COMMENT);
  });

  test("a tip that does not descend from HEAD_SHA is refused: nothing is pushed, no review, blocked", () => {
    handOn(verified({ tip: orphanCommit() }));

    expect(publish().exitCode).toBe(1);

    expect(remoteTip()).toBe(head);
    expect(reasonPosted()).toContain("does not descend from the head");
    expect(reviews()).toHaveLength(0);
    expect(posted()).toContain(BLOCKED);
  });

  test("the head sha comes from start: one the Outcome carries is ignored", () => {
    const forged = orphanCommit();
    const forgedTip = commit(reviewer, "a.txt", "forged fix\n");
    handOn({ ...verified({ tip: forgedTip }), headSha: forged } as Outcome);

    expect(publish().exitCode).toBe(1);

    expect(remoteTip()).toBe(head);
    expect(reasonPosted()).toBe(`the kept tip \`${forgedTip}\` does not descend from the head \`${head}\` the review started from; nothing was pushed`);
  });

  test("an Outcome that names another head still pushes with the lease against start's head", () => {
    handOn({ ...verified(), headSha: "0".repeat(40) } as Outcome);

    expect(publish().exitCode).toBe(0);

    expect(remoteTip()).toBe(tip);
  });

  test("a bundle that is not a bundle is refused: nothing is pushed, no review, blocked", () => {
    handOn(verified());
    writeFileSync(bundlePath(out), "not a bundle\n");

    expect(publish().exitCode).toBe(1);

    expect(remoteTip()).toBe(head);
    expect(reasonPosted()).toBe(`the Outcome's bundle fails \`git bundle verify\` against the head \`${head}\`; nothing was pushed`);
    expect(reviews()).toHaveLength(0);
  });

  test("a bundle that needs a commit the head does not have fails verify and is refused", () => {
    const unseen = commit(reviewer, "b.txt", "never pushed\n");
    const above = commit(reviewer, "a.txt", "on top of it\n");
    handOn(verified({ tip: above }), unseen);

    expect(publish().exitCode).toBe(1);

    expect(remoteTip()).toBe(head);
    expect(reasonPosted()).toContain("fails `git bundle verify`");
  });

  test("a kept tip with no bundle beside it is refused", () => {
    writeOutcome(out, verified());

    expect(publish().exitCode).toBe(1);

    expect(remoteTip()).toBe(head);
    expect(reasonPosted()).toBe(`the Outcome keeps \`${tip}\` but carries no bundle of it; nothing was pushed`);
  });

  test("a kept tip that is not a commit sha never reaches git", () => {
    writeOutcome(out, verified({ tip: "--upload-pack=touch /tmp/pwned" }));

    expect(publish().exitCode).toBe(1);

    expect(remoteTip()).toBe(head);
    expect(reasonPosted()).toBe("the Outcome names a kept tip that is not a commit sha; nothing was pushed");
  });

  test.each([
    ["no kept tip", undefined],
    ["a tip equal to the head", "head"],
  ])("%s skips the push and still posts the review", (_, which) => {
    handOn(verified({ tip: which === undefined ? undefined : head }));

    expect(publish().exitCode).toBe(0);

    expect(remoteTip()).toBe(head);
    expect(reviews()).toHaveLength(1);
  });

  test("a Review that did not converge pushes its green prefix, posts no review and blocks with its reason", () => {
    handOn({ tip, reason: "the Crisol Run ended not-converged: Gates still red\n\nPushed to the branch" });

    expect(publish().exitCode).toBe(1);

    expect(remoteTip()).toBe(tip);
    expect(reviews()).toHaveLength(0);
    expect(comment()).toBe(`body=The agent review stopped: the Crisol Run ended not-converged: Gates still red\n\nPushed to the branch\n\nRun: ${RUN_URL}\n\nRe-add \`agent:review\` to retry.\n`);
  });

  test.each([
    ["missing", undefined],
    ["not JSON", "{ not json"],
    ["not an object", "null"],
  ])("an Outcome that is %s blocks with the no-reason message and takes in-progress off", (_, body) => {
    if (body !== undefined) writeFileSync(path.join(out, "outcome.json"), body);

    expect(publish().exitCode).toBe(1);

    expect(comment()).toBe(NO_REASON_COMMENT);
    expect(posted()).toContain(BLOCKED);
    expect(posted().at(-1)).toBe(IN_PROGRESS);
    expect(remoteTip()).toBe(head);
  });

  test("with no head from start it blocks with that reason and pushes nothing", () => {
    handOn(verified());

    expect(publish({ HEAD_SHA: "" }).exitCode).toBe(1);

    expect(remoteTip()).toBe(head);
    expect(reasonPosted()).toBe("the head of `feature` could not be read when the Review started, so nothing was reviewed");
    expect(posted().at(-1)).toBe(IN_PROGRESS);
  });

  test("a re-run refuses: nothing is pushed, no review, blocked with a reason that says to re-add agent:review", () => {
    handOn(verified());

    expect(publish({ GITHUB_RUN_ATTEMPT: "2" }).exitCode).toBe(1);

    expect(remoteTip()).toBe(head);
    expect(reviews()).toHaveLength(0);
    expect(reasonPosted()).toBe(
      "this is attempt 2 of the run, and a re-run reuses the first attempt's head and Outcome; nothing was pushed and no review was posted",
    );
    expect(comment()).toEndWith("Re-add `agent:review` to retry.\n");
    expect(posted()).toEqual([BLOCKED, expect.stringMatching(/^api -X POST repos\/o\/r\/issues\/7\/comments -f body=/), IN_PROGRESS]);
  });

  test("the first attempt publishes as usual", () => {
    handOn(verified());

    expect(publish({ GITHUB_RUN_ATTEMPT: "1" }).exitCode).toBe(0);

    expect(remoteTip()).toBe(tip);
    expect(reviews()).toHaveLength(1);
  });

  test("a reason written by the installed-base check is the comment's", () => {
    writeFileSync(path.join(out, "outcome.json"), JSON.stringify({ reason: "the base branch `main` has no `.fragua/lock`; merge the fragua install into it first, then re-add `agent:review`" }));

    expect(publish({ PR_DIR: path.join(root, "no-such-dir") }).exitCode).toBe(1);

    expect(comment()).toContain("The agent review stopped: the base branch `main` has no `.fragua/lock`; merge the fragua install");
  });
});
