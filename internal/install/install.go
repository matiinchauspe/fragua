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
	"slices"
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

	yunque, sha, cleanup, err := fetchYunque(o.YunqueSource, o.YunqueVersion, "commit "+o.YunqueVersion)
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
	stage, err := newStage(o.Repo)
	if err != nil {
		return err
	}
	defer func() { _ = stage.discard() }()

	var entries []entry
	for _, name := range append([]string{sharedSkills}, skills...) {
		src := filepath.Join(stage.dir, "skills", name)
		if err := copyDisk(filepath.Join(yunque, "skills", name), src); err != nil {
			return err
		}
		entries = append(entries, entry{src, filepath.Join(o.Repo, ".agents", "skills", name), stage})
	}
	if needLink {
		src := filepath.Join(stage.dir, "claude-skills")
		if err := os.Symlink(claudeSkillsTarget, src); err != nil {
			return err
		}
		entries = append(entries, entry{src, filepath.Join(o.Repo, ".claude", "skills"), stage})
	}
	for _, task := range tasks {
		code := filepath.Join(stage.dir, "tasks", task)
		if err := os.MkdirAll(code, 0o755); err != nil {
			return err
		}
		if err := copyTaskCode(o.Assets, path.Join("tasks", task), code); err != nil {
			return err
		}
		wf := filepath.Join(stage.dir, "workflows", task+".yml")
		if err := writeFile(wf, workflows[task], 0o644); err != nil {
			return err
		}
		entries = append(entries,
			entry{code, filepath.Join(o.Repo, ".crisol", "agent-workflows", task), stage},
			entry{wf, filepath.Join(o.Repo, ".github", "workflows", "agent-"+task+".yml"), stage})
	}
	lockSrc := filepath.Join(stage.dir, "lock")
	if err := writeFile(lockSrc, []byte(renderLock(sha, o.FraguaVersion, skills, tasks)), 0o644); err != nil {
		return err
	}
	entries = append(entries, entry{lockSrc, filepath.Join(o.Repo, ".fragua", "lock"), stage})

	if err := commit(entries); err != nil {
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

// A git hook sets some of these, and they outweigh -C: inherited, they would make fragua write to the repo they name.
var repoVariables = []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"}

func gitCommand(args ...string) *exec.Cmd {
	cmd := exec.Command("git", args...)
	cmd.Env = slices.DeleteFunc(os.Environ(), func(variable string) bool {
		name, _, _ := strings.Cut(variable, "=")
		return slices.Contains(repoVariables, name)
	})
	return cmd
}

// full is what a lock pins: the caller may give a tag or an abbreviation.
func fetchYunque(source, rev, label string) (dir, full string, cleanup func(), err error) {
	tmp, err := os.MkdirTemp("", "fragua-yunque-")
	if err != nil {
		return "", "", nil, err
	}
	cleanup = func() { _ = os.RemoveAll(tmp) }
	dir = filepath.Join(tmp, "yunque")
	git := func(args ...string) (string, error) {
		out, err := gitCommand(args...).CombinedOutput()
		if err != nil {
			return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), strings.TrimSpace(string(out)))
		}
		return strings.TrimSpace(string(out)), nil
	}
	if _, err := git("clone", "--quiet", "--no-checkout", source, dir); err != nil {
		cleanup()
		return "", "", nil, err
	}
	if _, err := git("-C", dir, "checkout", "--quiet", "--detach", rev); err != nil {
		cleanup()
		return "", "", nil, fmt.Errorf("yunque has no %s: %w", label, err)
	}
	if full, err = git("-C", dir, "rev-parse", "HEAD"); err != nil {
		cleanup()
		return "", "", nil, err
	}
	return dir, full, cleanup, nil
}

const claudeSkillsTarget = "../.agents/skills"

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

// stage must be on dst's filesystem: commit moves by rename, which cannot cross them.
type entry struct {
	src, dst string
	stage    *stage
}

type stage struct {
	dir          string
	keepPrevious bool
}

const previousDir = "previous"

func newStage(root string) (*stage, error) {
	for {
		if info, err := os.Stat(root); err == nil && info.IsDir() || filepath.Dir(root) == root {
			dir, err := os.MkdirTemp(root, ".fragua-stage-")
			return &stage{dir: dir}, err
		}
		root = filepath.Dir(root)
	}
}

func (s *stage) discard() error {
	if !s.keepPrevious {
		return os.RemoveAll(s.dir)
	}
	staged, err := os.ReadDir(s.dir)
	for _, e := range staged {
		if e.Name() != previousDir {
			err = errors.Join(err, os.RemoveAll(filepath.Join(s.dir, e.Name())))
		}
	}
	return err
}

// rename is a variable so a test can fail the commit and its rollback.
var rename = os.Rename

func commit(entries []entry) (err error) {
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
		if e.src != "" {
			parent := filepath.Dir(e.dst)
			created := missingDirs(parent)
			undo = append(undo, func() error {
				_, err := removeEmpty(created)
				return err
			})
			if err := os.MkdirAll(parent, 0o755); err != nil {
				return err
			}
		}
		if _, err := os.Lstat(e.dst); err == nil {
			parked := filepath.Join(e.stage.dir, previousDir, strconv.Itoa(i))
			if err := os.MkdirAll(filepath.Dir(parked), 0o755); err != nil {
				return err
			}
			if err := rename(e.dst, parked); err != nil {
				return err
			}
			undo = append(undo, func() error {
				if err := rename(parked, e.dst); err != nil {
					e.stage.keepPrevious = true
					return fmt.Errorf("%s could not be put back: %w; its previous content is at %s, so move it back by hand", e.dst, err, parked)
				}
				return nil
			})
		}
		if e.src == "" {
			continue
		}
		if err := rename(e.src, e.dst); err != nil {
			return err
		}
		undo = append(undo, func() error { return os.RemoveAll(e.dst) })
	}
	return nil
}

// Deepest first: removeEmpty can only remove a parent once its child is gone.
func missingDirs(dir string) []string {
	var missing []string
	for p := dir; ; p = filepath.Dir(p) {
		if _, err := os.Lstat(p); err == nil || filepath.Dir(p) == p {
			return missing
		}
		missing = append(missing, p)
	}
}

// Whatever is still in a folder, the install did not write it.
func removeEmpty(dirs []string) (removed []string, err error) {
	for _, dir := range dirs {
		info, err := os.Lstat(dir)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return removed, err
		}
		if !info.IsDir() {
			continue
		}
		// ErrExist is how a folder that is not empty reports itself.
		if err := os.Remove(dir); errors.Is(err, fs.ErrExist) {
			continue
		} else if err != nil {
			return removed, err
		}
		removed = append(removed, dir)
	}
	return removed, nil
}

func writeFile(p string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	return os.WriteFile(p, data, mode)
}

// In a repo with no Bun, a vendored *.test.ts would fail a PR nobody there can fix.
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
		return writeFile(filepath.Join(dst, rel), data, 0o644)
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
		return copyFile(p, target, d)
	})
}

func copyFile(src, dst string, d fs.DirEntry) error {
	info, err := d.Info()
	if err != nil {
		return err
	}
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return writeFile(dst, data, info.Mode().Perm())
}
