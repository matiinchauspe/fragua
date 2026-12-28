package install_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/matiinchauspe/fragua/internal/cli"
	"github.com/matiinchauspe/fragua/internal/install"
)

type machine struct{ home, yunHome string }

func newMachine(t *testing.T) machine {
	t.Helper()
	return machine{home: t.TempDir(), yunHome: t.TempDir()}
}

// Without both variables the command would act on the developer's own home.
func (m machine) run(t *testing.T, args ...string) (string, error) {
	t.Helper()
	t.Setenv("HOME", m.home)
	t.Setenv("YUN_HOME", m.yunHome)
	var out bytes.Buffer
	err := cli.Run(args, "v9.9.9", strings.NewReader(""), &out, &out)
	return out.String(), err
}

func (m machine) skills(rel ...string) string {
	return filepath.Join(append([]string{m.home, ".claude", "skills"}, rel...)...)
}

func (m machine) lock() string { return filepath.Join(m.yunHome, ".fragua", "lock") }

func (m machine) snapshot(t *testing.T) map[string]string {
	t.Helper()
	got := map[string]string{}
	for label, root := range map[string]string{"home": m.home, "yunHome": m.yunHome} {
		if _, err := os.Lstat(root); err != nil {
			continue
		}
		for p, v := range install.Snapshot(t, root) {
			got[label+"/"+p] = v
		}
	}
	return got
}

func assertSame(t *testing.T, before, after map[string]string) {
	t.Helper()
	for p, v := range before {
		if got, ok := after[p]; !ok {
			t.Errorf("%s is gone", p)
		} else if got != v {
			t.Errorf("%s = %q, was %q", p, got, v)
		}
	}
	for p := range after {
		if _, ok := before[p]; !ok {
			t.Errorf("%s was left behind", p)
		}
	}
}

