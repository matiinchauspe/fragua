package install_test

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/matiinchauspe/fragua/internal/install"
)

var notPutBack = regexp.MustCompile(`(?m)^rollback: (\S+) could not be put back: .*; its previous content is at (\S+), so move it back by hand$`)

func TestARollbackThatFailsKeepsWhatItCouldNotPutBack(t *testing.T) {
	yunque := changedYunque(t, func(dir string) {
		install.Write(t, filepath.Join(dir, "skills/yun-review-work/SKILL.md"), "review")
	})
	publishV2(t, yunque)
	installV1 := func(t *testing.T, m machine) {
		t.Helper()
		if _, err := m.run(t, "install", "--version", "v0.1.0", "--yunque", yunque); err != nil {
			t.Fatal(err)
		}
	}
	sha := install.Git(t, yunque, "rev-parse", "HEAD")
	factory := func(m machine) []string {
		return []string{"install", "--repo", m.home, "--version", sha, "--check-name", "build", "--yunque", yunque}
	}
	for name, c := range map[string]struct {
		setup func(t *testing.T, m machine)
		args  func(m machine) []string
	}{
		"fresh install": {
			personalRulesAndCursor,
			func(machine) []string { return []string{"install", "--version", "v0.1.0", "--yunque", yunque} },
		},
		"update": {
			func(t *testing.T, m machine) {
				personalRulesAndCursor(t, m)
				installV1(t, m)
			},
			func(machine) []string { return []string{"install", "--version", "v0.2.0", "--yunque", yunque} },
		},
		"uninstall": {
			func(t *testing.T, m machine) {
				personalRulesAndCursor(t, m)
				installV1(t, m)
			},
			func(machine) []string { return []string{"uninstall"} },
		},
		"factory install over an earlier one": {
			func(t *testing.T, m machine) {
				install.Write(t, filepath.Join(m.home, ".crisol/config.toml"), "gates = [\"true\"]\n")
				if _, err := m.run(t, factory(m)...); err != nil {
					t.Fatal(err)
				}
			},
			factory,
		},
	} {
		t.Run(name, func(t *testing.T) {
			kept := 0
			for failFrom := 1; ; failFrom++ {
				m := newMachine(t)
				c.setup(t, m)
				before := m.snapshot(t)
				restore := install.FailRenamesFrom(t, failFrom)
				_, err := m.run(t, c.args(m)...)
				restore()
				if err == nil {
					if kept == 0 {
						t.Error("no rollback ever had something to put back")
					}
					return
				}
				if !errors.Is(err, install.ErrInjected) {
					t.Fatalf("failFrom %d: %v", failFrom, err)
				}
				for _, found := range notPutBack.FindAllStringSubmatch(err.Error(), -1) {
					kept++
					if err := os.Rename(found[2], found[1]); err != nil {
						t.Errorf("failFrom %d: the error names a copy that is not there: %v", failFrom, err)
					}
				}
				after := m.snapshot(t)
				for p, v := range after {
					if strings.Contains(p, ".fragua-stage-") {
						if v != "dir" {
							t.Errorf("failFrom %d: %s stayed, and the error does not name it", failFrom, p)
						}
						delete(after, p)
					}
				}
				assertSame(t, before, after)
			}
		})
	}
}
