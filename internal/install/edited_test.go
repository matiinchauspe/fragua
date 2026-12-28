package install_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/matiinchauspe/fragua/internal/install"
)

func (m machine) edited(rel ...string) string {
	return filepath.Join(append([]string{m.yunHome, ".fragua", "edited"}, rel...)...)
}

func keptNotice(what, kept string) string {
	return "you had edited " + what + "; your copy is in " + kept + "\n"
}

func remove(t *testing.T, p string) {
	t.Helper()
	if err := os.RemoveAll(p); err != nil {
		t.Fatal(err)
	}
}

func editSkillAndRules(t *testing.T, m machine) {
	t.Helper()
	install.Write(t, m.skills("yun-tdd/SKILL.md"), "my tdd")
	install.Write(t, m.claudeMd(), strings.Replace(install.Read(t, m.claudeMd()), shutMarker, "mine\n"+shutMarker, 1))
	install.Write(t, m.cursorMdc(), "my rules")
}

func TestAnEditedSkillIsKeptBeforeItGoes(t *testing.T) {
	yunque, move := twoVersions(t)
	fresh := newMachine(t)
	move(t, fresh, "v0.2.0")
	for name, c := range map[string]struct {
		args []string
		left map[string]string
	}{
		"update":    {[]string{"install", "--yunque", yunque}, install.Snapshot(t, fresh.skills())},
		"uninstall": {[]string{"uninstall"}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			move(t, m, "v0.1.0")
			install.Write(t, m.skills("yun-tdd/SKILL.md"), "my tdd")
			install.Write(t, m.skills("_yun-shared/notes/mine.md"), "mine")
			remove(t, m.skills("yun-implement/SKILL.md"))
			want := install.Snapshot(t, m.skills())

			out, err := m.run(t, c.args...)
			if err != nil {
				t.Fatal(err)
			}
			assertSame(t, want, install.Snapshot(t, m.edited("v0.1.0")))
			for _, skill := range []string{"yun-tdd", "_yun-shared", "yun-implement"} {
				if notice := keptNotice(m.skills(skill), m.edited("v0.1.0", skill)); !strings.Contains(out, notice) {
					t.Errorf("output %q should say %q", out, notice)
				}
			}
			if c.left != nil {
				assertSame(t, c.left, install.Snapshot(t, m.skills()))
			} else if _, err := os.Lstat(m.skills()); !os.IsNotExist(err) {
				t.Errorf("skills: %v, want them gone", err)
			}
		})
	}
}

func TestEditedUsageRulesAreKeptBeforeTheyGo(t *testing.T) {
	yunque, move := twoVersions(t)
	for name, args := range map[string][]string{
		"update":    {"install", "--yunque", yunque},
		"uninstall": {"uninstall"},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			personalRulesAndCursor(t, m)
			move(t, m, "v0.1.0")
			for _, p := range []string{m.claudeMd(), m.cursorMdc()} {
				install.Write(t, p, strings.Replace(install.Read(t, p), "Contracts sit", "My contracts sit", 1))
			}
			mdc := install.Read(t, m.cursorMdc())

			out, err := m.run(t, args...)
			if err != nil {
				t.Fatal(err)
			}
			assertSame(t, map[string]string{
				".":              "dir",
				"usage-rules.md": "My " + strings.Replace(usageRules(m), "Contracts", "contracts", 1) + " -rw-r--r--",
				"yunque.mdc":     mdc + " -rw-r--r--",
			}, install.Snapshot(t, m.edited("v0.1.0")))
			for _, notice := range []string{
				keptNotice("the usage rules in "+m.claudeMd(), m.edited("v0.1.0/usage-rules.md")),
				keptNotice(m.cursorMdc(), m.edited("v0.1.0/yunque.mdc")),
			} {
				if !strings.Contains(out, notice) {
					t.Errorf("output %q should say %q", out, notice)
				}
			}
			for _, p := range []string{m.claudeMd(), m.cursorMdc()} {
				if text, err := os.ReadFile(p); err == nil && strings.Contains(string(text), "My contracts") {
					t.Errorf("the edit is still in %s", p)
				}
			}
		})
	}
}