func yunqueRepo(t *testing.T) (dir, sha string) {
	t.Helper()
	dir = t.TempDir()
	install.Git(t, dir, "init", "-q")
	for p, content := range map[string]string{
		"skills/yun-tdd/SKILL.md":                 "tdd",
		"skills/yun-tdd/refs/deep.md":             "deep",
		"skills/yun-implement/SKILL.md":           "implement",
		"skills/_yun-shared/memory-convention.md": "memory",
		"skills/README.md":                        "about the skills",
		"skills/other/SKILL.md":                   "not a yun skill",
		"lenses/lens.md":                          "lens",
		"AGENTS.md":                               "agents\n" + usageRegion,
		"skills/yun-implement/comment-check":      "#!/bin/sh\n",
		"scripts/usage-rules":                     usageScript,
	} {
		install.Write(t, filepath.Join(dir, p), content)
	}
	for _, p := range []string{"skills/yun-implement/comment-check", "scripts/usage-rules"} {
		if err := os.Chmod(filepath.Join(dir, p), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	install.Git(t, dir, "add", ".")
	install.Git(t, dir, "commit", "-qm", "init")
	install.Git(t, dir, "tag", "v0.1.0")
	return dir, install.Git(t, dir, "rev-parse", "HEAD")
}

func hashOf(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

func TestGlobalInstallPutsTheSkillsInTheAgentConfigAndRecordsThem(t *testing.T) {
	yunque, sha := yunqueRepo(t)
	for version, recorded := range map[string]string{"v0.1.0": "v0.1.0", sha: sha[:7], sha[:10]: sha[:7]} {
		t.Run(version, func(t *testing.T) {
			m := newMachine(t)
			out, err := m.run(t, "install", "--version", version, "--yunque", yunque)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(out, recorded) || !strings.Contains(out, sha) {
				t.Errorf("output %q should name %s and %s", out, recorded, sha)
			}

			want := map[string]string{
				".":                                               "dir",
				".claude":                                         "dir",
				".claude/CLAUDE.md":                               usageBlock(m) + " -rw-r--r--",
				".claude/skills":                                  "dir",
				".claude/skills/yun-tdd":                          "dir",
				".claude/skills/yun-tdd/SKILL.md":                 "tdd -rw-r--r--",
				".claude/skills/yun-tdd/refs":                     "dir",
				".claude/skills/yun-tdd/refs/deep.md":             "deep -rw-r--r--",
				".claude/skills/yun-implement":                    "dir",
				".claude/skills/yun-implement/SKILL.md":           "implement -rw-r--r--",
				".claude/skills/yun-implement/comment-check":      "#!/bin/sh\n -rwxr-xr-x",
				".claude/skills/_yun-shared":                      "dir",
				".claude/skills/_yun-shared/memory-convention.md": "memory -rw-r--r--",
			}
			assertSame(t, want, install.Snapshot(t, m.home))

			var lock struct {
				Version, Sha, Fragua string
				Skills               map[string]map[string]string
			}
			if err := json.Unmarshal([]byte(install.Read(t, m.lock())), &lock); err != nil {
				t.Fatal(err)
			}
			if lock.Version != recorded || lock.Sha != sha || lock.Fragua != "v9.9.9" {
				t.Errorf("lock records version %q, sha %q, fragua %q", lock.Version, lock.Sha, lock.Fragua)
			}
			wantSkills := map[string]map[string]string{
				"yun-tdd":       {"SKILL.md": hashOf("tdd"), "refs/deep.md": hashOf("deep")},
				"yun-implement": {"SKILL.md": hashOf("implement"), "comment-check": hashOf("#!/bin/sh\n")},
				"_yun-shared":   {"memory-convention.md": hashOf("memory")},
			}
			if !maps.EqualFunc(lock.Skills, wantSkills, maps.Equal) {
				t.Errorf("lock skills = %v, want %v", lock.Skills, wantSkills)
			}
			if entries, _ := os.ReadDir(m.yunHome); len(entries) != 1 {
				t.Errorf("YUN_HOME holds more than the lock's folder: %v", entries)
			}
		})
	}
}

func TestWithNoVersionTheHighestPublishedOneIsInstalled(t *testing.T) {
	cases := map[string]struct {
		tags []string
		want string
	}{
		"by number, not by text":       {[]string{"v0.10.0", "v0.9.0"}, "v0.10.0"},
		"the last number counts":       {[]string{"v0.1.9", "v0.1.10", "v0.1.2"}, "v0.1.10"},
		"the first number weighs most": {[]string{"v1.0.0", "v0.99.99"}, "v1.0.0"},
		"tags of another shape are ignored": {
			[]string{"v0.2.0", "v0.3.0-rc.1", "v0.3", "0.3.0", "v0.03.0", "nightly/v0.3.0", "v0.3.0.1", "latest"},
			"v0.2.0",
		},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			yunque, _ := yunqueRepo(t)
			shas := map[string]string{}
			for _, tag := range c.tags {
				install.Git(t, yunque, "commit", "-q", "--allow-empty", "-m", tag)
				install.Git(t, yunque, "tag", "-a", "-m", tag, tag)
				shas[tag] = install.Git(t, yunque, "rev-parse", "HEAD")
			}
			install.Git(t, yunque, "commit", "-q", "--allow-empty", "-m", "not published yet")

			m := newMachine(t)
			out, err := m.run(t, "install", "--yunque", yunque)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(out, c.want+" ") || !strings.Contains(out, shas[c.want]) {
				t.Errorf("output %q should name %s and %s", out, c.want, shas[c.want])
			}
			var lock struct{ Version, Sha string }
			if err := json.Unmarshal([]byte(install.Read(t, m.lock())), &lock); err != nil {
				t.Fatal(err)
			}
			if lock.Version != c.want || lock.Sha != shas[c.want] {
				t.Errorf("lock records %s at %s, want %s at %s", lock.Version, lock.Sha, c.want, shas[c.want])
			}
		})
	}
}

func TestWithNoVersionToFindItSaysWhyAndWritesNothing(t *testing.T) {
	unpublished, _ := yunqueRepo(t)
	install.Git(t, unpublished, "tag", "-d", "v0.1.0")
	install.Git(t, unpublished, "tag", "v0.1.0-rc.1")
	missing := filepath.Join(t.TempDir(), "yunque")
	for name, c := range map[string]struct {
		yunque string
		want   []string
	}{
		"none published":           {unpublished, []string{"no published version", "--version"}},
		"a Yunque it cannot reach": {missing, []string{"cannot read the versions", "does not"}},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			before := m.snapshot(t)
			_, err := m.run(t, "install", "--yunque", c.yunque)
			if err == nil {
				t.Fatal("expected an error")
			}
			for _, want := range append(c.want, c.yunque, "nothing was changed") {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("error %q should mention %q", err, want)
				}
			}
			assertSame(t, before, m.snapshot(t))
		})
	}
}

