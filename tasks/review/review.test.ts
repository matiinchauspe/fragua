import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundlePath, readOutcome, type Outcome } from "./outcome";
import { review, TEMPLATE_PATH } from "./review";
import { fillTemplate } from "./template";

const YUNQUE_SHA = "b609606a2373e5ff2b2334ba45a64a7405370c78";

// Leaves its fix the way Fetch-back does: on a new branch in the checkout.
const FAKE_CRISOL = `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log(process.env.FAKE_VERSION ?? "0.4.0");
  process.exit(0);
}
appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + "\\n");
args.forEach((arg, i) => {
  if (arg === "--context" && readFileSync(args[i + 1], "utf8").trim() === "") {
    console.error(\`--context \${args[i + 1]} is empty.\`);
    process.exit(1);
  }
});
const git = (...a) => Bun.spawnSync(["git", ...a], { stdout: "pipe" }).stdout.toString().trim();
const result = { run: "r1", branch: "crisol/r1", base: "x", iterations: 1, gates: [], network: "open",
  blocked: [], warnings: [], fetchBack: true, finishedAt: 0 };
if (args.includes("--extract")) {
  console.log(JSON.stringify({ ...result, status: "verified", finalMessage: readFileSync(process.env.FAKE_EXTRACTION, "utf8") }));
} else {
  const status = process.env.FAKE_STATUS ?? "verified";
  if (process.env.FAKE_CRASH) process.exit(1);
  const fixes = JSON.parse(process.env.FAKE_FIXES ?? '["one\\\\nTWO fixed\\\\nthree\\\\n"]');
  git("checkout", "-q", "-b", "crisol/r1");
  for (const [i, content] of fixes.entries()) {
    await Bun.write("src.txt", content);
    if (process.env.FAKE_WEAKEN) await Bun.write(".crisol/config.toml", "gates = []\\n");
    git("commit", "-qam", "fix: " + (i + 1));
  }
  git("checkout", "-q", "-");
  console.log(JSON.stringify({ ...result, status, reason: process.env.FAKE_REASON, finalMessage: process.env.FAKE_FINAL, fetchBack: process.env.FAKE_NO_FETCH_BACK ? false : true }));
}
`;

let root: string;
let repo: string;
let inputs: string;
let out: string;
let log: string;
let extraction: string;
let skill: string;
let env: Record<string, string | undefined>;

function sh(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "review-test-"));
  const origin = path.join(root, "origin.git");
  repo = path.join(root, "repo");
  sh(root, "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "clone", "-q", origin, repo);
  sh(repo, "config", "user.email", "t@example.com");
  sh(repo, "config", "user.name", "t");
  mkdirSync(path.join(repo, ".fragua"));
  writeFileSync(path.join(repo, ".fragua/lock"), `yunque@${YUNQUE_SHA}\nyun-review-work\n`);
  writeFileSync(path.join(repo, "src.txt"), "one\ntwo\n");
  mkdirSync(path.join(repo, ".crisol"));
  writeFileSync(path.join(repo, ".crisol/config.toml"), 'gates = ["! grep -q BROKEN src.txt"]\n');
  sh(repo, "add", ".");
  sh(repo, "commit", "-qm", "base");
  sh(repo, "push", "-q", "origin", "main");
  sh(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(repo, "src.txt"), "one\ntwo\nthree\n");
  sh(repo, "commit", "-qam", "feature");

  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "crisol"), FAKE_CRISOL);
  chmodSync(path.join(bin, "crisol"), 0o755);
  inputs = path.join(root, "inputs");
  mkdirSync(inputs);
  writeFileSync(path.join(inputs, "diff.patch"), "d");
  writeFileSync(path.join(inputs, "pr-body.md"), "b");
  out = path.join(root, "out");
  log = path.join(root, "crisol.log");
  extraction = path.join(root, "extraction.txt");
  skill = path.join(root, "base-skill", "SKILL.md");
  mkdirSync(path.dirname(skill));
  writeFileSync(skill, "---\nname: yun-review-work\n---\n\nBASE SKILL BODY\n");
  env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: process.env.HOME,
    FAKE_LOG: log,
    FAKE_EXTRACTION: extraction,
    PR_NUMBER: "7",
    BRANCH: "feature",
    HEAD_SHA: sh(repo, "rev-parse", "HEAD"),
    BASE_REF: "main",
  };
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const plant = (value: unknown) => writeFileSync(extraction, `Review done.\n<output>${JSON.stringify(value)}</output>`);
const calls = (): string[][] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const output = (name: string) => readFileSync(path.join(out, name), "utf8");
const outcome = (): Outcome => readOutcome(out);
function bundled(): { heads: string[]; requires: string[] } {
  const listed = sh(repo, "bundle", "verify", bundlePath(out)).split("\n");
  const after = (title: string) => listed.slice(listed.indexOf(title) + 1).filter((l) => /^[0-9a-f]{40}/.test(l)).map((l) => l.slice(0, 40));
  return { heads: sh(repo, "bundle", "list-heads", bundlePath(out)).split("\n").map((l) => l.slice(0, 40)), requires: after("The bundle requires this ref:") };
}
const run = (over: Partial<Parameters<typeof review>[0]> = {}) => review({ inputsDir: inputs, outDir: out, env, cwd: repo, skillPath: skill, install: [], ...over });

