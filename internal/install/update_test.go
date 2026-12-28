package install_test

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/matiinchauspe/fragua/internal/install"
)

func publishV2(t *testing.T, yunque string) (sha string) {
	t.Helper()
	install.Git(t, yunque, "rm", "-q", "-r", "skills/yun-implement", "skills/yun-tdd/refs")
	for p, content := range map[string]string{
		"skills/yun-tdd/SKILL.md":  "tdd, second edition",
		"skills/yun-grow/SKILL.md": "grow",
	} {
		install.Write(t, filepath.Join(yunque, p), content)
	}
	script := filepath.Join(yunque, "scripts/usage-rules")
	install.Write(t, script, strings.Replace(install.Read(t, script), "Contracts sit", "Now contracts sit", 1))
	install.Git(t, yunque, "add", ".")
	install.Git(t, yunque, "commit", "-qm", "second")
	install.Git(t, yunque, "tag", "v0.2.0")
	return install.Git(t, yunque, "rev-parse", "HEAD")
}

func twoVersions(t *testing.T) (yunque string, move func(t *testing.T, m machine, version string) string) {
	t.Helper()
	yunque, _ = yunqueRepo(t)
	publishV2(t, yunque)
	return yunque, func(t *testing.T, m machine, version string) string {
		t.Helper()
		out, err := m.run(t, "install", "--version", version, "--yunque", yunque)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
}

func TestAnUpdateLeavesExactlyWhatAFreshInstallOfThatVersionDoes(t *testing.T) {
	_, move := twoVersions(t)
	for from, to := range map[string]string{"v0.1.0": "v0.2.0", "v0.2.0": "v0.1.0"} {
		t.Run(from+" to "+to, func(t *testing.T) {
			m := newMachine(t)
			personalRulesAndCursor(t, m)
			install.Write(t, m.skills("mine/SKILL.md"), "mine")
			start := m.snapshot(t)
			move(t, m, to)
			want := m.snapshot(t)
			if _, err := m.run(t, "uninstall"); err != nil {
				t.Fatal(err)
			}

			move(t, m, from)
			out := move(t, m, to)
			if change := "Yunque " + from + " → " + to; !strings.Contains(out, change) {
				t.Errorf("output %q should say %q", out, change)
			}
			assertSame(t, want, m.snapshot(t))

			if _, err := m.run(t, "uninstall"); err != nil {
				t.Fatal(err)
			}
			assertSame(t, start, m.snapshot(t))
		})
	}
}

func TestAnUpdateReplacesAddsAndDropsSkills(t *testing.T) {
	yunque, move := twoVersions(t)
	m := newMachine(t)
	personalRulesAndCursor(t, m)
	move(t, m, "v0.1.0")
	out, err := m.run(t, "install", "--yunque", yunque)
	if err != nil {
		t.Fatal(err)
	}
	sha := install.Git(t, yunque, "rev-parse", "v0.2.0")
	if !strings.Contains(out, "Yunque v0.1.0 → v0.2.0") || !strings.Contains(out, sha) {
		t.Errorf("output %q should name both versions and %s", out, sha)
	}
	assertSame(t, map[string]string{
		".":                                "dir",
		"yun-tdd":                          "dir",
		"yun-tdd/SKILL.md":                 "tdd, second edition -rw-r--r--",
		"yun-grow":                         "dir",
		"yun-grow/SKILL.md":                "grow -rw-r--r--",
		"_yun-shared":                      "dir",
		"_yun-shared/memory-convention.md": "memory -rw-r--r--",
	}, install.Snapshot(t, m.skills()))
	rules := "Now contracts sit in " + m.skills("_yun-shared") + "/.\n"
	if got, want := install.Read(t, m.claudeMd()), "# Mine\n\nBe brief.\n\n"+openMarker+"\n"+rules+shutMarker+"\n"; got != want {
		t.Errorf("CLAUDE.md = %q, want %q", got, want)
	}
	if got := install.Read(t, m.cursorMdc()); !strings.HasSuffix(got, rules) {
		t.Errorf("yunque.mdc = %q, want the new rules", got)
	}
	var lock struct {
		Version, Sha string
		Skills       map[string]map[string]string
	}
	if err := json.Unmarshal([]byte(install.Read(t, m.lock())), &lock); err != nil {
		t.Fatal(err)
	}
	if lock.Version != "v0.2.0" || lock.Sha != sha || len(lock.Skills) != 3 || lock.Skills["yun-grow"]["SKILL.md"] != hashOf("grow") {
		t.Errorf("lock = %+v, want only what v0.2.0 ships", lock)
	}
}

func TestUninstallAfterAnUpdateRestoresTheConfigExactly(t *testing.T) {
	_, move := twoVersions(t)
	for name, setup := range map[string]func(t *testing.T, m machine){
		"no .claude":          func(*testing.T, machine) {},
		"personal rules":      func(t *testing.T, m machine) { install.Write(t, m.claudeMd(), "# Mine\n") },
		"no trailing newline": func(t *testing.T, m machine) { install.Write(t, m.claudeMd(), "# Mine") },
		"an empty CLAUDE.md":  func(t *testing.T, m machine) { install.Write(t, m.claudeMd(), "") },
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			setup(t, m)
			before := m.snapshot(t)
			for _, version := range []string{"v0.1.0", "v0.2.0", "v0.1.0"} {
				move(t, m, version)
			}
			if _, err := m.run(t, "uninstall"); err != nil {
				t.Fatal(err)
			}
			assertSame(t, before, m.snapshot(t))
		})
	}
}

