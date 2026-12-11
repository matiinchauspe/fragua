const ATTEMPTS = 3;

export class GhFailed extends Error {}

// gh exits 1 for every API error, so its stderr is all that tells a passing outage from a real one.
function transient(stderr: string): boolean {
  return /HTTP (5\d\d|429)\b|rate limit|error connecting to|dial tcp|connection (reset|refused)|i\/o timeout|TLS handshake timeout|unexpected EOF/i.test(stderr);
}

const now = () => Math.floor(Date.now() / 1000);

export interface Retry {
  call: string;
  backoffSeconds: number;
  deadline?: number;
  /** Tells apart calls that share a `call`, like every `gh api graphql`. */
  reading?: string;
}

export function ghRetrying(args: string[], retry: Retry): string {
  for (let attempt = 1; ; attempt++) {
    const proc = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
    const stderr = proc.stderr.toString();
    process.stderr.write(stderr);
    if (proc.exitCode === 0) return proc.stdout.toString();
    const wait = retry.backoffSeconds * 2 ** (attempt - 1);
    if (!transient(stderr) || attempt === ATTEMPTS || now() + wait > (retry.deadline ?? Infinity)) {
      const times = attempt > 1 ? ` ${attempt} times in a row` : "";
      const reading = retry.reading === undefined ? "" : ` reading ${retry.reading}`;
      throw new GhFailed(`\`${retry.call}\` failed${times}${reading}`);
    }
    Bun.sleepSync(wait * 1000);
  }
}
