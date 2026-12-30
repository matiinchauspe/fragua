<p align="center">
  <img src="assets/banner.png" alt="La Fragua" width="640">
</p>

**You steer. The agent forges.** `fragua` installs Yunque's agent skills on your machine, and La
Fragua's software factory into a repository: you label a pull request, and an agent reviews it and
fixes what it can on GitHub Actions, with your machine off.

> [!IMPORTANT]
> As of 2026-12-30: `v0.1.0` is the first release, and an early one. `fragua install` puts Yunque on
> your machine and `fragua uninstall` takes it off, `fragua install --repo` installs the review
> factory into a repo, and the Go and task tests pass. Not built yet: an update command for `fragua`
> itself, and the TUI that will drive the installer. Not fit for production.

```text
$ fragua install --repo ../tenaza --version b609606… --check-name "Test and typecheck"
installed review at yunque@b609606… into ../tenaza

Before the first run, the repo needs:
  - the GitHub App "fragua-bot", installed on it (the workflow looks it up by that slug)
  - secrets FACTORY_APP_ID and FACTORY_APP_PRIVATE_KEY, from that App
  - secret CLAUDE_CODE_OAUTH_TOKEN
  - the label agent:review (nothing else can create the label that starts a run)
```

## Get `fragua`

On macOS or Linux, arm64 or amd64, paste this in a terminal:

```bash
(
  set -e
  release=https://github.com/matiinchauspe/fragua/releases/latest/download
  asset="fragua-$(uname -s | tr A-Z a-z)-$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')"
  cd "$(mktemp -d)"
  curl -fsSL -O "$release/$asset" -O "$release/checksums.txt"
  shasum -a 256 --ignore-missing -c checksums.txt
  chmod +x "$asset"
  mkdir -p ~/.local/bin
  mv "$asset" ~/.local/bin/fragua
)
```

It downloads the latest release, checks it against that release's checksums, and puts it in
`~/.local/bin`. If your terminal then answers `command not found: fragua`, that folder is not on your
`PATH`: add `export PATH="$HOME/.local/bin:$PATH"` to your shell's startup file (`~/.zshrc` on macOS)
and open a new terminal.

Download it this way and not with a browser: the binary is not notarized by Apple, so macOS may block
a copy the browser saved. `fragua` also needs `git`. It does not update itself: to move to a newer
release, paste the same commands again.

## Put the factory into a repo

1. **Get `fragua`**, as above.

2. **Declare the repo's Gates.** The target repo needs `.crisol/config.toml` with
   `gates = [...]`: the commands that prove a change. Without them `install` refuses, because the
   review would push fixes nothing verified.

3. **Install.**

   ```bash
   fragua install --repo ../my-repo --version <yunque-sha> --check-name "<job name>"
   ```

   - `--version` is the Yunque commit the skills are vendored from.
   - `--check-name` is the repo's required pull-request check, the way the check-runs API names
     it: the job's `name:`, else its id, plus any matrix suffix (`build (ubuntu-latest, 20)`).
     It is not the "Workflow / job" label in GitHub's checks list. `fragua` asks for it when you
     leave it out.

4. **Set up the repo on GitHub**, with what `install` prints: install the `fragua-bot` App, add
   the `FACTORY_APP_ID`, `FACTORY_APP_PRIVATE_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` secrets, and
   create the `agent:review` label.

5. **Commit what `install` wrote, and merge it.** The run takes its task code from the pull
   request's base branch, so it refuses until the install is on that branch.

6. **Add `agent:review` to a pull request.**

## Install Yunque on your machine

With `fragua` on your machine, as above:

```bash
fragua install
```

