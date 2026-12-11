// The agent step has no GitHub token and shares a VM with the App key, so it reads only text from
// authors with write access (write, maintain or admin), who could already push a workflow that
// reads the key. author_association is not that line: a read-only org member is a MEMBER.

interface Account {
  login: string;
}

export interface RawIssue {
  title: string | null;
  body: string | null;
  user: Account | null;
}

export interface RawInputs {
  pr: { body: string | null; author: Account | null };
  comments: { user: Account | null; body: string | null }[];
  reviews: { author: Account | null; state: string; body: string | null }[];
  threads: {
    path: string;
    line: number | null;
    isResolved: boolean;
    comments: { author: Account | null; body: string | null }[];
  }[];
  ticket: { number: number; issue: RawIssue | null } | null;
}

export interface WrittenInputs {
  prBody: string;
  ticket: string;
  comments: string;
  reviewThreads: string;
}

const WRITE_ACCESS = new Set(["write", "maintain", "admin"]);

// Keeps a login from altering the permission URL path; bot logins like x[bot] are therefore skipped.
const SAFE_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

export function loginsOf(raw: RawInputs): string[] {
  const found = [
    raw.pr.author?.login,
    ...raw.comments.map((c) => c.user?.login),
    ...raw.reviews.map((r) => r.author?.login),
    ...raw.threads.flatMap((t) => t.comments.map((c) => c.author?.login)),
    raw.ticket?.issue?.user?.login,
  ];
  return [...new Set(found.filter((login): login is string => login !== undefined && login !== null))];
}

export function decideWriters(logins: Iterable<string>, permissionOf: (login: string) => string | null): Set<string> {
  const writers = new Set<string>();
  for (const login of logins) {
    if (!SAFE_LOGIN.test(login)) continue;
    const permission = permissionOf(login);
    if (permission !== null && WRITE_ACCESS.has(permission)) writers.add(login);
  }
  return writers;
}

export function writtenInputs(raw: RawInputs, writers: ReadonlySet<string>): WrittenInputs {
  const writes = (account: Account | null | undefined) => account !== null && account !== undefined && writers.has(account.login);

  const prBody = writes(raw.pr.author)
    ? `${raw.pr.body ?? ""}\n`
    : "the pull request body omitted: its author does not have write access\n";

  const comments = raw.comments
    .filter((c) => writes(c.user))
    .map((c) => `### ${c.user!.login}\n\n${c.body}\n\n`)
    .join("");

  const reviews = raw.reviews
    .filter((r) => r.body !== "" && writes(r.author))
    .map((r) => `### Review by ${r.author!.login} (${r.state})\n\n${r.body}\n`);
  const threads = raw.threads.flatMap((t) => {
    const kept = t.comments.filter((c) => writes(c.author));
    if (kept.length === 0) return [];
    const where = `${t.path}:${t.line ?? "outdated"}${t.isResolved ? " (resolved)" : ""}`;
    return [`### Thread on ${where}\n\n${kept.map((c) => `**${c.author!.login}**: ${c.body}`).join("\n\n")}\n`];
  });

  return { prBody, ticket: ticketText(raw.ticket, writes), comments, reviewThreads: `${[...reviews, ...threads].join("\n")}\n` };
}

function ticketText(ticket: RawInputs["ticket"], writes: (account: Account | null | undefined) => boolean): string {
  if (ticket === null) return "no spec available\n";
  if (ticket.issue === null) return `ticket #${ticket.number} could not be read; no spec available\n`;
  if (!writes(ticket.issue.user)) {
    return `ticket #${ticket.number} omitted: opened by an author without write access; judge the change against the PR body\n`;
  }
  return `# ${ticket.issue.title}\n\n${ticket.issue.body ?? ""}\n`;
}
