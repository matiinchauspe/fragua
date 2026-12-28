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

func (m machine) link(t *testing.T, yunque string) string {
	t.Helper()
	out, err := m.run(t, "install", "--dev", yunque)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func linksInto(yunque string, skills ...string) map[string]string {
	links := map[string]string{".": "dir"}
	for _, name := range skills {
		links[name] = "-> " + filepath.Join(yunque, "skills", name)
	}
	return links
}

func TestDevLinksTheSkillsToTheFolderAndRecordsIt(t *testing.T) {
	yunque, _ := yunqueRepo(t)
	m := newMachine(t)
	personalRulesAndCursor(t, m)
	t.Chdir(filepath.Dir(yunque))
	out := m.link(t, filepath.Base(yunque))
	if !strings.Contains(out, yunque) || !strings.Contains(out, "linked") {
		t.Errorf("output %q should say it linked %s", out, yunque)
	}
	assertSame(t, linksInto(yunque, "yun-tdd", "yun-implement", "_yun-shared"), install.Snapshot(t, m.skills()))

	install.Write(t, filepath.Join(yunque, "skills/yun-tdd/SKILL.md"), "tdd in progress")
	if got := install.Read(t, m.skills("yun-tdd/SKILL.md")); got != "tdd in progress" {
		t.Errorf("the skill reads %q after an edit in the folder", got)
	}
	if got, want := install.Read(t, m.claudeMd()), "# Mine\n\nBe brief.\n\n"+usageBlock(m); got != want {
		t.Errorf("CLAUDE.md = %q, want %q", got, want)
	}
	if got := install.Read(t, m.cursorMdc()); !strings.HasSuffix(got, usageRules(m)) {
		t.Errorf("yunque.mdc = %q, want the folder's rules", got)
	}

	var lock struct {
		Version, Linked string
		Skills          map[string]any
	}
	if err := json.Unmarshal([]byte(install.Read(t, m.lock())), &lock); err != nil {
		t.Fatal(err)
	}
	if lock.Version != "dev" || lock.Linked != yunque || len(lock.Skills) != 3 {
		t.Errorf("lock = %+v, want version dev, linked to %s", lock, yunque)
	}
}

func TestDevAgainPicksUpNewRulesAndSkills(t *testing.T) {
	yunque, _ := yunqueRepo(t)
	m := newMachine(t)
	personalRulesAndCursor(t, m)
	start := m.snapshot(t)
	m.link(t, yunque)
	publishV2(t, yunque)
	m.link(t, yunque)
	assertSame(t, linksInto(yunque, "yun-tdd", "yun-grow", "_yun-shared"), install.Snapshot(t, m.skills()))
	for _, p := range []string{m.claudeMd(), m.cursorMdc()} {
		if got := install.Read(t, p); !strings.Contains(got, "Now contracts sit") {
			t.Errorf("%s = %q, want the folder's new rules", p, got)
		}
	}

	other, _ := yunqueRepo(t)
	m.link(t, other)
	assertSame(t, linksInto(other, "yun-tdd", "yun-implement", "_yun-shared"), install.Snapshot(t, m.skills()))
	if _, err := m.run(t, "uninstall"); err != nil {
		t.Fatal(err)
	}
	assertSame(t, start, m.snapshot(t))
}

func TestDevIsRefusedWithNothingChanged(t *testing.T) {
	yunque, move := twoVersions(t)
	missing := filepath.Join(t.TempDir(), "gone")
	file := filepath.Join(t.TempDir(), "file")
	install.Write(t, file, "file")
	empty := t.TempDir()
	withoutSkills, _ := yunqueRepo(t)
	remove(t, filepath.Join(withoutSkills, "skills/yun-tdd"))
	remove(t, filepath.Join(withoutSkills, "skills/yun-implement"))
	remove(t, filepath.Join(withoutSkills, "skills/yun-sync-repo"))
	withoutScript, _ := yunqueRepo(t)
	remove(t, filepath.Join(withoutScript, "scripts"))
	withoutRegion, _ := yunqueRepo(t)
	install.Write(t, filepath.Join(withoutRegion, "AGENTS.md"), "agents\n")

	m := newMachine(t)
	move(t, m, "v0.1.0")
	install.Write(t, m.skills("yun-tdd/SKILL.md"), "my tdd")
	install.Write(t, m.skills("yun-grow/SKILL.md"), "by hand")
	before := m.snapshot(t)
	for name, c := range map[string]struct {
		args []string
		want []string
	}{
		"a folder that is not there":  {[]string{missing}, []string{missing, "root of a Yunque checkout", "nothing was changed"}},
		"a file":                      {[]string{file}, []string{file, "not a folder", "nothing was changed"}},
		"a folder of something else":  {[]string{empty}, []string{empty, "no skills/_yun-shared", "nothing was changed"}},
		"the skills folder itself":    {[]string{filepath.Join(yunque, "skills")}, []string{"root of a Yunque checkout", "nothing was changed"}},
		"a Yunque with no skill":      {[]string{withoutSkills}, []string{withoutSkills, "no skills/yun-*", "nothing was changed"}},
		"a Yunque with no script":     {[]string{withoutScript}, []string{withoutScript, "no scripts/usage-rules", "nothing was changed"}},
		"a Yunque with no region":     {[]string{withoutRegion}, []string{withoutRegion, "no usage region", "nothing was changed"}},
		"a skill fragua did not put":  {[]string{yunque}, []string{m.skills("yun-grow"), "move or delete", "nothing was changed"}},
		"an empty --dev":              {[]string{""}, []string{"--dev is empty"}},
		"--dev together with a repo":  {[]string{yunque, "--repo", empty}, []string{"--dev cannot be combined with --repo"}},
		"--dev together with version": {[]string{yunque, "--version", "v0.1.0"}, []string{"--dev cannot be combined with --version"}},
		"--dev together with yunque":  {[]string{yunque, "--yunque", yunque}, []string{"--dev cannot be combined with --yunque"}},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := m.run(t, append([]string{"install", "--dev"}, c.args...)...)
			if err == nil {
				t.Fatal("expected an error")
			}
			for _, want := range c.want {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("error %q should mention %q", err, want)
				}
			}
			assertSame(t, before, m.snapshot(t))
		})
	}
}

