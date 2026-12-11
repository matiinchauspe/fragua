// Package install writes the fábrica arriba into a target repo: the factory's
// skills, each task's code and its workflow, and the lock that records them.
package install

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/BurntSushi/toml"
)

// Conversational skills are never listed: the factory runs unattended, so they
// have no use there.
var taskSkills = map[string][]string{
	"review": {"yun-review-work"},
}

const sharedSkills = "_yun-shared"

type Options struct {
	Repo          string
	YunqueSource  string
	YunqueVersion string
	CheckName     string
	FraguaVersion string
	CrisolVersion string
	Assets        fs.FS
	In            io.Reader
	Out           io.Writer
}

var shaPattern = regexp.MustCompile(`^[0-9a-f]{7,40}$`)

// Run is all or nothing: a failure at any step leaves the repo, lock included,
// as it was.
func Run(o Options) error {
	if !shaPattern.MatchString(o.YunqueVersion) {
		return fmt.Errorf("--version %q is not a Yunque commit sha", o.YunqueVersion)
	}
	if info, err := os.Stat(o.Repo); err != nil || !info.IsDir() {
		return fmt.Errorf("--repo %q is not a directory", o.Repo)
	}
	needLink, err := checkDestinations(o.Repo)
	if err != nil {
		return err
	}
	if err := checkGates(o.Repo); err != nil {
		return err
	}
	tasks, err := listTasks(o.Assets)
	if err != nil {
		return err
	}
	checkName, err := resolveCheckName(o)
	if err != nil {
		return err
	}
	workflows := map[string][]byte{}
	for _, task := range tasks {
		rendered, err := renderWorkflow(o.Assets, task, checkName, o.CrisolVersion)
		if err != nil {
			return err
		}
		workflows[task] = rendered
	}

	yunque, sha, cleanup, err := fetchYunque(o.YunqueSource, o.YunqueVersion)
	if err != nil {
		return err
	}
	defer cleanup()

	skills := skillNames(tasks)
	for _, name := range append([]string{sharedSkills}, skills...) {
		if _, err := os.Stat(filepath.Join(yunque, "skills", name)); err != nil {
			return fmt.Errorf("yunque@%s has no skills/%s", sha, name)
		}
	}
	stage, err := os.MkdirTemp(o.Repo, ".fragua-stage-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(stage) }()

	var entries []entry
	for _, name := range append([]string{sharedSkills}, skills...) {
		src := filepath.Join(stage, "skills", name)
		if err := copyDisk(filepath.Join(yunque, "skills", name), src); err != nil {
			return err
		}
		entries = append(entries, entry{src, filepath.Join(o.Repo, ".agents", "skills", name)})
	}
	if needLink {
		src := filepath.Join(stage, "claude-skills")
		if err := os.Symlink(claudeSkillsTarget, src); err != nil {
			return err
		}
		entries = append(entries, entry{src, filepath.Join(o.Repo, ".claude", "skills")})
	}
	for _, task := range tasks {
		code := filepath.Join(stage, "tasks", task)
		if err := os.MkdirAll(code, 0o755); err != nil {
			return err
		}
		if err := copyTaskCode(o.Assets, path.Join("tasks", task), code); err != nil {
			return err
		}
		wf := filepath.Join(stage, "workflows", task+".yml")
		if err := writeFile(wf, workflows[task], 0o644); err != nil {
			return err
		}
		entries = append(entries,
			entry{code, filepath.Join(o.Repo, ".crisol", "agent-workflows", task)},
			entry{wf, filepath.Join(o.Repo, ".github", "workflows", "agent-"+task+".yml")})
	}
	lockSrc := filepath.Join(stage, "lock")
	if err := writeFile(lockSrc, []byte(renderLock(sha, o.FraguaVersion, skills, tasks)), 0o644); err != nil {
		return err
	}
	entries = append(entries, entry{lockSrc, filepath.Join(o.Repo, ".fragua", "lock")})

	if err := commit(entries, stage); err != nil {
		return err
	}
	_, _ = fmt.Fprintf(o.Out, "installed %s at yunque@%s into %s\n", strings.Join(tasks, ", "), sha, o.Repo)
	if !hasBunLockfile(o.Repo) {
		_, _ = fmt.Fprint(o.Out, noLockfileWarning)
	}
	_, _ = fmt.Fprint(o.Out, setupNeeded)
	return nil
}

const noLockfileWarning = `
warning: no bun.lock or bun.lockb in the repo. The review replays each fix in a
clean tree after "bun install --frozen-lockfile", which fails without a lockfile,
so a Run that does not converge keeps no fix. Commit a Bun lockfile to enable it.
`

const setupNeeded = `
Before the first run, the repo needs:
  - the GitHub App "fragua-bot", installed on it (the workflow looks it up by that slug)
  - secrets FACTORY_APP_ID and FACTORY_APP_PRIVATE_KEY, from that App
  - secret CLAUDE_CODE_OAUTH_TOKEN
  - the label agent:review (nothing else can create the label that starts a run)
`

func hasBunLockfile(repo string) bool {
	for _, name := range []string{"bun.lock", "bun.lockb"} {
		if _, err := os.Stat(filepath.Join(repo, name)); err == nil {
			return true
		}
	}
	return false
}

func skillNames(tasks []string) []string {
	seen := map[string]bool{}
	var names []string
	for _, task := range tasks {
		for _, s := range taskSkills[task] {
			if !seen[s] {
				seen[s] = true
				names = append(names, s)
			}
		}
	}
	sort.Strings(names)
	return names
}

func listTasks(assets fs.FS) ([]string, error) {
	entries, err := fs.ReadDir(assets, "tasks")
	if err != nil {
		return nil, err
	}
	var tasks []string
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if _, ok := taskSkills[e.Name()]; !ok {
			return nil, fmt.Errorf("task %q embeds no skill list; add it to taskSkills", e.Name())
		}
		tasks = append(tasks, e.Name())
	}
	return tasks, nil
}