func TestLockGoesToDotYunWhenYunHomeIsUnset(t *testing.T) {
	yunque, _ := yunqueRepo(t)
	m := newMachine(t)
	m.yunHome = ""
	before := install.Snapshot(t, m.home)
	if _, err := m.run(t, "install", "--version", "v0.1.0", "--yunque", yunque); err != nil {
		t.Fatal(err)
	}
	install.Read(t, filepath.Join(m.home, ".yun", ".fragua", "lock"))
	if _, err := m.run(t, "uninstall"); err != nil {
		t.Fatal(err)
	}
	assertSame(t, before, install.Snapshot(t, m.home))
}

func TestUninstallLeavesTheMachineAsTheInstallFoundIt(t *testing.T) {
	yunque, _ := yunqueRepo(t)
	setups := map[string]func(t *testing.T, m *machine){
		"empty home": func(*testing.T, *machine) {},
		"a config of the user's own": func(t *testing.T, m *machine) {
			install.Write(t, filepath.Join(m.home, ".claude/settings.json"), "{}")
			install.Write(t, m.skills("mine/SKILL.md"), "mine")
			install.Write(t, filepath.Join(m.yunHome, "artifacts/x/spec.md"), "spec")
			install.Write(t, filepath.Join(m.yunHome, ".fragua/edited/v0/yun-tdd/SKILL.md"), "kept")
		},
		"empty folders that were there": func(t *testing.T, m *machine) {
			for _, dir := range []string{m.skills(), filepath.Dir(m.lock())} {
				if err := os.MkdirAll(dir, 0o755); err != nil {
					t.Fatal(err)
				}
			}
		},
		"a YUN_HOME that does not exist yet": func(t *testing.T, m *machine) {
			m.yunHome = filepath.Join(m.home, "state", "yun")
		},
	}
	for name, setup := range setups {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			setup(t, &m)
			before := m.snapshot(t)
			if _, err := m.run(t, "install", "--version", "v0.1.0", "--yunque", yunque); err != nil {
				t.Fatal(err)
			}
			out, err := m.run(t, "uninstall")
			if err != nil {
				t.Fatal(err)
			}
			for _, p := range []string{m.skills("yun-tdd"), m.skills("yun-implement"), m.skills("_yun-shared"), m.lock()} {
				if !strings.Contains(out, p+"\n") {
					t.Errorf("output %q should list %s", out, p)
				}
			}
			assertSame(t, before, m.snapshot(t))
		})
	}
}

func TestUninstallKeepsWhatTheUserPutInAFolderTheInstallCreated(t *testing.T) {
	yunque, _ := yunqueRepo(t)
	m := newMachine(t)
	if _, err := m.run(t, "install", "--version", "v0.1.0", "--yunque", yunque); err != nil {
		t.Fatal(err)
	}
	install.Write(t, m.skills("mine/SKILL.md"), "mine")
	if err := os.RemoveAll(m.skills("yun-tdd")); err != nil {
		t.Fatal(err)
	}
	out, err := m.run(t, "uninstall")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, m.skills("yun-tdd")) {
		t.Errorf("listed a skill that was already gone: %q", out)
	}
	entries, _ := os.ReadDir(m.skills())
	if len(entries) != 1 || install.Read(t, m.skills("mine/SKILL.md")) != "mine" {
		t.Errorf("skills left = %v", entries)
	}
}

func TestUninstallWithNothingInstalledSaysSoAndChangesNothing(t *testing.T) {
	m := newMachine(t)
	install.Write(t, m.skills("yun-tdd/SKILL.md"), "copied by hand")
	before := m.snapshot(t)
	out, err := m.run(t, "uninstall")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "nothing is installed") || !strings.Contains(out, m.yunHome) {
		t.Errorf("output %q should say nothing is installed and name %s", out, m.yunHome)
	}
	assertSame(t, before, m.snapshot(t))
}