This installs the highest version [Yunque](https://github.com/matiinchauspe/yunque) has published.
To pick another, pass `--version` with a `vX.Y.Z` tag or a commit of Yunque, `v0.1.0` or later.

That writes:

- Yunque's skills, in `~/.claude/skills`;
- its usage rules, in a marked block of `~/.claude/CLAUDE.md`, and in `~/.cursor/rules/yunque.mdc`
  if you have a `~/.cursor`;
- a lock of what it installed, in `~/.yun/.fragua/lock`, or in `$YUN_HOME/.fragua/lock` if you set
  `YUN_HOME`.

Keep `YUN_HOME` the same every time you run `fragua`: with another value it does not find the lock,
and `uninstall` says that nothing is installed.

It stops, with nothing changed, if a skill folder or a `yunque.mdc` it would write is already there
and `fragua` did not install it.

To change version, newer or older, run `fragua install` again. It replaces the installed skills,
deletes those the new version no longer ships, and rewrites only its own block of `CLAUDE.md`. On the
version you already have, it restores a skill you deleted.

To take Yunque off your machine:

```bash
fragua uninstall
```

This removes what the install wrote, and lists it. The rest of `CLAUDE.md`, your own skills and
everything else in `~/.yun`, or in `$YUN_HOME`, stay.

If you edited an installed skill or the usage rules, both commands first copy your version to
`~/.yun/.fragua/edited/<version>/`, or the same path under `$YUN_HOME`, and print where it is. Your
edit is not merged into the version you install, and `fragua` never deletes or overwrites a copy.

### Develop Yunque with `--dev`

Give `--dev` your Yunque checkout, and each installed skill becomes a link into it, so an edit there
is what your next session loads, in every project:

```bash
fragua install --dev ../yunque
```

Run it again after you add or remove a skill, or change the usage rules in the checkout's
`AGENTS.md`, which are copied, not linked.

To leave `--dev`, install a version as above, or uninstall. Neither changes your checkout. If you
delete the linked folder, the skills stop loading until you install a version as above, or link
another checkout with `--dev`.

## What the factory does

`fragua install --repo` writes the task's code and its workflow together, and never touches the
repo's `package.json` or `tsconfig.json`:

```text
<repo>/
├─ .agents/skills/                  Yunque's yun-review-work + _yun-shared, at --version
├─ .claude/skills -> .agents/skills
├─ .crisol/agent-workflows/review/  the task's code (its tests stay in this repo)
├─ .github/workflows/agent-review.yml
└─ .fragua/lock                     the Yunque sha, the fragua version, the skills and the tasks
```

When `agent:review` is added, the workflow:

- waits for the `--check-name` check to pass at the pull request's head;
- hands the agent only text written by people with write access to the repo;
- runs Crisol on the runner, with Yunque's `yun-review-work` as the method;
- pushes the agent's fixes with a lease, so a push of yours made meanwhile wins;
- posts a review whose verdict is **APPROVED** or **ESCALATED**, and asks for a human on ESCALATED.

The agent's step has no GitHub token in its environment, and nothing merges automatically.

A Review runs as three jobs, each on a runner of its own. `start` swaps the labels and records the
branch's head, `review` runs the pull request's code and the agent, and `publish` pushes the fixes
and posts the review. Only `start` and `publish` hold the GitHub App's key, and neither runs code
from the pull request. `publish` reads what `review` hands it as untrusted: it takes the head from
`start`, and refuses commits that fail `git bundle verify` or do not descend from that head. The
`review` job can also write the run's artifacts and Actions cache entries, so `publish` restores
nothing from them except the Outcome, which it reads as untrusted. Every re-run of a Review is
refused, from Actions' "Re-run all jobs" or "Re-run failed jobs" alike: it would reuse the first
attempt's head and Outcome, so `review` does not run again and `publish` blocks. To retry, re-add
`agent:review`.

What remains is inside the `review` job. The agent starts without the checkout's own
`.claude/settings*.json` and `.mcp.json`. Crisol hands the Claude token only to `claude`, but
`review.ts` and `crisol` still carry it in their environment, and every step of the job runs as one
user on one machine. So any code that runs there can take the Claude token from
`/proc/<pid>/environ`, or rewrite the settings the next agent turn loads. That code includes an
install script the pull request allows, a Gate, or the agent's own tools. It can also choose the
commits `publish` pushes, so the pull request can receive malicious commits; they land on its own
branch, where a human sees them before merging. This is accepted only while the factory runs
same-repo pull requests labelled by someone with triage rights. That label does not stop a poisoned
dependency.

The binary embeds the task code, the workflow template and the pinned Crisol version. The runner
downloads that Crisol release and checks it against `checksums-linux.txt`. A repo moves to a new
version only when you run `install` again.

## The family

La Fragua groups the tools `fragua` installs:

- [Yunque](https://github.com/matiinchauspe/yunque), the agent skills that shape the work;
- [Crisol](https://github.com/matiinchauspe/crisol), which runs one task in isolation and returns
  one branch;
- [Tenaza](https://github.com/matiinchauspe/tenaza), which supervises your agent sessions live.

## Development

You need Go 1.24 and [Bun](https://bun.sh).

```bash
go build -o fragua ./cmd/fragua
go test ./...
bun test tasks
```

CI runs both suites on every pull request. Pushing a `v*` tag builds `fragua` for macOS and Linux on
arm64 and amd64, and publishes a release only if both suites pass.

## Contributing

This repo does not accept outside contributions yet.

## License

[MIT](LICENSE)