func TestAnUpdateRewritesOnlyItsBlock(t *testing.T) {
	_, move := twoVersions(t)
	m := newMachine(t)
	install.Write(t, m.claudeMd(), "# Mine\n")
	move(t, m, "v0.1.0")
	install.Write(t, m.claudeMd(), "above\n"+install.Read(t, m.claudeMd())+"below")
	move(t, m, "v0.2.0")
	want := "above\n# Mine\n\n" + openMarker + "\nNow contracts sit in " + m.skills("_yun-shared") + "/.\n" + shutMarker + "\nbelow"
	if got := install.Read(t, m.claudeMd()); got != want {
		t.Errorf("CLAUDE.md = %q, want %q", got, want)
	}
}

func TestACursorThatAppearedSinceTheInstallGetsTheRules(t *testing.T) {
	_, move := twoVersions(t)
	m := newMachine(t)
	before := m.snapshot(t)
	move(t, m, "v0.1.0")
	argv := filepath.Join(m.home, ".cursor/argv.json")
	install.Write(t, argv, "{}")
	move(t, m, "v0.2.0")
	if got := install.Read(t, m.cursorMdc()); !strings.Contains(got, "Now contracts sit") {
		t.Errorf("yunque.mdc = %q", got)
	}
	if _, err := m.run(t, "uninstall"); err != nil {
		t.Fatal(err)
	}
	before["home/.cursor"], before["home/.cursor/argv.json"] = "dir", "{} -rw-r--r--"
	assertSame(t, before, m.snapshot(t))
}

func TestInstallingTheSameVersionRepairsWhatWasDeleted(t *testing.T) {
	_, move := twoVersions(t)
	for name, gone := range map[string]func(m machine) string{
		"one skill":         func(m machine) string { return m.skills("yun-tdd") },
		"every skill":       func(m machine) string { return m.skills() },
		"the whole config":  func(m machine) string { return filepath.Join(m.home, ".claude") },
		"Cursor's own file": func(m machine) string { return m.cursorMdc() },
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			start := m.snapshot(t)
			install.Write(t, filepath.Join(m.home, ".cursor/argv.json"), "{}")
			move(t, m, "v0.1.0")
			want := m.snapshot(t)
			if err := os.RemoveAll(gone(m)); err != nil {
				t.Fatal(err)
			}
			if out := move(t, m, "v0.1.0"); strings.Contains(out, "→") || !strings.Contains(out, "v0.1.0") {
				t.Errorf("output %q should name one version", out)
			}
			got := m.snapshot(t)
			delete(got, "yunHome/.fragua/lock")
			delete(want, "yunHome/.fragua/lock")
			assertSame(t, want, got)
			if _, err := m.run(t, "uninstall"); err != nil {
				t.Fatal(err)
			}
			start["home/.cursor"], start["home/.cursor/argv.json"] = "dir", "{} -rw-r--r--"
			assertSame(t, start, m.snapshot(t))
		})
	}
}

func TestAForeignDestinationStopsAnUpdate(t *testing.T) {
	yunque, move := twoVersions(t)
	for name, foreign := range map[string]func(m machine) string{
		"a skill new in this version": func(m machine) string { return m.skills("yun-grow/SKILL.md") },
		"a yunque.mdc":                func(m machine) string { return m.cursorMdc() },
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			move(t, m, "v0.1.0")
			install.Write(t, foreign(m), "by hand")
			before := m.snapshot(t)
			_, err := m.run(t, "install", "--version", "v0.2.0", "--yunque", yunque)
			if err == nil {
				t.Fatal("expected an error")
			}
			for _, want := range []string{strings.TrimSuffix(foreign(m), "/SKILL.md"), "move or delete", "nothing was changed"} {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("error %q should mention %q", err, want)
				}
			}
			assertSame(t, before, m.snapshot(t))
		})
	}
}

func TestFailureAtAnyStepOfAnUpdateLeavesTheEarlierVersionWhole(t *testing.T) {
	yunque, move := twoVersions(t)
	m := newMachine(t)
	personalRulesAndCursor(t, m)
	move(t, m, "v0.1.0")
	editSkillAndRules(t, m)
	before := m.snapshot(t)
	const steps = 15
	for failAt := 1; !t.Failed(); failAt++ {
		restore := install.FailRename(t, failAt)
		_, err := m.run(t, "install", "--version", "v0.2.0", "--yunque", yunque)
		restore()
		if err == nil {
			if failAt-1 != steps {
				t.Errorf("the update took %d steps, want %d", failAt-1, steps)
			}
			return
		}
		if !errors.Is(err, install.ErrInjected) {
			t.Fatalf("failAt %d: %v", failAt, err)
		}
		assertSame(t, before, m.snapshot(t))
	}
}