describe("review", () => {
  test("a verified Run yields a COMMENT review on the fixed tip, inline findings on the diff and the rest in the body", async () => {
    plant({
      verdict: "APPROVED",
      summary: "Fixed one typo.",
      findings: [
        { path: "src.txt", line: 2, body: "Wording.", severity: "SUGGESTION", standing: "confirmed" },
        { path: "elsewhere.ts", line: 9, body: "Unrelated.", severity: "WARNING theoretical", standing: "confirmed" },
      ],
    });

    expect(await run()).toBe(0);

    const tip = sh(repo, "rev-parse", "crisol/r1");
    const request = outcome().request!;
    expect(request.commit_id).toBe(tip);
    expect(request.event).toBe("COMMENT");
    expect(request.body).toStartWith(`**APPROVED** · \`claude-code / opus / yunque@${YUNQUE_SHA}\``);
    expect(request.body).toContain("`elsewhere.ts:9`");
    expect(request.comments).toEqual([{ path: "src.txt", line: 2, side: "RIGHT", body: "**SUGGESTION** · confirmed\n\nWording." }]);
    expect(outcome().verdict).toBe("APPROVED");
    expect(outcome().tip).toBe(tip);
    expect(outcome().reason).toBeUndefined();
  });

  test("a kept fix leaves a bundle of head..tip beside the Outcome, and no ref behind in the checkout", async () => {
    plant({ verdict: "APPROVED", summary: "Fixed.", findings: [] });

    expect(await run()).toBe(0);

    expect(bundled()).toEqual({ heads: [sh(repo, "rev-parse", "crisol/r1")], requires: [env.HEAD_SHA!] });
    expect(sh(repo, "for-each-ref", "refs/fragua")).toBe("");
  });

  test("the stamp is read from lockPath, not from the PR checkout", async () => {
    const baseLock = path.join(root, "base-lock");
    writeFileSync(baseLock, "yunque@1111111111111111111111111111111111111111\nyun-review-work\n");
    rmSync(path.join(repo, ".fragua"), { recursive: true });
    plant({ verdict: "APPROVED", summary: "ok", findings: [] });

    expect(await run({ lockPath: baseLock })).toBe(0);

    expect(outcome().request!.body).toContain("yunque@1111111111111111111111111111111111111111");
  });

  test("an extraction that says APPROVED over a confirmed CRITICAL yields ESCALATED and names the mismatch", async () => {
    plant({
      verdict: "APPROVED",
      summary: "s",
      findings: [{ path: "src.txt", line: 3, body: "Data loss.", severity: "CRITICAL", standing: "confirmed" }],
    });

    expect(await run()).toBe(0);

    expect(outcome().verdict).toBe("ESCALATED");
    const body = outcome().request!.body;
    expect(body).toStartWith("**ESCALATED**");
    expect(body).toContain("The agent said APPROVED but left open 1 confirmed CRITICAL");
  });

  test("the Run and the extraction turn each pass the adapter and the model, and the task carries the PR", async () => {
    plant({ verdict: "APPROVED", summary: "s", findings: [] });
    await run({ env: { ...env, CI: "true" } });

    const [first, second] = calls();
    for (const args of [first!, second!]) {
      expect(args.slice(0, 1)).toEqual(["run"]);
      expect(args.join(" ")).toContain("--adapter claude-code --model opus");
      expect(args).toContain("--no-container");
      expect(args).toContain("--no-project-settings");
      expect(args).toContain("--json");
    }
    expect(first!.join(" ")).toContain(`--base ${env.HEAD_SHA} --max-iterations 2`);
    expect(first!.filter((a) => a === "--context")).toHaveLength(2);
    expect(second!.slice(1, 3)).toEqual(["--continue", "crisol/r1"]);
    expect(second).toContain("--extract");
    const task = output("task.md");
    expect(task).toContain("#7, branch `feature`");
    expect(task).toContain(`\`origin/main\``);
    expect(task).not.toContain("{{task}}");
  });

  test("the base's skill reaches the agent in the Task although the PR head has none, and no file lands in the checkout", async () => {
    plant({ verdict: "APPROVED", summary: "s", findings: [] });

    expect(await run()).toBe(0);

    const task = output("task.md");
    expect(task).toContain("## The yun-review-work skill");
    expect(task).toContain("BASE SKILL BODY");
    expect(existsSync(path.join(repo, ".agents"))).toBe(false);
    expect(sh(repo, "status", "--porcelain")).toBe("");
  });

  test("the commits above the head are only the agent's fixes, with no copy of the skill", async () => {
    plant({ verdict: "APPROVED", summary: "s", findings: [] });

    expect(await run()).toBe(0);

    const tip = sh(repo, "rev-parse", "crisol/r1");
    expect(sh(repo, "log", "--format=%s", `${env.HEAD_SHA}..${tip}`)).toBe("fix: 1");
    expect(sh(repo, "diff", "--name-only", `${env.HEAD_SHA}..${tip}`)).toBe("src.txt");
  });

  test("a skill that cannot be read fails with a reason before crisol run starts", async () => {
    expect(await run({ skillPath: path.join(root, "nowhere", "SKILL.md") })).toBe(1);
    expect(outcome().reason).toContain("SKILL.md");
    expect(calls()).toEqual([]);
  });

  test("off CI the Run keeps its container", async () => {
    plant({ verdict: "APPROVED", summary: "s", findings: [] });
    await run();
    expect(calls()[0]).not.toContain("--no-container");
    expect(calls()[0]).toContain("--no-project-settings");
  });

  test("a blank input never reaches crisol run as a --context file", async () => {
    writeFileSync(path.join(inputs, "review-threads.md"), "\n");
    plant({ verdict: "APPROVED", summary: "s", findings: [] });

    expect(await run()).toBe(0);

    const first = calls()[0]!;
    expect(first.filter((a) => a === "--context")).toHaveLength(2);
    expect(first.join(" ")).not.toContain("review-threads.md");
  });

  test("a Template without {{task}} fails before crisol run starts", async () => {
    const template = path.join(root, "bad.md");
    writeFileSync(template, "Review {{pr}}.");
    expect(await run({ templatePath: template })).toBe(1);
    expect(outcome().reason).toContain("{{pr}}");
    expect(calls()).toEqual([]);
  });

  test("an extraction without a valid <output> block fails with that reason and writes no review", async () => {
    writeFileSync(extraction, "All good, approved.");
    expect(await run()).toBe(1);
    expect(outcome().reason).toContain("no <output> block");
    expect(outcome().request).toBeUndefined();
  });

  test("a Run that is not verified fails with its status and reason, and asks for no extraction", async () => {
    env.FAKE_STATUS = "unverified";
    env.FAKE_REASON = "no Gate ran";
    expect(await run()).toBe(1);
    expect(outcome().reason).toBe("the Crisol Run ended unverified: no Gate ran");
    expect(calls()).toHaveLength(1);
  });

  test("the shipped Template takes {{task}} and no other variable", () => {
    expect(() => fillTemplate(readFileSync(TEMPLATE_PATH, "utf8"), "X")).not.toThrow();
  });

  // Crisol's Preamble asks for a `CRISOL-STOP: parked` line from an agent "parked on a decision
  // only a human can make", which is what an ESCALATED review looks like. A parked Run runs no
  // Gate, so its fixes are unverified and the review is never posted.
  test("the shipped Template overrides the Preamble's Stop line and never tells the agent to stop", () => {
    const template = readFileSync(TEMPLATE_PATH, "utf8").replace(/\s+/g, " ");
    expect(template).toContain("Never end your Final message with a `CRISOL-STOP:` line");
    expect(template.replaceAll("CRISOL-STOP", "")).not.toMatch(/\bstop\b/i);
  });
});

