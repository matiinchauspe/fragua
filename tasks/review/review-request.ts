import type { Finding, Standing, Verdict } from "./findings";

export interface Stamp {
  agent: string;
  model: string;
  yunqueSha: string;
}

export interface ReviewRequest {
  commit_id: string;
  /** Never APPROVE: a bot approval must not count toward a merge rule. */
  event: "COMMENT";
  body: string;
  comments: { path: string; line: number; side: "RIGHT"; body: string }[];
}

// GitHub's limit on a review's body and on each comment's.
export const MAX_TEXT = 65_536;

type Comment = ReviewRequest["comments"][number];
type Parsed = { request: ReviewRequest } | { reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const overBound = (what: string, text: string) =>
  `${what} is ${text.length} characters, over the ${MAX_TEXT} GitHub takes; no review was posted`;

const notARequest = (why: string) => `the Outcome's review request is not a review request: ${why}`;

/** The job that wrote the Outcome ran the PR's code, so the type above proves nothing about what it holds. */
export function parseReviewRequest(raw: unknown): Parsed {
  if (!isRecord(raw)) return { reason: notARequest("it is not an object") };
  const { commit_id, body, comments } = raw;
  if (typeof commit_id !== "string" || commit_id === "") return { reason: notARequest("it names no commit") };
  if (typeof body !== "string") return { reason: notARequest("its body is not text") };
  if (!Array.isArray(comments)) return { reason: notARequest("its comments are not a list") };

  const parsed: Comment[] = [];
  for (const [index, comment] of comments.entries()) {
    const n = index + 1;
    if (!isRecord(comment)) return { reason: notARequest(`comment ${n} is not an object`) };
    const { path, line, side, body: text } = comment;
    if (typeof path !== "string" || path === "") return { reason: notARequest(`comment ${n} names no path`) };
    if (typeof line !== "number" || !Number.isInteger(line) || line < 1) return { reason: notARequest(`comment ${n} names no line`) };
    if (side !== "RIGHT") return { reason: notARequest(`comment ${n} is not on the right side`) };
    if (typeof text !== "string") return { reason: notARequest(`comment ${n} has no body`) };
    if (text.length > MAX_TEXT) return { reason: overBound(`review comment ${n}`, text) };
    parsed.push({ path, line, side, body: text });
  }
  if (body.length > MAX_TEXT) return { reason: overBound("the review body", body) };

  return { request: { commit_id, event: "COMMENT", body, comments: parsed } };
}

const LOCK_PIN = /^yunque@([0-9a-f]{7,40})$/m;

export function readYunqueSha(lock: string): string {
  const pin = LOCK_PIN.exec(lock);
  if (!pin) throw new Error(".fragua/lock has no yunque@<sha> line");
  return pin[1]!;
}

function standingLabel(standing: Standing): string {
  return standing === "decision" ? "needs a person's decision" : standing;
}

export function reviewBody(input: {
  verdict: Verdict;
  summary: string;
  mismatch?: string;
  dropped: Finding[];
  stamp: Stamp;
}): string {
  const { agent, model, yunqueSha } = input.stamp;
  const sections = [`**${input.verdict}** · \`${agent} / ${model} / yunque@${yunqueSha}\``];
  if (input.summary.trim() !== "") sections.push(input.summary.trim());
  if (input.mismatch !== undefined) sections.push(`> ${input.mismatch}`);
  if (input.dropped.length > 0) {
    const items = input.dropped.map(
      (f) => `- \`${f.path}:${f.line}\` · ${f.severity} · ${standingLabel(f.standing)} — ${f.body}`,
    );
    sections.push(["### Findings off the diff", "", ...items].join("\n"));
  }
  return sections.join("\n\n");
}

export function buildReviewRequest(input: { commitId: string; body: string; inline: Finding[] }): ReviewRequest {
  return {
    commit_id: input.commitId,
    event: "COMMENT",
    body: input.body,
    comments: input.inline.map((f) => ({
      path: f.path,
      line: f.line,
      side: "RIGHT",
      body: `**${f.severity}** · ${standingLabel(f.standing)}\n\n${f.body}`,
    })),
  };
}
