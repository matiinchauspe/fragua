package install_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/matiinchauspe/fragua/internal/install"
)

const (
	openMarker = "<!-- fragua:yunque -->"
	shutMarker = "<!-- /fragua:yunque -->"

	usageRegion = "<!-- yunque:usage -->\nrules\n<!-- /yunque:usage -->\n"

	usageScript = `#!/bin/sh
mdc= skills=
while [ $# -gt 1 ]; do
  case "$1" in
    --mdc) mdc=1; shift ;;
    --skills) skills=$2; shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
grep -q '^<!-- yunque:usage -->$' "$1/AGENTS.md" || { echo "AGENTS.md has no usage region" >&2; exit 1; }
[ -z "$mdc" ] || printf '%s\n' --- 'alwaysApply: true' --- ''
printf 'Contracts sit in %s/_yun-shared/.\n' "$skills"
`
)

func usageRules(m machine) string {
	return "Contracts sit in " + m.home + "/.claude/skills/_yun-shared/.\n"
}

func usageBlock(m machine) string {
	return openMarker + "\n" + usageRules(m) + shutMarker + "\n"
}

func (m machine) claudeMd() string  { return filepath.Join(m.home, ".claude", "CLAUDE.md") }
func (m machine) cursorMdc() string { return filepath.Join(m.home, ".cursor", "rules", "yunque.mdc") }

func personalRulesAndCursor(t *testing.T, m machine) {
	t.Helper()
	install.Write(t, m.claudeMd(), "# Mine\n\nBe brief.\n")
	install.Write(t, filepath.Join(m.home, ".cursor/argv.json"), "{}")
}

func changedYunque(t *testing.T, change func(dir string)) string {
	t.Helper()
	dir, _ := yunqueRepo(t)
	change(dir)
	install.Git(t, dir, "add", ".")
	install.Git(t, dir, "commit", "-qm", "change")
	install.Git(t, dir, "tag", "-f", "v0.1.0")
	return dir
}

func installed(t *testing.T, m machine) {
	t.Helper()
	yunque, _ := yunqueRepo(t)
	if _, err := m.run(t, "install", "--version", "v0.1.0", "--yunque", yunque); err != nil {
		t.Fatal(err)
	}
}

func TestInstallAddsTheUsageRulesAndUninstallRestoresTheConfigExactly(t *testing.T) {
	other := "<!-- other:tool -->\ntheirs\n<!-- /other:tool -->\n"
	for name, c := range map[string]struct{ before, between string }{
		"personal rules":            {"# Mine\n\nBe brief.\n", "\n"},
		"no trailing newline":       {"# Mine", "\n\n"},
		"several trailing newlines": {"# Mine\n\n\n", "\n"},
		"Windows line endings":      {"# Mine\r\n", "\n"},
		"empty":                     {"", ""},
		"another tool's block":      {"# Mine\n" + other, "\n"},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			install.Write(t, m.claudeMd(), c.before)
			// Any usual umask takes bits off this mode.
			if err := os.Chmod(m.claudeMd(), 0o666); err != nil {
				t.Fatal(err)
			}
			before := m.snapshot(t)
			installed(t, m)
			if got, want := install.Read(t, m.claudeMd()), c.before+c.between+usageBlock(m); got != want {
				t.Errorf("CLAUDE.md = %q, want %q", got, want)
			}
			if info, _ := os.Stat(m.claudeMd()); info.Mode().Perm() != 0o666 {
				t.Errorf("CLAUDE.md mode = %v, was 0666", info.Mode().Perm())
			}
			out, err := m.run(t, "uninstall")
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(out, "usage rules in "+m.claudeMd()+"\n") {
				t.Errorf("output %q should say the rules left %s", out, m.claudeMd())
			}
			assertSame(t, before, m.snapshot(t))
		})
	}
}