func TestAnEarlierCopyIsNeverOverwritten(t *testing.T) {
	_, move := twoVersions(t)
	m := newMachine(t)
	personalRulesAndCursor(t, m)
	start := m.snapshot(t)
	move(t, m, "v0.1.0")
	for _, edit := range []string{"first", "second", "third"} {
		install.Write(t, m.skills("yun-tdd/SKILL.md"), edit)
		install.Write(t, m.claudeMd(), strings.Replace(install.Read(t, m.claudeMd()), shutMarker, edit+"\n"+shutMarker, 1))
		install.Write(t, m.cursorMdc(), edit)
		if edit != "third" {
			move(t, m, "v0.1.0")
		}
	}
	if _, err := m.run(t, "uninstall"); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{".": "dir"}
	for suffix, edit := range map[string]string{"": "first", "-2": "second", "-3": "third"} {
		want["yun-tdd"+suffix] = "dir"
		want["yun-tdd"+suffix+"/SKILL.md"] = edit + " -rw-r--r--"
		want["yun-tdd"+suffix+"/refs"] = "dir"
		want["yun-tdd"+suffix+"/refs/deep.md"] = "deep -rw-r--r--"
		want["usage-rules"+suffix+".md"] = usageRules(m) + edit + "\n -rw-r--r--"
		want["yunque"+suffix+".mdc"] = edit + " -rw-r--r--"
	}
	assertSame(t, want, install.Snapshot(t, m.edited("v0.1.0")))

	remove(t, filepath.Join(m.yunHome, ".fragua"))
	assertSame(t, start, m.snapshot(t))
}

func TestWhatHoldsNoEditLeavesNoCopy(t *testing.T) {
	_, move := twoVersions(t)
	for name, change := range map[string]func(t *testing.T, m machine){
		"a skill deleted whole": func(t *testing.T, m machine) { remove(t, m.skills("yun-tdd")) },
		"the last newline stripped by an editor": func(t *testing.T, m machine) {
			install.Write(t, m.claudeMd(), strings.TrimSuffix(install.Read(t, m.claudeMd()), "\n"))
		},
		"text of the user's own outside the block": func(t *testing.T, m machine) {
			install.Write(t, m.claudeMd(), "above\n"+install.Read(t, m.claudeMd())+"below\n")
		},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			move(t, m, "v0.1.0")
			change(t, m)
			out, err := m.run(t, "uninstall")
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(out, "edited") {
				t.Errorf("output %q should name no edit", out)
			}
			if _, err := os.Lstat(m.edited()); !os.IsNotExist(err) {
				t.Errorf("edited: %v, want none", err)
			}
		})
	}
}

func TestADSStoreIsNotAnEdit(t *testing.T) {
	_, move := twoVersions(t)
	m := newMachine(t)
	move(t, m, "v0.1.0")
	openInFinder := func() {
		install.Write(t, m.skills("yun-tdd/.DS_Store"), "finder")
		install.Write(t, m.skills("yun-tdd/refs/.DS_Store"), "finder")
		install.Write(t, m.skills("yun-implement/.DS_Store"), "finder")
	}

	openInFinder()
	if out := move(t, m, "v0.1.0"); strings.Contains(out, "edited") {
		t.Errorf("install output %q should name no edit", out)
	}
	if _, err := os.Lstat(m.edited()); !os.IsNotExist(err) {
		t.Errorf("edited: %v, want none", err)
	}

	openInFinder()
	install.Write(t, m.skills("yun-implement/SKILL.md"), "my implement")
	out, err := m.run(t, "uninstall")
	if err != nil {
		t.Fatal(err)
	}
	if notice := keptNotice(m.skills("yun-implement"), m.edited("v0.1.0/yun-implement")); !strings.Contains(out, notice) {
		t.Errorf("output %q should say %q", out, notice)
	}
	if got := install.Read(t, m.edited("v0.1.0/yun-implement/SKILL.md")); got != "my implement" {
		t.Errorf("the copy = %q", got)
	}
	if entries, _ := os.ReadDir(m.edited("v0.1.0")); len(entries) != 1 {
		t.Errorf("copies = %v, want only yun-implement", entries)
	}
}

