package install

import (
	"bytes"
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
	return repo
}

func opts(repo, yunque, sha string) Options {
	return Options{
		Repo: repo, YunqueSource: yunque, YunqueVersion: sha, CheckName: "Test and typecheck",
		FraguaVersion: "v9.9.9", CrisolVersion: fragua.CrisolVersion, Assets: fragua.Assets,
		Out: &bytes.Buffer{},
	}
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
	for _, f := range []string{"review.ts", "prompt.md", "push-fixes.sh"} {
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
	if _, err := os.Stat(filepath.Join(repo, ".agents")); err == nil {
		t.Error("files were written despite the failure")
	}
}

func TestCheckNameThatCannotBeAJobNameIsRefusedBeforeWriting(t *testing.T) {
	cases := map[string]string{
		"CI / build":        "job name",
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
		if _, statErr := os.Stat(filepath.Join(repo, ".agents")); statErr == nil {
			t.Errorf("%q: files were written despite the refusal", name)
		}
	}
}

func TestUnknownYunqueShaWritesNothing(t *testing.T) {
	yunque, _ := yunqueFixture(t)
	repo := targetRepo(t)
	if err := Run(opts(repo, yunque, strings.Repeat("a", 40))); err == nil {
		t.Fatal("expected an error")
	}
	if _, err := os.Stat(filepath.Join(repo, ".fragua")); err == nil {
		t.Error("lock written for an unfetchable sha")
	}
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
