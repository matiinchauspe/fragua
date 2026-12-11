package install

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/matiinchauspe/fragua"
)

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@t"}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %s", args, out)
	}
	return strings.TrimSpace(string(out))
}

func write(t *testing.T, p, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func yunqueFixture(t *testing.T) (dir, sha string) {
	t.Helper()
	dir = t.TempDir()
	git(t, dir, "init", "-q")
	write(t, filepath.Join(dir, "skills/yun-review-work/SKILL.md"), "review method")
	write(t, filepath.Join(dir, "skills/_yun-shared/memory-convention.md"), "memory")
	write(t, filepath.Join(dir, "skills/yun-grill-plan/SKILL.md"), "conversational")
	git(t, dir, "add", ".")
	git(t, dir, "commit", "-qm", "init")
	return dir, git(t, dir, "rev-parse", "HEAD")
}

func targetRepo(t *testing.T) string {
	t.Helper()
	repo := t.TempDir()
	write(t, filepath.Join(repo, "package.json"), `{"name":"target"}`)
	write(t, filepath.Join(repo, "tsconfig.json"), `{"compilerOptions":{}}`)
	write(t, filepath.Join(repo, ".crisol/config.toml"), "gates = [\"bun run test\"]\n")
	write(t, filepath.Join(repo, "bun.lock"), "")
	return repo
}

func opts(repo, yunque, sha string) Options {
	return Options{
		Repo: repo, YunqueSource: yunque, YunqueVersion: sha, CheckName: "Test and typecheck",
		FraguaVersion: "v9.9.9", CrisolVersion: fragua.CrisolVersion, Assets: fragua.Assets,
		Out: &bytes.Buffer{},
	}
}

func assertNothingWritten(t *testing.T, repo string) {
	t.Helper()
	for _, rel := range []string{".agents", ".claude", ".crisol/agent-workflows", ".github", ".fragua"} {
		if _, err := os.Lstat(filepath.Join(repo, rel)); err == nil {
			t.Errorf("%s was written", rel)
		}
	}
	if stray, _ := filepath.Glob(filepath.Join(repo, ".fragua-stage-*")); len(stray) != 0 {
		t.Errorf("staging left behind: %v", stray)
	}
}

func snapshot(t *testing.T, root string) map[string]string {
	t.Helper()
	got := map[string]string{}
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		info, err := os.Lstat(p)
		if err != nil {
			return err
		}
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			target, _ := os.Readlink(p)
			got[rel] = "-> " + target
		case d.IsDir():
			got[rel] = "dir"
		default:
			got[rel] = read(t, p) + fmt.Sprintf(" %v", info.Mode().Perm())
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func TestInstallVendorsSkillsTasksWorkflowAndLock(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	if err := Run(opts(repo, yunque, sha)); err != nil {
		t.Fatal(err)
	}

	if got := read(t, filepath.Join(repo, ".agents/skills/yun-review-work/SKILL.md")); got != "review method" {
		t.Errorf("review skill = %q", got)
	}
	if got := read(t, filepath.Join(repo, ".agents/skills/_yun-shared/memory-convention.md")); got != "memory" {
		t.Errorf("shared contract = %q", got)
	}
	if _, err := os.Stat(filepath.Join(repo, ".agents/skills/yun-grill-plan")); err == nil {
		t.Error("a conversational skill was vendored")
	}

	target, err := os.Readlink(filepath.Join(repo, ".claude/skills"))
	if err != nil || target != "../.agents/skills" {
		t.Errorf(".claude/skills -> %q, %v", target, err)
	}
	if got := read(t, filepath.Join(repo, ".claude/skills/yun-review-work/SKILL.md")); got != "review method" {
		t.Errorf("skill not reachable through the symlink: %q", got)
	}

	taskDir := filepath.Join(repo, ".crisol/agent-workflows/review")
	for _, f := range []string{"review.ts", "check-poll.ts", "review-inputs.ts", "writers.ts", "prompt.md", "push-fixes.sh"} {
		if _, err := os.Stat(filepath.Join(taskDir, f)); err != nil {
			t.Errorf("task code %s missing: %v", f, err)
		}
	}
	tests, _ := filepath.Glob(filepath.Join(taskDir, "*.test.ts"))
	if len(tests) != 0 {
		t.Errorf("tests were vendored: %v", tests)
	}
	if info, _ := os.Stat(filepath.Join(taskDir, "push-fixes.sh")); info.Mode().Perm()&0o100 == 0 {
		t.Error("push-fixes.sh is not executable")
	}

	wf := read(t, filepath.Join(repo, ".github/workflows/agent-review.yml"))
	if !strings.Contains(wf, "\n      CHECK_NAME: Test and typecheck\n") {
		t.Error("CHECK_NAME not filled")
	}
	if !strings.Contains(wf, "CRISOL_VERSION: "+fragua.CrisolVersion) || !strings.Contains(wf, "checksums-linux.txt") {
		t.Error("workflow does not download the pinned Crisol release and verify it")
	}
	for _, built := range []string{"build:linux", "crisol-src", "CRISOL_SHA", "bun install"} {
		if strings.Contains(wf, built) {
			t.Errorf("workflow builds Crisol from source (%q)", built)
		}
	}
	if strings.Contains(wf, "@@") {
		t.Error("placeholder left in the workflow")
	}

	want := "yunque@" + sha + "\nfragua@v9.9.9\nyun-review-work\ntask:review\n"
	if got := read(t, filepath.Join(repo, ".fragua/lock")); got != want {
		t.Errorf("lock = %q, want %q", got, want)
	}
}

func TestInstallLeavesTestAndTypeConfigUntouched(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	if err := Run(opts(repo, yunque, sha)); err != nil {
		t.Fatal(err)
	}
	if got := read(t, filepath.Join(repo, "package.json")); got != `{"name":"target"}` {
		t.Errorf("package.json changed: %q", got)
	}
	if got := read(t, filepath.Join(repo, "tsconfig.json")); got != `{"compilerOptions":{}}` {
		t.Errorf("tsconfig.json changed: %q", got)
	}
}

func TestReinstallRemovesAFileTheTaskNoLongerHas(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	write(t, filepath.Join(repo, ".crisol/agent-workflows/review/old.test.ts"), "stale")
	write(t, filepath.Join(repo, ".agents/skills/yun-review-work/gone.md"), "stale")
	if err := Run(opts(repo, yunque, sha)); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{".crisol/agent-workflows/review/old.test.ts", ".agents/skills/yun-review-work/gone.md"} {
		if _, err := os.Stat(filepath.Join(repo, f)); err == nil {
			t.Errorf("%s survived the install", f)
		}
	}
	if err := Run(opts(repo, yunque, sha)); err != nil {
		t.Fatalf("second install: %v", err)
	}
}

func TestMissingCheckNameIsAskedFor(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	o := opts(repo, yunque, sha)
	o.CheckName = ""
	o.In = strings.NewReader("build\n")
	if err := Run(o); err != nil {
		t.Fatal(err)
	}
	if wf := read(t, filepath.Join(repo, ".github/workflows/agent-review.yml")); !strings.Contains(wf, "\n      CHECK_NAME: build\n") {
		t.Error("asked name not written")
	}
}

func TestMissingCheckNameWithNoAnswerFailsBeforeWriting(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	o := opts(repo, yunque, sha)
	o.CheckName = ""
	o.In = strings.NewReader("")
	if err := Run(o); err == nil {
		t.Fatal("expected an error")
	}
	assertNothingWritten(t, repo)
}

func TestCheckNameThatCannotBeAJobNameIsRefusedBeforeWriting(t *testing.T) {
	cases := map[string]string{
		"a\x00b":            "control character",
		"two\nlines":        "control character",
		"tab\there":         "control character",
		"x@@CRISOL@@":       "@@",
		"${{ github.sha }}": "${{",
	}
	for name, want := range cases {
		yunque, sha := yunqueFixture(t)
		repo := targetRepo(t)
		o := opts(repo, yunque, sha)
		o.CheckName = name
		err := Run(o)
		if err == nil {
			t.Errorf("%q: expected an error", name)
			continue
		}
		if !strings.Contains(err.Error(), want) || strings.Contains(err.Error(), "placeholder") {
			t.Errorf("%q: error %q should mention %q and not a placeholder", name, err, want)
		}
		assertNothingWritten(t, repo)
	}
}

func TestCheckNameWithSlashInstallsAndWarnsAboutBothReadings(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	o := opts(repo, yunque, sha)
	o.CheckName = "caller / called"
	out := &bytes.Buffer{}
	o.Out = out
	if err := Run(o); err != nil {
		t.Fatal(err)
	}
	if wf := read(t, filepath.Join(repo, ".github/workflows/agent-review.yml")); !strings.Contains(wf, "\n      CHECK_NAME: \"caller / called\"\n") {
		t.Error("name not written")
	}
	for _, want := range []string{"warning", "Workflow / job", "caller / called"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("warning %q should mention %q", out.String(), want)
		}
	}
}

func TestUnknownYunqueShaWritesNothing(t *testing.T) {
	yunque, _ := yunqueFixture(t)
	repo := targetRepo(t)
	if err := Run(opts(repo, yunque, strings.Repeat("a", 40))); err == nil {
		t.Fatal("expected an error")
	}
	assertNothingWritten(t, repo)
}

func TestRealClaudeSkillsDirIsNotReplaced(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	write(t, filepath.Join(repo, ".claude/skills/mine/SKILL.md"), "mine")
	if err := Run(opts(repo, yunque, sha)); err == nil {
		t.Fatal("expected an error")
	}
	if read(t, filepath.Join(repo, ".claude/skills/mine/SKILL.md")) != "mine" {
		t.Error("the repo's own skill was touched")
	}
	for _, rel := range []string{".agents", ".crisol/agent-workflows", ".github", ".fragua"} {
		if _, err := os.Lstat(filepath.Join(repo, rel)); err == nil {
			t.Errorf("%s was written", rel)
		}
	}
}

func TestYAMLScalar(t *testing.T) {
	cases := map[string]string{
		"Test and typecheck": "Test and typecheck",
		"build / x":          `"build / x"`,
		"on":                 `"on"`,
		"a: b":               `"a: b"`,
		"#x":                 `"#x"`,
	}
	for in, want := range cases {
		if got := yamlScalar(in); got != want {
			t.Errorf("yamlScalar(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestFailureAtAnyStepLeavesThePreviousInstallUntouched(t *testing.T) {
	oldYunque, oldSha := yunqueFixture(t)
	newYunque := t.TempDir()
	git(t, newYunque, "init", "-q")
	write(t, filepath.Join(newYunque, "skills/yun-review-work/SKILL.md"), "newer review method")
	write(t, filepath.Join(newYunque, "skills/_yun-shared/memory-convention.md"), "newer memory")
	git(t, newYunque, "add", ".")
	git(t, newYunque, "commit", "-qm", "newer")
	newSha := git(t, newYunque, "rev-parse", "HEAD")

	t.Cleanup(func() { rename = os.Rename })
	for failAt := 1; ; failAt++ {
		repo := targetRepo(t)
		if err := Run(opts(repo, oldYunque, oldSha)); err != nil {
			t.Fatal(err)
		}
		before := snapshot(t, repo)

		calls := 0
		injected := errors.New("injected")
		rename = func(from, to string) error {
			calls++
			if calls == failAt {
				return injected
			}
			return os.Rename(from, to)
		}
		o := opts(repo, newYunque, newSha)
		o.FraguaVersion = "v10.0.0"
		err := Run(o)
		rename = os.Rename

		if err == nil {
			if failAt == 1 {
				t.Fatal("the install never reached a rename")
			}
			if got := read(t, filepath.Join(repo, ".fragua/lock")); !strings.Contains(got, "yunque@"+newSha) {
				t.Errorf("an uninjected install did not update the lock: %q", got)
			}
			return
		}
		if !errors.Is(err, injected) {
			t.Fatalf("failAt %d: %v", failAt, err)
		}
		after := snapshot(t, repo)
		for p, v := range before {
			if after[p] != v {
				t.Errorf("failAt %d: %s = %q, was %q", failAt, p, after[p], v)
			}
		}
		for p := range after {
			if _, ok := before[p]; !ok {
				t.Errorf("failAt %d: %s was left behind", failAt, p)
			}
		}
	}
}

func TestFailureOnAFreshRepoLeavesNothingBehind(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	t.Cleanup(func() { rename = os.Rename })
	for failAt := 1; ; failAt++ {
		repo := targetRepo(t)
		calls := 0
		rename = func(from, to string) error {
			calls++
			if calls == failAt {
				return errors.New("injected")
			}
			return os.Rename(from, to)
		}
		err := Run(opts(repo, yunque, sha))
		rename = os.Rename
		if err == nil {
			return
		}
		assertNothingWritten(t, repo)
	}
}

func TestSymlinkedParentIsRefusedBeforeWriting(t *testing.T) {
	for _, parent := range []string{".agents", ".agents/skills", ".crisol", ".crisol/agent-workflows", ".github", ".github/workflows", ".fragua", ".claude"} {
		yunque, sha := yunqueFixture(t)
		repo := targetRepo(t)
		outside := t.TempDir()
		write(t, filepath.Join(outside, "keep"), "outside")
		if err := os.MkdirAll(filepath.Join(repo, filepath.Dir(parent)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.RemoveAll(filepath.Join(repo, parent)); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(repo, parent)); err != nil {
			t.Fatal(err)
		}
		err := Run(opts(repo, yunque, sha))
		if err == nil || !strings.Contains(err.Error(), filepath.Join(repo, parent)) || !strings.Contains(err.Error(), "symlink") {
			t.Errorf("%s: error %v should name the symlink", parent, err)
		}
		if entries, _ := os.ReadDir(outside); len(entries) != 1 {
			t.Errorf("%s: the install wrote through the symlink: %v", parent, entries)
		}
		if stray, _ := filepath.Glob(filepath.Join(repo, ".fragua-stage-*")); len(stray) != 0 {
			t.Errorf("%s: staging left behind", parent)
		}
	}
}

func TestClaudeSkillsLinkElsewhereIsRefused(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	if err := os.MkdirAll(filepath.Join(repo, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../elsewhere", filepath.Join(repo, ".claude/skills")); err != nil {
		t.Fatal(err)
	}
	err := Run(opts(repo, yunque, sha))
	if err == nil || !strings.Contains(err.Error(), ".claude/skills") || !strings.Contains(err.Error(), "../elsewhere") {
		t.Fatalf("error %v should name the link and its target", err)
	}
	if got, _ := os.Readlink(filepath.Join(repo, ".claude/skills")); got != "../elsewhere" {
		t.Errorf("the link was re-pointed to %q", got)
	}
	for _, rel := range []string{".agents", ".crisol/agent-workflows", ".github", ".fragua"} {
		if _, err := os.Lstat(filepath.Join(repo, rel)); err == nil {
			t.Errorf("%s was written", rel)
		}
	}
}

func TestRepoWithoutAGateIsRefusedBeforeWriting(t *testing.T) {
	cases := map[string]func(t *testing.T, repo string){
		"no config file": func(t *testing.T, repo string) {
			if err := os.Remove(filepath.Join(repo, ".crisol/config.toml")); err != nil {
				t.Fatal(err)
			}
		},
		"no gates key": func(t *testing.T, repo string) {
			write(t, filepath.Join(repo, ".crisol/config.toml"), "[run]\nmodel = \"x\"\n")
		},
		"empty gates": func(t *testing.T, repo string) { write(t, filepath.Join(repo, ".crisol/config.toml"), "gates = []\n") },
		"empty across lines": func(t *testing.T, repo string) {
			write(t, filepath.Join(repo, ".crisol/config.toml"), "gates = [\n  # none yet\n]\n")
		},
		"gates in a table": func(t *testing.T, repo string) {
			write(t, filepath.Join(repo, ".crisol/config.toml"), "[run]\ngates = [\"bun run test\"]\n")
		},
		"commented out": func(t *testing.T, repo string) {
			write(t, filepath.Join(repo, ".crisol/config.toml"), "# gates = [\"bun run test\"]\n")
		},
		"blank command": func(t *testing.T, repo string) {
			write(t, filepath.Join(repo, ".crisol/config.toml"), "gates = [\"\"]\n")
		},
	}
	for name, setup := range cases {
		yunque, sha := yunqueFixture(t)
		repo := targetRepo(t)
		setup(t, repo)
		err := Run(opts(repo, yunque, sha))
		if err == nil || !strings.Contains(err.Error(), "Gate") || !strings.Contains(err.Error(), "unverified") {
			t.Errorf("%s: error %v should say that without Gates the review would push unverified fixes", name, err)
		}
		assertNothingWritten(t, repo)
	}
}

func TestGatesDeclaredInAnyTOMLShapeAreAccepted(t *testing.T) {
	configs := map[string]string{
		"one line":                         "gates = [\"bun run test\"]\n",
		"several lines":                    "gates = [\n  \"bun run typecheck\", # types\n  \"bun run test\",\n]\n",
		"literal string":                   "gates = ['bun run test']\n",
		"after another key's nested array": "foo = [\n  [\"a\"],\n]\ngates = [\"bun run test\"]\n",
		"after a comment":                  "# Gates\nname = \"x\"\ngates=[\"a ] b\"]\n",
	}
	for name, config := range configs {
		yunque, sha := yunqueFixture(t)
		repo := targetRepo(t)
		write(t, filepath.Join(repo, ".crisol/config.toml"), config)
		if err := Run(opts(repo, yunque, sha)); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestNoBunLockfileIsWarnedAboutAndNotRefused(t *testing.T) {
	for _, lock := range []string{"bun.lock", "bun.lockb"} {
		yunque, sha := yunqueFixture(t)
		repo := targetRepo(t)
		_ = os.Remove(filepath.Join(repo, "bun.lock"))
		write(t, filepath.Join(repo, lock), "")
		o := opts(repo, yunque, sha)
		if err := Run(o); err != nil {
			t.Fatal(err)
		}
		if out := o.Out.(*bytes.Buffer).String(); strings.Contains(out, "lockfile") {
			t.Errorf("%s: warned about a lockfile the repo has: %q", lock, out)
		}
	}

	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	_ = os.Remove(filepath.Join(repo, "bun.lock"))
	o := opts(repo, yunque, sha)
	if err := Run(o); err != nil {
		t.Fatalf("a repo with no lockfile must still install: %v", err)
	}
	out := o.Out.(*bytes.Buffer).String()
	for _, want := range []string{"bun.lock", "bun install --frozen-lockfile", "keeps no fix"} {
		if !strings.Contains(out, want) {
			t.Errorf("warning should mention %q, got %q", want, out)
		}
	}
}

func TestInstallNamesTheSetupTheWorkflowNeeds(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	o := opts(repo, yunque, sha)
	if err := Run(o); err != nil {
		t.Fatal(err)
	}
	out := o.Out.(*bytes.Buffer).String()
	for _, want := range []string{"fragua-bot", "FACTORY_APP_ID", "FACTORY_APP_PRIVATE_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "agent:review"} {
		if !strings.Contains(out, want) {
			t.Errorf("output should name %q, got %q", want, out)
		}
	}
}

func TestSetupIsNotPrintedWhenTheInstallFails(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	write(t, filepath.Join(repo, ".crisol/config.toml"), "gates = []\n")
	o := opts(repo, yunque, sha)
	if err := Run(o); err == nil {
		t.Fatal("expected an error")
	}
	if out := o.Out.(*bytes.Buffer).String(); strings.Contains(out, "FACTORY_APP_ID") {
		t.Errorf("a failed install listed its setup: %q", out)
	}
}

func TestUnparseableConfigIsRefusedBeforeWriting(t *testing.T) {
	yunque, sha := yunqueFixture(t)
	repo := targetRepo(t)
	write(t, filepath.Join(repo, ".crisol/config.toml"), "gates = [\"bun run test\"\n")
	err := Run(opts(repo, yunque, sha))
	if err == nil || !strings.Contains(err.Error(), ".crisol/config.toml") {
		t.Fatalf("error %v should name the config", err)
	}
	assertNothingWritten(t, repo)
}
