#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { decideWriters, loginsOf, writtenInputs, type RawInputs, type RawIssue } from "./writers.ts";

interface InputsEnv {
  repo: string;
  prNumber: string;
  baseRef: string;
  headSha: string;
  inputsDir: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

function readEnv(): InputsEnv {
  return {
    repo: required("GH_REPO"),
    prNumber: required("PR_NUMBER"),
    baseRef: required("BASE_REF"),
    headSha: required("HEAD_SHA"),
    inputsDir: path.join(required("RUNNER_TEMP"), "review-inputs"),
  };
}

function run(command: string[], quiet = false): string | null {
  const proc = Bun.spawnSync(command, { stdout: "pipe", stderr: quiet ? "ignore" : "inherit" });
  return proc.exitCode === 0 ? proc.stdout.toString() : null;
}

function gh(args: string[]): string {
  const out = run(["gh", ...args]);
  if (out === null) throw new Error(`\`gh ${args[0]} ${args[1]}\` failed`);
  return out;
}

// gh --paginate --jq '.[]' emits concatenated values, not one array.
function jsonValues(text: string): unknown[] {
  const values: unknown[] = [];
  let depth = 0;
  let start = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") {
      if (depth++ === 0) start = i;
    } else if (c === "}" || c === "]") {
      if (--depth === 0) values.push(JSON.parse(text.slice(start, i + 1)));
    }
  }
  return values;
}

const QUERY = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviews(first: 100) { nodes { author { login } state body } }
        reviewThreads(first: 100) {
          nodes { path line isResolved comments(first: 50) { nodes { author { login } body } } }
        }
      }
    }
  }`;

function fetchRaw(env: InputsEnv): RawInputs {
  const { repo, prNumber } = env;
  const pr = JSON.parse(gh(["pr", "view", prNumber, "--json", "body,author", "--jq", "."])) as RawInputs["pr"];
  const comments = jsonValues(gh(["api", "--paginate", `repos/${repo}/issues/${prNumber}/comments`, "--jq", ".[]"])) as RawInputs["comments"];
  const split = repo.indexOf("/");
  const graph = JSON.parse(
    gh([
      "api", "graphql",
      "-F", `owner=${repo.slice(0, split)}`,
      "-F", `name=${repo.slice(split + 1)}`,
      "-F", `number=${prNumber}`,
      "-f", `query=${QUERY}`,
      "--jq", ".data.repository.pullRequest",
    ]),
  ) as {
    reviews: { nodes: RawInputs["reviews"] };
    reviewThreads: { nodes: { path: string; line: number | null; isResolved: boolean; comments: { nodes: RawInputs["threads"][number]["comments"] } }[] };
  };

  // The link is read even from an omitted body; the issue it names passes the same author check.
  const number = /\b(?:closes|fixes|resolves) #(\d+)/i.exec(pr.body ?? "")?.[1];
  let ticket: RawInputs["ticket"] = null;
  if (number !== undefined) {
    const issue = run(["gh", "api", `repos/${repo}/issues/${number}`], true);
    ticket = { number: Number(number), issue: issue === null ? null : (JSON.parse(issue) as RawIssue) };
  }

  return {
    pr,
    comments,
    reviews: graph.reviews.nodes,
    threads: graph.reviewThreads.nodes.map((t) => ({ ...t, comments: t.comments.nodes })),
    ticket,
  };
}

function permissionOf(repo: string, login: string): string | null {
  const out = run(["gh", "api", `repos/${repo}/collaborators/${login}/permission`, "--jq", ".permission"], true);
  return out === null ? null : out.trim();
}

const orNone = (text: string, none: string) => (/[^ \t\n\v\f\r]/.test(text) ? text : `${none}\n`);

export function prefetchInputs(env: InputsEnv): void {
  mkdirSync(env.inputsDir, { recursive: true });
  const write = (name: string, text: string) => writeFileSync(path.join(env.inputsDir, name), text);

  const diff = run(["git", "diff", "--no-color", `origin/${env.baseRef}...${env.headSha}`]);
  if (diff === null) throw new Error("`git diff` failed");
  write("diff.patch", orNone(diff, "the pull request changes nothing"));

  const raw = fetchRaw(env);
  const writers = decideWriters(loginsOf(raw), (login) => permissionOf(env.repo, login));
  const inputs = writtenInputs(raw, writers);
  write("pr-body.md", orNone(inputs.prBody, "the pull request has no body"));
  write("ticket.md", inputs.ticket);
  write("comments.md", orNone(inputs.comments, "no comments"));
  write("review-threads.md", orNone(inputs.reviewThreads, "no reviews or review threads"));
}

if (import.meta.main) {
  try {
    prefetchInputs(readEnv());
  } catch (error) {
    console.error(`review-inputs: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