func TestGlobalInstallIsRefusedBeforeAnyWrite(t *testing.T) {
	yunque, _ := yunqueRepo(t)
	outside := t.TempDir()
	link := func(t *testing.T, p string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, p); err != nil {
			t.Fatal(err)
		}
	}
	noShared := t.TempDir()
	install.Git(t, noShared, "init", "-q")
	install.Write(t, filepath.Join(noShared, "skills/yun-tdd/SKILL.md"), "tdd")
	install.Git(t, noShared, "add", ".")
	install.Git(t, noShared, "commit", "-qm", "init")
	install.Git(t, noShared, "tag", "v0.1.0")

	withoutScript := changedYunque(t, func(dir string) {
		install.Git(t, dir, "rm", "-q", "scripts/usage-rules")
	})
	withoutRegion := changedYunque(t, func(dir string) {
		install.Write(t, filepath.Join(dir, "AGENTS.md"), "agents\n")
	})
	withEmptyRegion := changedYunque(t, func(dir string) {
		install.Write(t, filepath.Join(dir, "scripts/usage-rules"), "#!/bin/sh\necho\n")
	})

	cases := map[string]struct {
		setup   func(t *testing.T, m machine)
		version string
		yunque  string
		want    func(m machine) []string
	}{
		"a skill folder fragua did not install": {
			setup: func(t *testing.T, m machine) { install.Write(t, m.skills("yun-tdd/SKILL.md"), "by hand") },
			want: func(m machine) []string {
				return []string{m.skills("yun-tdd"), m.yunHome, "move or delete", "nothing was changed"}
			},
		},
		"a shared folder fragua did not install": {
			setup: func(t *testing.T, m machine) { install.Write(t, m.skills("_yun-shared/x.md"), "by hand") },
			want:  func(m machine) []string { return []string{m.skills("_yun-shared"), "nothing was changed"} },
		},
		"a dangling link with a skill's name": {
			setup: func(t *testing.T, m machine) {
				install.Write(t, m.skills("mine/SKILL.md"), "mine")
				if err := os.Symlink("nowhere", m.skills("yun-tdd")); err != nil {
					t.Fatal(err)
				}
			},
			want: func(m machine) []string { return []string{m.skills("yun-tdd"), "nothing was changed"} },
		},
		"a symlinked .claude": {
			setup: func(t *testing.T, m machine) { link(t, filepath.Join(m.home, ".claude")) },
			want:  func(m machine) []string { return []string{filepath.Join(m.home, ".claude"), "symlink"} },
		},
		"a symlinked .claude/skills": {
			setup: func(t *testing.T, m machine) { link(t, m.skills()) },
			want:  func(m machine) []string { return []string{m.skills(), "symlink"} },
		},
		"a .claude/skills that is a file": {
			setup: func(t *testing.T, m machine) { install.Write(t, m.skills(), "file") },
			want:  func(m machine) []string { return []string{m.skills(), "not a directory"} },
		},
		"a lock it cannot read": {
			setup: func(t *testing.T, m machine) { install.Write(t, m.lock(), "not a lock") },
			want:  func(m machine) []string { return []string{m.lock()} },
		},
		"an unknown version": {
			version: "v9.9.9",
			want:    func(machine) []string { return []string{"no version v9.9.9"} },
		},
		"an unknown sha": {
			version: strings.Repeat("a", 40),
			want:    func(machine) []string { return []string{"no commit aaaa"} },
		},
		"a Yunque without its shared contracts": {
			yunque: noShared,
			want:   func(machine) []string { return []string{"_yun-shared"} },
		},
		"a Yunque with no usage script": {
			yunque: withoutScript,
			want:   func(machine) []string { return []string{"no scripts/usage-rules"} },
		},
		"a Yunque with no usage region": {
			yunque: withoutRegion,
			want:   func(machine) []string { return []string{"scripts/usage-rules", "AGENTS.md has no usage region"} },
		},
		"a Yunque with an empty usage region": {
			yunque: withEmptyRegion,
			want:   func(machine) []string { return []string{"scripts/usage-rules", "no rules"} },
		},
		"a yunque.mdc fragua did not install": {
			setup: func(t *testing.T, m machine) { install.Write(t, m.cursorMdc(), "by hand") },
			want:  func(m machine) []string { return []string{m.cursorMdc(), m.yunHome, "nothing was changed"} },
		},
		"a symlinked .cursor/rules": {
			setup: func(t *testing.T, m machine) { link(t, filepath.Join(m.home, ".cursor/rules")) },
			want:  func(m machine) []string { return []string{filepath.Join(m.home, ".cursor/rules"), "symlink"} },
		},
		"a symlinked CLAUDE.md": {
			setup: func(t *testing.T, m machine) { link(t, m.claudeMd()) },
			want:  func(m machine) []string { return []string{m.claudeMd(), "symlink", "nothing was changed"} },
		},
		"a CLAUDE.md that is a folder": {
			setup: func(t *testing.T, m machine) { install.Write(t, filepath.Join(m.claudeMd(), "x"), "x") },
			want:  func(m machine) []string { return []string{m.claudeMd(), "not a regular file"} },
		},
		"a CLAUDE.md with only the opening marker": {
			setup: func(t *testing.T, m machine) { install.Write(t, m.claudeMd(), "mine\n"+openMarker+"\nrules\n") },
			want: func(m machine) []string {
				return []string{m.claudeMd(), "without " + shutMarker, "nothing was changed"}
			},
		},
		"a CLAUDE.md with only the closing marker": {
			setup: func(t *testing.T, m machine) { install.Write(t, m.claudeMd(), "rules\n"+shutMarker) },
			want: func(m machine) []string {
				return []string{m.claudeMd(), "without " + openMarker, "nothing was changed"}
			},
		},
		"a CLAUDE.md with the markers the wrong way round": {
			setup: func(t *testing.T, m machine) { install.Write(t, m.claudeMd(), shutMarker+"\n"+openMarker+"\n") },
			want:  func(m machine) []string { return []string{m.claudeMd(), "nothing was changed"} },
		},
		"a CLAUDE.md with a block from an install this lock does not know": {
			setup: func(t *testing.T, m machine) {
				install.Write(t, m.claudeMd(), openMarker+"\nrules\n"+shutMarker+"\n")
			},
			want: func(m machine) []string { return []string{m.claudeMd(), m.yunHome, "nothing was changed"} },
		},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			if c.setup != nil {
				c.setup(t, m)
			}
			before := m.snapshot(t)
			version, source := "v0.1.0", yunque
			if c.version != "" {
				version = c.version
			}
			if c.yunque != "" {
				source = c.yunque
			}
			_, err := m.run(t, "install", "--version", version, "--yunque", source)
			if err == nil {
				t.Fatal("expected an error")
			}
			for _, want := range c.want(m) {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("error %q should mention %q", err, want)
				}
			}
			assertSame(t, before, m.snapshot(t))
			if entries, _ := os.ReadDir(outside); len(entries) != 0 {
				t.Errorf("wrote through the symlink: %v", entries)
			}
		})
	}
}