func TestALinkInASkillIsKeptAsALink(t *testing.T) {
	_, move := twoVersions(t)
	m := newMachine(t)
	move(t, m, "v0.1.0")
	mine := t.TempDir()
	install.Write(t, filepath.Join(mine, "SKILL.md"), "mine")
	remove(t, m.skills("yun-implement"))
	for link, target := range map[string]string{
		m.skills("yun-implement"):       mine,
		m.skills("yun-tdd/mine"):        mine,
		m.skills("yun-tdd/dangling.md"): "nowhere",
	} {
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := m.run(t, "uninstall"); err != nil {
		t.Fatal(err)
	}
	assertSame(t, map[string]string{
		".":                    "dir",
		"yun-implement":        "-> " + mine,
		"yun-tdd":              "dir",
		"yun-tdd/SKILL.md":     "tdd -rw-r--r--",
		"yun-tdd/refs":         "dir",
		"yun-tdd/refs/deep.md": "deep -rw-r--r--",
		"yun-tdd/mine":         "-> " + mine,
		"yun-tdd/dangling.md":  "-> nowhere",
	}, install.Snapshot(t, m.edited("v0.1.0")))
	if got := install.Read(t, filepath.Join(mine, "SKILL.md")); got != "mine" {
		t.Errorf("the linked file = %q", got)
	}
}

func TestAnEditThatCannotBeKeptStopsTheRun(t *testing.T) {
	yunque, move := twoVersions(t)
	for name, c := range map[string]struct {
		setup func(t *testing.T, m machine)
		want  func(m machine) string
	}{
		"a file where the copies go": {
			func(t *testing.T, m machine) { install.Write(t, m.edited("v0.1.0"), "a file") },
			func(m machine) string { return m.edited("v0.1.0") },
		},
		"a lock whose version is a path": {
			func(t *testing.T, m machine) {
				install.Write(t, m.lock(), strings.Replace(install.Read(t, m.lock()), `"v0.1.0"`, `"../../.."`, 1))
			},
			func(m machine) string { return m.lock() },
		},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			move(t, m, "v0.1.0")
			install.Write(t, m.skills("yun-tdd/SKILL.md"), "my tdd")
			c.setup(t, m)
			before := m.snapshot(t)
			for _, args := range [][]string{{"install", "--yunque", yunque}, {"uninstall"}} {
				_, err := m.run(t, args...)
				if err == nil {
					t.Fatalf("%v: expected an error", args)
				}
				for _, want := range []string{c.want(m), "nothing was changed"} {
					if !strings.Contains(err.Error(), want) {
						t.Errorf("%v: error %q should mention %q", args, err, want)
					}
				}
				assertSame(t, before, m.snapshot(t))
			}
		})
	}
}

func TestAFolderOfCopiesTheUserEmptiedGoesWithTheUninstall(t *testing.T) {
	_, move := twoVersions(t)
	m := newMachine(t)
	start := m.snapshot(t)
	move(t, m, "v0.1.0")
	install.Write(t, m.skills("yun-tdd/SKILL.md"), "my tdd")
	move(t, m, "v0.2.0")
	remove(t, m.edited("v0.1.0/yun-tdd"))
	if _, err := m.run(t, "uninstall"); err != nil {
		t.Fatal(err)
	}
	assertSame(t, start, m.snapshot(t))
}