func TestWhatTheUserSavesWhileYunqueIsBeingRenderedIsKept(t *testing.T) {
	// Cursor's rules are rendered last, so this saves as late as a render can.
	yunque := changedYunque(t, func(dir string) {
		save := "#!/bin/sh\n" + `[ "$1" != --mdc ] || { mkdir -p "$HOME/.claude"; echo saved >>"$HOME/.claude/CLAUDE.md"; }` + "\n"
		install.Write(t, filepath.Join(dir, "scripts/usage-rules"), strings.Replace(usageScript, "#!/bin/sh\n", save, 1))
	})
	for name, c := range map[string]struct {
		setup func(t *testing.T, m machine)
		want  string
	}{
		"in a file that was there": {personalRulesAndCursor, "# Mine\n\nBe brief.\nsaved\n"},
		"in a file created meanwhile": {func(t *testing.T, m machine) {
			install.Write(t, filepath.Join(m.home, ".cursor/argv.json"), "{}")
		}, "saved\n"},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			c.setup(t, m)
			if _, err := m.run(t, "install", "--version", "v0.1.0", "--yunque", yunque); err != nil {
				t.Fatal(err)
			}
			if got, want := install.Read(t, m.claudeMd()), c.want+"\n"+usageBlock(m); got != want {
				t.Errorf("CLAUDE.md = %q, want %q", got, want)
			}
			if _, err := m.run(t, "uninstall"); err != nil {
				t.Fatal(err)
			}
			if got := install.Read(t, m.claudeMd()); got != c.want {
				t.Errorf("CLAUDE.md after the uninstall = %q, want %q", got, c.want)
			}
		})
	}
}

func TestUninstallDeletesAClaudeMdTheInstallCreated(t *testing.T) {
	noClaude := func(*testing.T, machine) {}
	for name, c := range map[string]struct{ setup, edit func(t *testing.T, m machine) }{
		"no .claude": {setup: noClaude},
		"a .claude with no CLAUDE.md": {setup: func(t *testing.T, m machine) {
			install.Write(t, filepath.Join(m.home, ".claude/settings.json"), "{}")
		}},
		"the block already deleted by hand": {
			setup: noClaude,
			edit:  func(t *testing.T, m machine) { install.Write(t, m.claudeMd(), "") },
		},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			c.setup(t, m)
			before := m.snapshot(t)
			installed(t, m)
			if got := install.Read(t, m.claudeMd()); got != usageBlock(m) {
				t.Errorf("CLAUDE.md = %q", got)
			}
			if c.edit != nil {
				c.edit(t, m)
			}
			out, err := m.run(t, "uninstall")
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(out, "  "+m.claudeMd()+"\n") {
				t.Errorf("output %q should list %s", out, m.claudeMd())
			}
			assertSame(t, before, m.snapshot(t))
		})
	}
}

func TestCursorGetsTheSameRulesOnlyWhenItIsPresent(t *testing.T) {
	for name, setup := range map[string]func(t *testing.T, m machine){
		"no rules folder": func(t *testing.T, m machine) {},
		"rules of the user's own": func(t *testing.T, m machine) {
			install.Write(t, filepath.Join(m.home, ".cursor/rules/mine.mdc"), "mine")
		},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			personalRulesAndCursor(t, m)
			setup(t, m)
			before := m.snapshot(t)
			installed(t, m)
			want := "---\nalwaysApply: true\n---\n\n" + usageRules(m)
			if got := install.Read(t, m.cursorMdc()); got != want {
				t.Errorf("yunque.mdc = %q, want %q", got, want)
			}
			out, err := m.run(t, "uninstall")
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(out, m.cursorMdc()+"\n") {
				t.Errorf("output %q should list %s", out, m.cursorMdc())
			}
			assertSame(t, before, m.snapshot(t))
		})
	}
	t.Run("without Cursor", func(t *testing.T) {
		m := newMachine(t)
		installed(t, m)
		if _, err := os.Lstat(filepath.Join(m.home, ".cursor")); !os.IsNotExist(err) {
			t.Errorf(".cursor: %v, want it absent", err)
		}
	})
}

func TestLockRecordsTheUsageRules(t *testing.T) {
	m := newMachine(t)
	personalRulesAndCursor(t, m)
	installed(t, m)
	var lock struct {
		UsageBlock struct{ Hash string }
		CursorRule string
	}
	if err := json.Unmarshal([]byte(install.Read(t, m.lock())), &lock); err != nil {
		t.Fatal(err)
	}
	if want := hashOf(usageBlock(m)); lock.UsageBlock.Hash != want {
		t.Errorf("block hash = %q, want %q", lock.UsageBlock.Hash, want)
	}
	if want := hashOf(install.Read(t, m.cursorMdc())); lock.CursorRule != want {
		t.Errorf("yunque.mdc hash = %q, want %q", lock.CursorRule, want)
	}
}