func TestFailureAtAnyStepOfAGlobalInstallLeavesTheHomeAsItWas(t *testing.T) {
	yunque, _ := yunqueRepo(t)
	setups := map[string]struct {
		setup func(t *testing.T, m machine)
		steps int
	}{
		"empty home":                {func(*testing.T, machine) {}, 5},
		"skills already":            {func(t *testing.T, m machine) { install.Write(t, m.skills("mine/SKILL.md"), "mine") }, 5},
		"personal rules and Cursor": {personalRulesAndCursor, 7},
	}
	for name, c := range setups {
		t.Run(name, func(t *testing.T) {
			for failAt := 1; ; failAt++ {
				m := newMachine(t)
				c.setup(t, m)
				before := m.snapshot(t)
				restore := install.FailRename(t, failAt)
				_, err := m.run(t, "install", "--version", "v0.1.0", "--yunque", yunque)
				restore()
				if err == nil {
					if failAt-1 != c.steps {
						t.Errorf("the install took %d steps, want %d", failAt-1, c.steps)
					}
					return
				}
				if !errors.Is(err, install.ErrInjected) {
					t.Fatalf("failAt %d: %v", failAt, err)
				}
				assertSame(t, before, m.snapshot(t))
			}
		})
	}
}

func TestAGitEnvironmentPointingAtAnotherRepoIsNotFollowed(t *testing.T) {
	yunque := changedYunque(t, func(dir string) {
		install.Write(t, filepath.Join(dir, "skills/yun-review-work/SKILL.md"), "review")
	})
	sha := install.Git(t, yunque, "rev-parse", "HEAD")
	for variable, target := range map[string]string{
		"GIT_DIR":              ".git",
		"GIT_WORK_TREE":        ".",
		"GIT_INDEX_FILE":       ".git/index",
		"GIT_COMMON_DIR":       ".git",
		"GIT_OBJECT_DIRECTORY": ".git/objects",
	} {
		for name, c := range map[string]struct {
			args  func(m machine) []string
			skill string
		}{
			"install": {
				func(machine) []string { return []string{"install", "--yunque", yunque} },
				".claude/skills/yun-review-work/SKILL.md",
			},
			"install --repo": {
				func(m machine) []string {
					return []string{"install", "--repo", m.home, "--version", sha, "--check-name", "build", "--yunque", yunque}
				},
				".agents/skills/yun-review-work/SKILL.md",
			},
		} {
			t.Run(variable+" on "+name, func(t *testing.T) {
				other := t.TempDir()
				install.Git(t, other, "init", "-q")
				install.Write(t, filepath.Join(other, "mine.md"), "mine")
				install.Git(t, other, "add", ".")
				install.Git(t, other, "commit", "-qm", "init")
				install.Git(t, other, "tag", "v0.1.0")
				before := install.Snapshot(t, other)
				m := newMachine(t)
				install.Write(t, filepath.Join(m.home, ".crisol/config.toml"), "gates = [\"true\"]\n")

				t.Setenv(variable, filepath.Join(other, target))
				if _, err := m.run(t, c.args(m)...); err != nil {
					t.Error(err)
				} else if got := install.Read(t, filepath.Join(m.home, c.skill)); got != "review" {
					t.Errorf("installed skill = %q, want the Yunque's", got)
				}
				assertSame(t, before, install.Snapshot(t, other))
			})
		}
	}
}