func resolveCheckName(o Options) (string, error) {
	name := strings.TrimSpace(o.CheckName)
	if name == "" && o.In != nil {
		_, _ = fmt.Fprint(o.Out, "Name of the PR check run the review waits on, as the check-runs API reports it: the job's name: if it sets one, else its id, plus the matrix suffix (e.g. build or build (ubuntu-latest, 20)); not the \"Workflow / job\" name GitHub's checks list shows: ")
		line, err := bufio.NewReader(o.In).ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return "", err
		}
		name = strings.TrimSpace(line)
	}
	if name == "" {
		return "", errors.New("--check-name is required: the workflow refuses a PR whose check is red")
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return "", fmt.Errorf("--check-name %q contains a control character; give the job name on one line", name)
		}
	}
	for _, token := range []string{"@@", "${{"} {
		if strings.Contains(name, token) {
			return "", fmt.Errorf("--check-name %q contains %q, which the workflow template reserves; give the job name as the check-runs API reports it", name, token)
		}
	}
	if strings.Contains(name, " / ") {
		_, _ = fmt.Fprintf(o.Out, "warning: --check-name %q contains \" / \". If it is the \"Workflow / job\" name GitHub's checks list shows, give the job name alone; if the job is in a reusable workflow, \"caller / called\" is what the API reports and is right. The review lists the check runs it finds when the name matches none.\n", name)
	}
	return name, nil
}

