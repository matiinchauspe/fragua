import { describe, expect, test } from "bun:test";
import type { Finding } from "./findings";
import { MAX_TEXT, buildReviewRequest, parseReviewRequest, readYunqueSha, reviewBody } from "./review-request";

const SHA = "b609606a2373e5ff2b2334ba45a64a7405370c78";
const stamp = { agent: "claude-code", model: "opus", yunqueSha: SHA };

const finding = (over: Partial<Finding> = {}): Finding => ({
  path: "src/a.ts",
  line: 7,
  body: "Off by one.",
  severity: "WARNING real",
  standing: "confirmed",
  ...over,
});

describe("readYunqueSha", () => {
  test("reads the pinned sha from .fragua/lock", () => {
    expect(readYunqueSha(`yunque@${SHA}\nyun-review-work\n`)).toBe(SHA);
  });

  test("a lock without a yunque@<sha> line is an error", () => {
    expect(() => readYunqueSha("yun-review-work\n")).toThrow(".fragua/lock");
  });
});

describe("reviewBody", () => {
  test("opens with the verdict and the stamp, then the summary", () => {
    const body = reviewBody({ verdict: "APPROVED", summary: "Looks right.", dropped: [], stamp });
    expect(body).toBe(`**APPROVED** · \`claude-code / opus / yunque@${SHA}\`\n\nLooks right.`);
  });

  test("names a verdict mismatch", () => {
    const body = reviewBody({ verdict: "ESCALATED", summary: "s", mismatch: "The agent said APPROVED but…", dropped: [], stamp });
    expect(body).toContain("\n\n> The agent said APPROVED but…");
  });

  test("lists every dropped finding with where it pointed", () => {
    const body = reviewBody({
      verdict: "ESCALATED",
      summary: "s",
      dropped: [finding(), finding({ path: "README.md", line: 1, severity: "CRITICAL", standing: "decision", body: "Pick A or B." })],
      stamp,
    });
    expect(body).toContain("Findings off the diff");
    expect(body).toContain("- `src/a.ts:7` · WARNING real · confirmed — Off by one.");
    expect(body).toContain("- `README.md:1` · CRITICAL · needs a person's decision — Pick A or B.");
  });
});

describe("buildReviewRequest", () => {
  test("is a COMMENT review on the commit, with one right-side comment per inline finding", () => {
    const request = buildReviewRequest({ commitId: "abc", body: "B", inline: [finding()] });
    expect(request).toEqual({
      commit_id: "abc",
      event: "COMMENT",
      body: "B",
      comments: [{ path: "src/a.ts", line: 7, side: "RIGHT", body: "**WARNING real** · confirmed\n\nOff by one." }],
    });
  });
});

describe("parseReviewRequest", () => {
  const valid = () => buildReviewRequest({ commitId: "abc", body: "B", inline: [finding()] });

  test("a valid request parses as it is", () => {
    expect(parseReviewRequest(valid())).toEqual({ request: valid() });
  });

  test.each([["APPROVE"], ["REQUEST_CHANGES"], [undefined], [7]])("an event of %p is posted as COMMENT", (event) => {
    expect(parseReviewRequest({ ...valid(), event })).toEqual({ request: valid() });
  });

  test("fields the review request does not define are dropped, on the request and on each comment", () => {
    const [comment] = valid().comments;
    const parsed = parseReviewRequest({ ...valid(), comments: [{ ...comment, start_line: 1, in_reply_to: 3 }], draft: true, approve: 1 });
    expect(parsed).toEqual({ request: valid() });
  });

  test.each([
    ["not an object", "COMMENT"],
    ["an array", []],
    ["null", null],
    ["missing its commit", { body: "B", comments: [] }],
    ["an empty commit", { commit_id: "", body: "B", comments: [] }],
    ["a body that is not text", { commit_id: "abc", body: 3, comments: [] }],
    ["comments that are not a list", { commit_id: "abc", body: "B", comments: {} }],
    ["a comment that is not an object", { commit_id: "abc", body: "B", comments: ["x"] }],
    ["a comment with no path", { commit_id: "abc", body: "B", comments: [{ line: 1, side: "RIGHT", body: "c" }] }],
    ["a comment on line 0", { commit_id: "abc", body: "B", comments: [{ path: "a", line: 0, side: "RIGHT", body: "c" }] }],
    ["a comment on a fractional line", { commit_id: "abc", body: "B", comments: [{ path: "a", line: 1.5, side: "RIGHT", body: "c" }] }],
    ["a comment on the left side", { commit_id: "abc", body: "B", comments: [{ path: "a", line: 1, side: "LEFT", body: "c" }] }],
    ["a comment with no body", { commit_id: "abc", body: "B", comments: [{ path: "a", line: 1, side: "RIGHT" }] }],
  ])("a request that is %s does not parse", (_, raw) => {
    const parsed = parseReviewRequest(raw);
    expect("reason" in parsed && parsed.reason).toStartWith("the Outcome's review request is not a review request:");
  });

  test("a body at the bound parses; one over it does not", () => {
    expect(parseReviewRequest({ ...valid(), body: "x".repeat(MAX_TEXT) })).toHaveProperty("request");
    expect(parseReviewRequest({ ...valid(), body: "x".repeat(MAX_TEXT + 1) })).toEqual({
      reason: `the review body is ${MAX_TEXT + 1} characters, over the ${MAX_TEXT} GitHub takes; no review was posted`,
    });
  });

  test("a comment over the bound does not parse, and names which one", () => {
    const [comment] = valid().comments;
    const long = { ...comment!, body: "x".repeat(MAX_TEXT + 1) };
    expect(parseReviewRequest({ ...valid(), comments: [comment, long] })).toEqual({
      reason: `review comment 2 is ${MAX_TEXT + 1} characters, over the ${MAX_TEXT} GitHub takes; no review was posted`,
    });
  });
});