const GOOD = (n: number) => `one\ntwo\nfix ${n}\n`;
const BAD = "one\ntwo\nBROKEN\n";
const fixes = (...contents: string[]) => (env.FAKE_FIXES = JSON.stringify(contents));
const reason = () => outcome().reason!;
const noReview = () => {
  expect(outcome().request).toBeUndefined();
  expect(outcome().verdict).toBeUndefined();
};

describe("review, when the Run does not verify", () => {
  test("not-converged keeps the green prefix, drops the commit that breaks a Gate, and posts no review", async () => {
    env.FAKE_STATUS = "not-converged";
    env.FAKE_REASON = "Gates still red after 2 iterations";
    fixes(GOOD(1), GOOD(2), BAD);

    expect(await run()).toBe(1);

    const [first, second, third] = sh(repo, "rev-list", "--reverse", `${env.HEAD_SHA}..crisol/r1`).split("\n");
    expect(outcome().tip).toBe(second);
    const text = reason();
    expect(text).toStartWith("the Crisol Run ended not-converged: Gates still red after 2 iterations");
    expect(text).toContain(`- \`${first!.slice(0, 7)}\` fix: 1`);
    expect(text).toContain(`- \`${second!.slice(0, 7)}\` fix: 2`);
    expect(text).toContain(`- \`${third!.slice(0, 7)}\` fix: 3 (\`! grep -q BROKEN src.txt\` failed)`);
    expect(text.indexOf("Pushed")).toBeLessThan(text.indexOf("Dropped"));
    noReview();
    expect(calls()).toHaveLength(1);
  });

  test("the green prefix it keeps is bundled for publish", async () => {
    env.FAKE_STATUS = "not-converged";
    fixes(GOOD(1), BAD);

    expect(await run()).toBe(1);

    expect(bundled().heads).toEqual([outcome().tip!]);
  });

  test("a commit after a dropped one is dropped too, even when it is green again", async () => {
    env.FAKE_STATUS = "not-converged";
    fixes(GOOD(1), BAD, GOOD(3));

    expect(await run()).toBe(1);

    const [first] = sh(repo, "rev-list", "--reverse", `${env.HEAD_SHA}..crisol/r1`).split("\n");
    expect(outcome().tip).toBe(first);
    expect(reason()).toContain("which was dropped)");
  });

  test("not-converged with no green commit pushes nothing", async () => {
    env.FAKE_STATUS = "not-converged";
    fixes(BAD);

    expect(await run()).toBe(1);

    expect(outcome().tip).toBeUndefined();
    expect(reason()).toContain("No fix was pushed.");
    expect(existsSync(bundlePath(out))).toBe(false);
  });

  test("the walk judges a commit by the Gates of the base, even when the commit empties them", async () => {
    env.FAKE_STATUS = "not-converged";
    env.FAKE_WEAKEN = "1";
    fixes(BAD);

    expect(await run()).toBe(1);

    expect(outcome().tip).toBeUndefined();
    expect(reason()).toContain("failed)");
  });

  test("the walk leaves the checkout on its own branch and removes its worktree", async () => {
    env.FAKE_STATUS = "not-converged";
    fixes(GOOD(1), BAD);
    await run();
    expect(sh(repo, "branch", "--show-current")).toBe("feature");
    expect(sh(repo, "worktree", "list").split("\n")).toHaveLength(1);
  });

  test("not-converged whose branch never came back keeps no fix", async () => {
    env.FAKE_STATUS = "not-converged";
    env.FAKE_NO_FETCH_BACK = "1";
    expect(await run()).toBe(1);
    expect(reason()).toContain("no fix is kept");
    expect(outcome().tip).toBeUndefined();
  });

  test.each([
    ["no config file", (r: string) => rmSync(path.join(r, ".crisol/config.toml"))],
    ["a config with no gates key", (r: string) => writeFileSync(path.join(r, ".crisol/config.toml"), "[run]\nx = 1\n")],
    ["a blank gate", (r: string) => writeFileSync(path.join(r, ".crisol/config.toml"), 'gates = [""]\n')],
    ["an empty gates list", (r: string) => writeFileSync(path.join(r, ".crisol/config.toml"), "gates = []\n")],
  ])("a base with %s keeps no fix, even from a Run that verified", async (_name, strip) => {
    strip(repo);
    sh(repo, "add", "-A");
    sh(repo, "commit", "-qm", "strip the Gates");
    env.HEAD_SHA = sh(repo, "rev-parse", "HEAD");
    plant({ verdict: "APPROVED", summary: "Fine.", findings: [] });
    fixes(GOOD(1));

    expect(await run()).toBe(1);

    expect(reason()).toContain("declares no Gate");
    expect(outcome().tip).toBeUndefined();
    noReview();
  });

  test("parked fails with the agent's Final message as the reason, and pushes nothing", async () => {
    env.FAKE_STATUS = "parked";
    env.FAKE_FINAL = "Which retention do you want?\nCRISOL-STOP: parked";
    fixes(GOOD(1));

    expect(await run()).toBe(1);

    expect(reason()).toBe("the agent parked the Run: Which retention do you want?\nCRISOL-STOP: parked");
    expect(outcome().tip).toBeUndefined();
    noReview();
    expect(calls()).toHaveLength(1);
  });

  test.each([
    ["unverified", "no Gate ran", "the Crisol Run ended unverified: no Gate ran"],
    ["checkpoint", "context is deep", "the Crisol Run ended checkpoint: context is deep"],
  ])("%s fails with its reason, pushes nothing and posts no review", async (status, why, expected) => {
    env.FAKE_STATUS = status;
    env.FAKE_REASON = why;
    fixes(GOOD(1));

    expect(await run()).toBe(1);

    expect(reason()).toBe(expected);
    expect(outcome().tip).toBeUndefined();
    noReview();
  });

  test("an error, a Crisol that prints no Run result, fails with that and pushes nothing", async () => {
    env.FAKE_CRASH = "1";
    expect(await run()).toBe(1);
    expect(reason()).toContain("printed no Run result");
    expect(outcome().tip).toBeUndefined();
    noReview();
  });

  test("a verified Run whose extraction fails still names the fixes already pushed", async () => {
    writeFileSync(extraction, "no block here");
    fixes(GOOD(1), GOOD(2));

    expect(await run()).toBe(1);

    const tip = sh(repo, "rev-parse", "crisol/r1");
    expect(outcome().tip).toBe(tip);
    expect(reason()).toContain("no <output> block");
    expect(reason()).toContain("Pushed to the branch");
    expect(reason()).toContain("fix: 2");
    noReview();
  });

  test("outputs left by an earlier call never read as this one's", async () => {
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, "outcome.json"), JSON.stringify({ tip: "stale", verdict: "APPROVED", request: {} }));
    writeFileSync(bundlePath(out), "stale bundle");
    env.FAKE_STATUS = "unverified";

    expect(await run()).toBe(1);

    expect(existsSync(bundlePath(out))).toBe(false);
    expect(outcome().tip).toBeUndefined();
    noReview();
  });
});