func TestDevKeepsAnEditedSkillBeforeLinkingOverIt(t *testing.T) {
	yunque, move := twoVersions(t)
	m := newMachine(t)
	move(t, m, "v0.1.0")
	install.Write(t, m.skills("yun-tdd/SKILL.md"), "my tdd")
	out := m.link(t, yunque)
	if notice := keptNotice(m.skills("yun-tdd"), m.edited("v0.1.0/yun-tdd")); !strings.Contains(out, notice) {
		t.Errorf("output %q should say %q", out, notice)
	}
	if got := install.Read(t, m.edited("v0.1.0/yun-tdd/SKILL.md")); got != "my tdd" {
		t.Errorf("the copy = %q", got)
	}
	assertSame(t, linksInto(yunque, "yun-tdd", "yun-grow", "_yun-shared"), install.Snapshot(t, m.skills()))
}

func TestWhatReplacedALinkIsKept(t *testing.T) {
	yunque, move := twoVersions(t)
	m := newMachine(t)
	m.link(t, yunque)
	remove(t, m.skills("yun-tdd"))
	install.Write(t, m.skills("yun-tdd/SKILL.md"), "my tdd")
	remove(t, m.skills("yun-grow"))
	mine := t.TempDir()
	if err := os.Symlink(mine, m.skills("yun-grow")); err != nil {
		t.Fatal(err)
	}
	move(t, m, "v0.2.0")
	assertSame(t, map[string]string{
		".":                "dir",
		"yun-tdd":          "dir",
		"yun-tdd/SKILL.md": "my tdd -rw-r--r--",
		"yun-grow":         "-> " + mine,
	}, install.Snapshot(t, m.edited("dev")))
}

func TestLeavingDevRemovesTheLinksAndNeverTouchesTheFolder(t *testing.T) {
	_, move := twoVersions(t)
	for name, folderGone := range map[string]bool{"with the folder there": false, "with the folder gone": true} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			personalRulesAndCursor(t, m)
			start := m.snapshot(t)
			move(t, m, "v0.2.0")
			published := m.snapshot(t)

			leave := func(run func() string) {
				t.Helper()
				folder, _ := yunqueRepo(t)
				m.link(t, folder)
				install.Write(t, filepath.Join(folder, "skills/yun-tdd/SKILL.md"), "tdd in progress")
				before := install.Snapshot(t, folder)
				if folderGone {
					remove(t, folder)
				}
				if out := run(); strings.Contains(out, "edited") {
					t.Errorf("output %q should name no edit", out)
				}
				if !folderGone {
					assertSame(t, before, install.Snapshot(t, folder))
				}
			}
			leave(func() string {
				out := move(t, m, "v0.2.0")
				if !strings.Contains(out, "Yunque dev → v0.2.0") {
					t.Errorf("output %q should say it left dev", out)
				}
				return out
			})
			assertSame(t, published, m.snapshot(t))
			leave(func() string {
				out, err := m.run(t, "uninstall")
				if err != nil {
					t.Fatal(err)
				}
				if !strings.Contains(out, m.skills("yun-tdd")+"\n") {
					t.Errorf("output %q should list %s", out, m.skills("yun-tdd"))
				}
				return out
			})
			assertSame(t, start, m.snapshot(t))
		})
	}
}

func TestFailureAtAnyStepOfSwitchingToDevOrBackLeavesTheEarlierStateWhole(t *testing.T) {
	yunque, move := twoVersions(t)
	m := newMachine(t)
	personalRulesAndCursor(t, m)
	move(t, m, "v0.1.0")
	folder := install.Snapshot(t, yunque)
	for _, c := range []struct {
		name  string
		edit  func(t *testing.T, m machine)
		args  []string
		steps int
	}{
		{"to dev", editSkillAndRules, []string{"install", "--dev", yunque}, 15},
		{
			"back to a published version",
			func(t *testing.T, m machine) { install.Write(t, m.cursorMdc(), "my rules") },
			[]string{"install", "--version", "v0.1.0", "--yunque", yunque}, 13,
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			c.edit(t, m)
			before := m.snapshot(t)
			for failAt := 1; !t.Failed(); failAt++ {
				restore := install.FailRename(t, failAt)
				_, err := m.run(t, c.args...)
				restore()
				if err == nil {
					if failAt-1 != c.steps {
						t.Errorf("the switch took %d steps, want %d", failAt-1, c.steps)
					}
					return
				}
				if !errors.Is(err, install.ErrInjected) {
					t.Fatalf("failAt %d: %v", failAt, err)
				}
				assertSame(t, before, m.snapshot(t))
				assertSame(t, folder, install.Snapshot(t, yunque))
			}
		})
	}
}
