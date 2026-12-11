import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ENTRY = path.join(import.meta.dir, "check-poll.ts");

const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
jq_expr=""
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  [ "\${args[i]}" = "--jq" ] && jq_expr="\${args[i+1]}"
done
n=$(( $(wc -l < "$FIXTURES/calls.log" 2>/dev/null || echo 0) + 1 ))
echo "$*" >> "$FIXTURES/calls.log"
failure=$(sed -n "\${n}p" "$FIXTURES/failures" 2>/dev/null || true)
if [ -n "$failure" ]; then echo "$failure" >&2; exit 1; fi
case "$1 $2" in
  api\\ --paginate)
    case "$3" in
      */check-suites*) jq -c "$jq_expr" "$FIXTURES/check-suites.json" ;;
      *) jq -c "$jq_expr" "$FIXTURES/check-runs.json" ;;
    esac ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
`;

let root: string;
let tmp: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "check-poll-test-"));
  tmp = path.join(root, "tmp");
  Bun.spawnSync(["mkdir", "-p", tmp, path.join(root, "bin")]);
  writeFileSync(path.join(root, "bin", "gh"), FAKE_GH);
  chmodSync(path.join(root, "bin", "gh"), 0o755);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const run = (name: string, id: number, status: string, conclusion: string | null, runId = 5) => ({
  name,
  id,
  status,
  conclusion,
  details_url: `https://github.com/o/r/actions/runs/${runId}/job/${id}`,
  check_suite: { id: 1000 + runId },
});

const suite = (id: number, status: string, count = 1) => ({ id, status, latest_check_runs_count: count });

function poll(checkRuns: unknown[], env: Record<string, string> = {}, suites: unknown[] = []) {
  writeFileSync(path.join(root, "check-runs.json"), JSON.stringify({ check_runs: checkRuns }));
  writeFileSync(path.join(root, "check-suites.json"), JSON.stringify({ check_suites: suites }));
  const started = Date.now();
  const proc = Bun.spawnSync(["bun", ENTRY], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
      HOME: process.env.HOME!,
      FIXTURES: root,
      RUNNER_TEMP: tmp,
      GH_REPO: "o/r",
      HEAD_SHA: "abc123",
      CHECK_NAME: "build",
      GITHUB_RUN_ID: "999",
      WAIT_SECONDS: "900",
      GRACE_SECONDS: "180",
      POLL_SECONDS: "1",
      ...env,
    },
  });
  let reason = "";
  try {
    reason = (JSON.parse(readFileSync(path.join(tmp, "outcome.json"), "utf8")) as { reason: string }).reason;
  } catch {}
  return { code: proc.exitCode, stdout: proc.stdout.toString(), reason, seconds: (Date.now() - started) / 1000 };
}

describe("the check poll", () => {
  test("a green check passes", () => {
    expect(poll([run("build", 1, "completed", "success")]).code).toBe(0);
  });

  test("a red check fails and the reason names it", () => {
    const r = poll([run("build", 1, "completed", "failure")]);
    expect(r.code).toBe(1);
    expect(r.reason).toContain("`build` is red");
  });

  test("a missing name fails at once when every other check has completed, listing the names that exist", () => {
    const r = poll([run("lint", 1, "completed", "success"), run("test (ubuntu-latest, 20)", 2, "completed", "failure")]);
    expect(r.code).toBe(1);
    expect(r.seconds).toBeLessThan(5);
    expect(r.reason).toContain("no check run is named `build`");
    expect(r.reason).toEndWith("the check runs there are: `lint`, `test (ubuntu-latest, 20)`");
  });

  test("a missing name keeps waiting past the grace while a needs:-style check is in progress, then fails as missing at the ceiling", () => {
    const r = poll([run("lint", 1, "completed", "success"), run("deploy", 2, "in_progress", null)], {
      GRACE_SECONDS: "0",
      WAIT_SECONDS: "2",
    });
    expect(r.code).toBe(1);
    expect(r.seconds).toBeGreaterThanOrEqual(1);
    expect(r.reason).toContain("no check run is named `build`");
    expect(r.reason).not.toContain("did not finish");
  });

  test("a missing name keeps waiting while a workflow run that has not started the named job is alive", () => {
    const r = poll([run("lint", 1, "completed", "success", 5)], { WAIT_SECONDS: "2", GRACE_SECONDS: "0" }, [
      suite(1005, "completed"),
      suite(1006, "in_progress"),
    ]);
    expect(r.code).toBe(1);
    expect(r.seconds).toBeGreaterThanOrEqual(1);
    expect(r.reason).toContain("no check run is named `build`");
  });

  test("a live suite that is this run's own, or reports no check runs, does not hold the wait", () => {
    const r = poll([run("lint", 1, "completed", "success", 5), run("review", 9, "in_progress", null, 999)], {}, [
      suite(1005, "completed"),
      suite(1999, "in_progress"),
      suite(7, "queued", 0),
    ]);
    expect(r.code).toBe(1);
    expect(r.seconds).toBeLessThan(5);
  });

  test("with no other check runs, a missing name waits out the grace, then fails", () => {
    const r = poll([], { GRACE_SECONDS: "2" });
    expect(r.code).toBe(1);
    expect(r.seconds).toBeGreaterThanOrEqual(1);
    expect(r.reason).toContain("no check run is named `build`");
  });

  test("a skipped check, like this workflow's own labeled runs, does not end the grace", () => {
    const r = poll([run("review", 4, "completed", "skipped")], { GRACE_SECONDS: "2" });
    expect(r.code).toBe(1);
    expect(r.seconds).toBeGreaterThanOrEqual(1);
    expect(r.reason).toContain("no check run is named `build`");
  });

  test.each(["skipped", "neutral"])("a check concluded %s passes like success", (conclusion) => {
    expect(poll([run("build", 1, "completed", conclusion)]).code).toBe(0);
  });

  test("with no check runs at all the reason says none", () => {
    expect(poll([], { GRACE_SECONDS: "0" }).reason).toContain("are: none");
  });

  test("a check that exists and stays pending is held to the 15-minute ceiling, not the grace", () => {
    const r = poll([run("build", 1, "in_progress", null)], { GRACE_SECONDS: "0", WAIT_SECONDS: "2" });
    expect(r.code).toBe(1);
    expect(r.seconds).toBeGreaterThanOrEqual(1);
    expect(r.reason).toContain("`build` did not finish");
  });

  test("the run's own check run is left out, so a job named like CHECK_NAME does not wait on itself", () => {
    const own = run("review", 9, "in_progress", null, 999);
    const r = poll([run("review", 3, "completed", "success", 5), own], { CHECK_NAME: "review" });
    expect(r.code).toBe(0);
  });

  test("when only the run's own check run carries the name, the name is missing", () => {
    const r = poll([run("review", 9, "in_progress", null, 999), run("lint", 1, "completed", "success")], { CHECK_NAME: "review" });
    expect(r.code).toBe(1);
    expect(r.reason).toContain("no check run is named `review`");
    expect(r.reason).toEndWith("the check runs there are: `lint`");
  });
});