describe("review.ts", () => {
  test("holds exactly one `crisol run` call, and it sets the adapter and the model", () => {
    const source = readFileSync(path.join(import.meta.dir, "review.ts"), "utf8");
    const calls = [...source.matchAll(/\["crisol",\s*"run",[^\]]*\]/g)];
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toContain('"--adapter", AGENT');
    expect(calls[0]![0]).toContain('"--model", MODEL');
    expect(source.match(/crisol",\s*"run"/g)).toHaveLength(1);
  });

  test("started outside the PR checkout, it runs Crisol and the Gates in the checkout --cwd names", () => {
    // Through the CLI the default install runs (no install: [] as in run()), and bun install needs a package.json.
    writeFileSync(path.join(repo, "package.json"), "{}\n");
    sh(repo, "add", "package.json");
    sh(repo, "commit", "-qm", "package");
    env.HEAD_SHA = sh(repo, "rev-parse", "HEAD");
    env.FAKE_STATUS = "not-converged";
    fixes(GOOD(1), BAD);
    const elsewhere = path.join(root, "elsewhere");
    sh(root, "clone", "-q", path.join(root, "origin.git"), elsewhere);

    const entry = Bun.spawnSync(
      ["bun", path.join(import.meta.dir, "review.ts"), "--inputs", inputs, "--out", out, "--skill", skill, "--lock", path.join(repo, ".fragua/lock"), "--cwd", repo],
      { cwd: elsewhere, env, stdout: "pipe", stderr: "pipe" },
    );

    expect(entry.exitCode).toBe(1);
    const [good] = sh(repo, "rev-list", "--reverse", `${env.HEAD_SHA}..crisol/r1`).split("\n");
    expect(outcome().tip).toBe(good);
    expect(reason()).toContain("(`! grep -q BROKEN src.txt` failed)");
    expect(sh(elsewhere, "branch", "--list", "crisol/r1")).toBe("");
  });
});

describe("review, before Crisol starts in the PR checkout", () => {
  test.each(["0.3.1", "not a version"])("a crisol reporting %s ends the Review with the version found and required, and runs nothing", async (version) => {
    env.FAKE_VERSION = version;

    expect(await run()).toBe(1);

    expect(reason()).toContain(`\`${version}\``);
    expect(reason()).toContain("0.4.0 or later");
    expect(calls()).toEqual([]);
    noReview();
  });

  test.each(["0.4.0", "v0.4.0", "0.10.0"])("a crisol reporting %s proceeds", async (version) => {
    env.FAKE_VERSION = version;
    plant({ verdict: "APPROVED", summary: "s", findings: [] });

    expect(await run()).toBe(0);

    expect(calls()).toHaveLength(2);
  });

  test("the version is read outside the PR checkout, where an older crisol would run its bunfig.toml preload", async () => {
    const marker = path.join(root, "preloaded");
    writeFileSync(path.join(repo, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\n`);
    writeFileSync(path.join(repo, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    env.FAKE_VERSION = "0.3.0";

    expect(await run()).toBe(1);

    expect(existsSync(marker)).toBe(false);
  });
});