func TestAYunHomeThatCannotHoldTheLockLeavesTheHomeAsItWas(t *testing.T) {
	yunque, _ := yunqueRepo(t)
	m := newMachine(t)
	file := filepath.Join(m.yunHome, "file")
	install.Write(t, file, "not a folder")
	m.yunHome = file
	before := install.Snapshot(t, filepath.Dir(file))
	homeBefore := install.Snapshot(t, m.home)
	if _, err := m.run(t, "install", "--version", "v0.1.0", "--yunque", yunque); err == nil {
		t.Fatal("expected an error")
	}
	assertSame(t, before, install.Snapshot(t, filepath.Dir(file)))
	assertSame(t, homeBefore, install.Snapshot(t, m.home))
}

func TestFailureAtAnyStepOfAnUninstallLeavesTheInstallWhole(t *testing.T) {
	m := newMachine(t)
	personalRulesAndCursor(t, m)
	installed(t, m)
	editSkillAndRules(t, m)
	before := m.snapshot(t)
	const steps = 10
	for failAt := 1; !t.Failed(); failAt++ {
		restore := install.FailRename(t, failAt)
		_, err := m.run(t, "uninstall")
		restore()
		if err == nil {
			if failAt-1 != steps {
				t.Errorf("the uninstall took %d steps, want %d", failAt-1, steps)
			}
			return
		}
		if !errors.Is(err, install.ErrInjected) {
			t.Fatalf("failAt %d: %v", failAt, err)
		}
		assertSame(t, before, m.snapshot(t))
	}
}

func TestUninstallRefusesToDeleteOutsideTheSkillsFolder(t *testing.T) {
	yunque, _ := yunqueRepo(t)
	installed := func(t *testing.T) machine {
		t.Helper()
		m := newMachine(t)
		if _, err := m.run(t, "install", "--version", "v0.1.0", "--yunque", yunque); err != nil {
			t.Fatal(err)
		}
		return m
	}
	t.Run("skills became a symlink", func(t *testing.T) {
		m := installed(t)
		elsewhere := filepath.Join(t.TempDir(), "skills")
		if err := os.Rename(m.skills(), elsewhere); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(elsewhere, m.skills()); err != nil {
			t.Fatal(err)
		}
		before := install.Snapshot(t, elsewhere)
		if _, err := m.run(t, "uninstall"); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Errorf("error %v should name the symlink", err)
		}
		assertSame(t, before, install.Snapshot(t, elsewhere))
	})
	t.Run("a lock naming a path", func(t *testing.T) {
		m := installed(t)
		install.Write(t, filepath.Join(m.home, ".claude/yun-mine/x"), "mine")
		install.Write(t, m.lock(), strings.Replace(install.Read(t, m.lock()), `"yun-tdd"`, `"../yun-mine"`, 1))
		before := m.snapshot(t)
		if _, err := m.run(t, "uninstall"); err == nil || !strings.Contains(err.Error(), m.lock()) {
			t.Errorf("error %v should name the lock", err)
		}
		assertSame(t, before, m.snapshot(t))
	})
}