describe("check-run names in the reason", () => {
  test("each name reaches the reason as inert inline code, with control characters removed", () => {
    const names = ["[x](http://evil.example)", "@someone", "**bold**", "a`b", "line\nbreak", "`tick", "x``y"];
    const r = poll(names.map((name, i) => run(name, i + 1, "completed", "success")));
    expect(r.code).toBe(1);
    expect(r.reason).toEndWith("the check runs there are: `**bold**`, `@someone`, `[x](http://evil.example)`, `` `tick ``, ``a`b``, `linebreak`, ```x``y```");
  });

  test("a CHECK_NAME carrying a backtick cannot close its span", () => {
    const r = poll([run("lint", 1, "completed", "success")], { CHECK_NAME: "a`b" });
    expect(r.reason).toStartWith("no check run is named ``a`b`` at `abc123`");
  });
});

describe("the check poll under a failing gh", () => {
  const CHECK_RUNS_CALL = "`gh api repos/o/r/commits/abc123/check-runs?per_page=100`";
  // One stderr line per gh call, in order; the calls after the last line succeed.
  const failing = (...stderr: string[]) => writeFileSync(path.join(root, "failures"), `${stderr.join("\n")}\n`);
  const attempts = () => readFileSync(path.join(root, "calls.log"), "utf8").trim().split("\n").length;

  test("one transient failure, then success, waits as normal", () => {
    failing("gh: Server Error (HTTP 502)");
    const r = poll([run("build", 1, "completed", "success")], { POLL_SECONDS: "0" });
    expect(r.code).toBe(0);
    expect(attempts()).toBe(2);
  });

  test("three transient failures in a row block with a reason naming the failed call", () => {
    failing(
      "error connecting to api.github.com",
      "gh: Service Unavailable (HTTP 503)",
      "gh: API rate limit exceeded for installation ID 1. (HTTP 403)",
    );
    const r = poll([run("build", 1, "completed", "success")], { POLL_SECONDS: "0" });
    expect(r.code).toBe(1);
    expect(attempts()).toBe(3);
    expect(r.reason).toContain(`${CHECK_RUNS_CALL} failed 3 times in a row`);
  });

  test("a non-transient failure blocks on the first attempt", () => {
    failing("gh: Not Found (HTTP 404)");
    const r = poll([run("build", 1, "completed", "success")], { POLL_SECONDS: "0" });
    expect(r.code).toBe(1);
    expect(attempts()).toBe(1);
    expect(r.reason).toContain(`${CHECK_RUNS_CALL} failed`);
  });

  test("the retries never extend the wait past the deadline", () => {
    failing("gh: Bad Gateway (HTTP 502)", "gh: Bad Gateway (HTTP 502)", "gh: Bad Gateway (HTTP 502)");
    const r = poll([run("build", 1, "completed", "success")], { WAIT_SECONDS: "1", POLL_SECONDS: "30" });
    expect(r.code).toBe(1);
    expect(r.seconds).toBeLessThan(5);
    expect(r.reason).toContain(`${CHECK_RUNS_CALL} failed`);
  });
});