var plainYAML = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9 _.-]*$`)
var yamlWords = map[string]bool{"true": true, "false": true, "null": true, "yes": true, "no": true, "on": true, "off": true}

// yamlScalar quotes anything YAML would misread (a colon, a leading #,
// on/off/yes); plain names stay bare.
func yamlScalar(s string) string {
	if plainYAML.MatchString(s) && !yamlWords[strings.ToLower(s)] {
		return s
	}
	quoted, _ := json.Marshal(s)
	return string(quoted)
}

func renderWorkflow(assets fs.FS, task, checkName, crisolVersion string) ([]byte, error) {
	tmpl, err := fs.ReadFile(assets, "workflows/"+task+".yml")
	if err != nil {
		return nil, fmt.Errorf("task %q has no workflow template: %w", task, err)
	}
	out := strings.NewReplacer(
		"@@CHECK_NAME@@", yamlScalar(checkName),
		"@@CRISOL_VERSION@@", crisolVersion,
	).Replace(string(tmpl))
	if strings.Contains(out, "@@") {
		return nil, fmt.Errorf("workflow template for %q has an unfilled placeholder", task)
	}
	return []byte(out), nil
}

func renderLock(sha, fraguaVersion string, skills, tasks []string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "yunque@%s\nfragua@%s\n", sha, fraguaVersion)
	for _, s := range skills {
		b.WriteString(s + "\n")
	}
	for _, t := range tasks {
		b.WriteString("task:" + t + "\n")
	}
	return b.String()
}

// Returns the full sha so the lock pins the exact commit even when the caller
// gave an abbreviation.
func fetchYunque(source, sha string) (dir, full string, cleanup func(), err error) {
	tmp, err := os.MkdirTemp("", "fragua-yunque-")
	if err != nil {
		return "", "", nil, err
	}
	cleanup = func() { _ = os.RemoveAll(tmp) }
	dir = filepath.Join(tmp, "yunque")
	git := func(args ...string) (string, error) {
		out, err := exec.Command("git", args...).CombinedOutput()
		if err != nil {
			return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), strings.TrimSpace(string(out)))
		}
		return strings.TrimSpace(string(out)), nil
	}
	if _, err := git("clone", "--quiet", "--no-checkout", source, dir); err != nil {
		cleanup()
		return "", "", nil, err
	}
	if _, err := git("-C", dir, "checkout", "--quiet", "--detach", sha); err != nil {
		cleanup()
		return "", "", nil, fmt.Errorf("yunque has no commit %s: %w", sha, err)
	}
	if full, err = git("-C", dir, "rev-parse", "HEAD"); err != nil {
		cleanup()
		return "", "", nil, err
	}
	return dir, full, cleanup, nil
}

const claudeSkillsTarget = "../.agents/skills"

// checkDestinations refuses before any write: a symlinked parent sends deletes
// and writes outside the repo, and a .claude/skills the repo owns would be
// hidden or deleted.
func checkDestinations(repo string) (needLink bool, err error) {
	for _, rel := range []string{".agents", ".agents/skills", ".claude", ".crisol", ".crisol/agent-workflows", ".fragua", ".github", ".github/workflows"} {
		p := filepath.Join(repo, rel)
		info, err := os.Lstat(p)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return false, fmt.Errorf("%s is a symlink; the install would write through it, so replace it with a real directory", p)
		}
	}
	link := filepath.Join(repo, ".claude", "skills")
	info, err := os.Lstat(link)
	if errors.Is(err, fs.ErrNotExist) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	if info.Mode()&os.ModeSymlink == 0 {
		return false, fmt.Errorf("%s exists and is not a symlink; move it so the vendored skills can be found", link)
	}
	if got, err := os.Readlink(link); err != nil || got != claudeSkillsTarget {
		return false, fmt.Errorf("%s is a symlink to %q, not %q; remove it so the vendored skills can be found", link, got, claudeSkillsTarget)
	}
	return false, nil
}

func checkGates(repo string) error {
	config := filepath.Join(repo, ".crisol", "config.toml")
	data, err := os.ReadFile(config)
	if errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("%s is missing: without Gates the review would push unverified fixes; declare the commands that prove a change in `gates = [...]`", config)
	}
	if err != nil {
		return err
	}
	var parsed struct {
		Gates []string `toml:"gates"`
	}
	if _, err := toml.Decode(string(data), &parsed); err != nil {
		return fmt.Errorf("%s: %w", config, err)
	}
	for _, gate := range parsed.Gates {
		if strings.TrimSpace(gate) != "" {
			return nil
		}
	}
	return fmt.Errorf("%s declares no Gate: without Gates the review would push unverified fixes; declare the commands that prove a change in `gates = [...]`", config)
}

type entry struct{ src, dst string }

// rename is a variable so a test can fail one step of the commit.
var rename = os.Rename

// The stage sits in the repo because rename cannot cross filesystems.
func commit(entries []entry, stage string) (err error) {
	var undo []func() error
	defer func() {
		if err == nil {
			return
		}
		for i := len(undo) - 1; i >= 0; i-- {
			if uerr := undo[i](); uerr != nil {
				err = errors.Join(err, fmt.Errorf("rollback: %w", uerr))
			}
		}
	}()
	for i, e := range entries {
		created, err := mkdirParents(filepath.Dir(e.dst))
		if created != "" {
			undo = append(undo, func() error { return os.RemoveAll(created) })
		}
		if err != nil {
			return err
		}
		if _, err := os.Lstat(e.dst); err == nil {
			parked := filepath.Join(stage, "previous", strconv.Itoa(i))
			if err := os.MkdirAll(filepath.Dir(parked), 0o755); err != nil {
				return err
			}
			if err := rename(e.dst, parked); err != nil {
				return err
			}
			undo = append(undo, func() error { return os.Rename(parked, e.dst) })
		}
		if err := rename(e.src, e.dst); err != nil {
			return err
		}
		undo = append(undo, func() error { return os.RemoveAll(e.dst) })
	}
	return nil
}

// mkdirParents returns the topmost directory it had to create, so a rollback
// removes what the install added and nothing else.
func mkdirParents(dir string) (created string, err error) {
	for p := dir; ; p = filepath.Dir(p) {
		if _, err := os.Lstat(p); err == nil || filepath.Dir(p) == p {
			break
		}
		created = p
	}
	return created, os.MkdirAll(dir, 0o755)
}

func writeFile(p string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	return os.WriteFile(p, data, mode)
}

// copyTaskCode skips *.test.ts: the tests exercise fragua's code and run in
// fragua's CI. In a repo with no Bun, a vendored test would fail a PR nobody
// there can fix.
func copyTaskCode(assets fs.FS, src, dst string) error {
	return fs.WalkDir(assets, src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(strings.TrimPrefix(p, src), "/")
		if d.IsDir() {
			if rel == "" {
				return nil
			}
			return os.MkdirAll(filepath.Join(dst, rel), 0o755)
		}
		if strings.HasSuffix(p, ".test.ts") {
			return nil
		}
		data, err := fs.ReadFile(assets, p)
		if err != nil {
			return err
		}
		// An embedded file reports a read-only mode, so scripts are marked by suffix.
		mode := os.FileMode(0o644)
		if strings.HasSuffix(p, ".sh") {
			mode = 0o755
		}
		return writeFile(filepath.Join(dst, rel), data, mode)
	})
}

func copyDisk(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return writeFile(target, data, info.Mode().Perm())
	})
}
