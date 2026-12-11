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

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface Page<T> {
  nodes: T[];
  pageInfo?: PageInfo;
}

type RawComment = RawInputs["threads"][number]["comments"][number];
type ThreadNode = Omit<RawInputs["threads"][number], "comments"> & { id: string; comments: Page<RawComment> };

const PAGE_INFO = "pageInfo { hasNextPage endCursor }";
const REVIEWS = `reviews(first: 100, after: $after) { nodes { author { login } state body } ${PAGE_INFO} }`;
const COMMENTS = `nodes { author { login } body } ${PAGE_INFO}`;
const THREADS = `reviewThreads(first: 100, after: $after) {
  nodes { id path line isResolved comments(first: 50) { ${COMMENTS} } } ${PAGE_INFO}
}`;
const onPullRequest = (connections: string) => `
  query($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${connections} } }
  }`;
const FIRST_PAGES = onPullRequest(`${REVIEWS} ${THREADS}`);
const REVIEW_PAGE = onPullRequest(REVIEWS);
const THREAD_PAGE = onPullRequest(THREADS);
const COMMENT_PAGE = `
  query($id: ID!, $after: String) {
    node(id: $id) { ... on PullRequestReviewThread { comments(first: 100, after: $after) { ${COMMENTS} } } }
  }`;

function nextCursor(page: Page<unknown>): string | null {
  const info = page.pageInfo;
  if (info === undefined || !info.hasNextPage) return null;
  if (info.endCursor === null) throw new Error("a GraphQL page says more follow but gives no cursor");
  return info.endCursor;
}

// GitHub caps each connection at 100 nodes, so a long conversation spans pages; one left unread
// would have the agent judge the PR on part of it.
function readAll<T>(first: Page<T>, fetchAfter: (cursor: string) => Page<T>): T[] {
  const nodes = [...first.nodes];
  for (let cursor = nextCursor(first); cursor !== null; ) {
    const page = fetchAfter(cursor);
    nodes.push(...page.nodes);
    cursor = nextCursor(page);
  }
  return nodes;
}

function graphql<T>(query: string, variables: string[], jq: string): T {
  return JSON.parse(gh(["api", "graphql", ...variables, "-f", `query=${query}`, "--jq", jq])) as T;
}

function fetchConversation(repo: string, prNumber: string): Pick<RawInputs, "reviews" | "threads"> {
  const split = repo.indexOf("/");
  const pr = ["-F", `owner=${repo.slice(0, split)}`, "-F", `name=${repo.slice(split + 1)}`, "-F", `number=${prNumber}`];
  const prPage = <T>(query: string, after?: string) =>
    graphql<T>(query, after === undefined ? pr : [...pr, "-f", `after=${after}`], ".data.repository.pullRequest");

  const first = prPage<{ reviews: Page<RawInputs["reviews"][number]>; reviewThreads: Page<ThreadNode> }>(FIRST_PAGES);
  const reviews = readAll(first.reviews, (after) => prPage<{ reviews: Page<RawInputs["reviews"][number]> }>(REVIEW_PAGE, after).reviews);
  const threads = readAll(first.reviewThreads, (after) => prPage<{ reviewThreads: Page<ThreadNode> }>(THREAD_PAGE, after).reviewThreads);

  return {
    reviews,
    threads: threads.map(({ id, comments, ...thread }) => ({
      ...thread,
      comments: readAll(comments, (after) => graphql<{ comments: Page<RawComment> }>(COMMENT_PAGE, ["-f", `id=${id}`, "-f", `after=${after}`], ".data.node").comments),
    })),
  };
}

function fetchRaw(env: InputsEnv): RawInputs {
  const { repo, prNumber } = env;
  const pr = JSON.parse(gh(["pr", "view", prNumber, "--json", "body,author", "--jq", "."])) as RawInputs["pr"];
  const comments = jsonValues(gh(["api", "--paginate", `repos/${repo}/issues/${prNumber}/comments`, "--jq", ".[]"])) as RawInputs["comments"];
  const conversation = fetchConversation(repo, prNumber);

  // The link is read even from an omitted body; the issue it names passes the same author check.
  const number = /\b(?:closes|fixes|resolves) #(\d+)/i.exec(pr.body ?? "")?.[1];
  let ticket: RawInputs["ticket"] = null;
  if (number !== undefined) {
    const issue = run(["gh", "api", `repos/${repo}/issues/${number}`], true);
    ticket = { number: Number(number), issue: issue === null ? null : (JSON.parse(issue) as RawIssue) };
  }

  return { pr, comments, ...conversation, ticket };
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