func TestTextTheUserAddsOutsideTheBlockSurvivesTheUninstall(t *testing.T) {
	for name, c := range map[string]struct {
		before string
		edit   func(installed string) string
		want   string
	}{
		"after the block": {
			"# Mine\n", func(s string) string { return s + "later\n" }, "# Mine\n\nlater\n",
		},
		"after the block, over a file with no trailing newline": {
			"# Mine", func(s string) string { return s + "later\n" }, "# Mine\n\nlater\n",
		},
		"right above the block": {
			"# Mine\n", func(s string) string { return strings.Replace(s, openMarker, "later\n"+openMarker, 1) }, "# Mine\n\nlater\n",
		},
		"in their own rules": {
			"# Mine\n", func(s string) string { return "# Ours\n" + strings.TrimPrefix(s, "# Mine\n") }, "# Ours\n",
		},
		"another tool's block": {
			"", func(s string) string { return s + "<!-- other -->\nx\n<!-- /other -->\n" }, "<!-- other -->\nx\n<!-- /other -->\n",
		},
		"the block deleted by hand": {
			"# Mine\n", func(string) string { return "# Mine\nlater" }, "# Mine\nlater",
		},
		"the last newline stripped by an editor": {
			"# Mine\n", func(s string) string { return strings.TrimSuffix(s, "\n") }, "# Mine\n",
		},
		"an empty file that was there, emptied again": {
			"", func(string) string { return "" }, "",
		},
		"a marker quoted inside a line": {
			"see `" + openMarker + "`\n", func(s string) string { return s }, "see `" + openMarker + "`\n",
		},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			install.Write(t, m.claudeMd(), c.before)
			installed(t, m)
			install.Write(t, m.claudeMd(), c.edit(install.Read(t, m.claudeMd())))
			if _, err := m.run(t, "uninstall"); err != nil {
				t.Fatal(err)
			}
			if got := install.Read(t, m.claudeMd()); got != c.want {
				t.Errorf("CLAUDE.md = %q, want %q", got, c.want)
			}
		})
	}
	t.Run("in a file the install created", func(t *testing.T) {
		m := newMachine(t)
		installed(t, m)
		install.Write(t, m.claudeMd(), install.Read(t, m.claudeMd())+"later\n")
		if _, err := m.run(t, "uninstall"); err != nil {
			t.Fatal(err)
		}
		if got := install.Read(t, m.claudeMd()); got != "later\n" {
			t.Errorf("CLAUDE.md = %q", got)
		}
	})
}

func TestUninstallRefusesAClaudeMdItCannotEditSafely(t *testing.T) {
	for name, c := range map[string]struct {
		change func(t *testing.T, m machine)
		want   string
	}{
		"one marker gone": {func(t *testing.T, m machine) {
			install.Write(t, m.claudeMd(), strings.Replace(install.Read(t, m.claudeMd()), shutMarker, "", 1))
		}, "without " + shutMarker},
		"a symlink now": {func(t *testing.T, m machine) {
			moved := filepath.Join(m.home, "dotfiles.md")
			if err := os.Rename(m.claudeMd(), moved); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(moved, m.claudeMd()); err != nil {
				t.Fatal(err)
			}
		}, "symlink"},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMachine(t)
			installed(t, m)
			c.change(t, m)
			before := m.snapshot(t)
			_, err := m.run(t, "uninstall")
			if err == nil || !strings.Contains(err.Error(), c.want) || !strings.Contains(err.Error(), m.claudeMd()) {
				t.Errorf("error %v should name %s and %q", err, m.claudeMd(), c.want)
			}
			assertSame(t, before, m.snapshot(t))
		})
	}
}

func TestUninstallSkipsRulesThatAreAlreadyGone(t *testing.T) {
	m := newMachine(t)
	personalRulesAndCursor(t, m)
	installed(t, m)
	for _, p := range []string{m.claudeMd(), filepath.Join(m.home, ".cursor")} {
		if err := os.RemoveAll(p); err != nil {
			t.Fatal(err)
		}
	}
	out, err := m.run(t, "uninstall")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, m.claudeMd()) || strings.Contains(out, m.cursorMdc()) {
		t.Errorf("listed rules that were already gone: %q", out)
	}
}

func TestSettingsJsonIsNeverWritten(t *testing.T) {
	m := newMachine(t)
	settings := filepath.Join(m.home, ".claude", "settings.json")
	install.Write(t, settings, `{"tui": "default"}`)
	stat := func() os.FileInfo {
		info, err := os.Lstat(settings)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	before := stat()
	installed(t, m)
	if _, err := m.run(t, "uninstall"); err != nil {
		t.Fatal(err)
	}
	if after := stat(); !os.SameFile(before, after) || !before.ModTime().Equal(after.ModTime()) {
		t.Error("settings.json was rewritten")
	}
	if got := install.Read(t, settings); got != `{"tui": "default"}` {
		t.Errorf("settings.json = %q", got)
	}
}
