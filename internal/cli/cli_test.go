package cli

import (
	"bytes"
	"os"
	"strings"
	"testing"
)

func TestInvalidCommandLinesAreRefused(t *testing.T) {
	cases := map[string][]string{
		"no command":                     {},
		"unknown command":                {"frobnicate"},
		"empty --version":                {"install", "--version", ""},
		"no --version with --repo":       {"install", "--repo", "."},
		"empty --repo":                   {"install", "--repo", "", "--version", "abc1234"},
		"--check-name without --repo":    {"install", "--version", "abc1234", "--check-name", "build"},
		"stray argument to install":      {"install", "--version", "abc1234", "extra"},
		"stray argument to uninstall":    {"uninstall", "yun-tdd"},
		"neither a version nor a sha":    {"install", "--version", "main"},
		"a version without its v":        {"install", "--version", "0.1.0"},
		"a version tag, but with --repo": {"install", "--repo", ".", "--version", "v0.1.0"},
		// Code and workflow ship together: no flag may install one alone.
		"task-only":     {"install", "--repo", ".", "--version", "abc1234", "--tasks-only"},
		"workflow-only": {"install", "--repo", ".", "--version", "abc1234", "--workflow-only"},
	}
	for name, args := range cases {
		t.Run(name, func(t *testing.T) {
			home, yunHome := t.TempDir(), t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("YUN_HOME", yunHome)
			// A refusal that comes too late must fail here, not reach the network.
			if len(args) > 0 && args[0] == "install" {
				args = append([]string{"install", "--yunque", t.TempDir()}, args[1:]...)
			}
			if err := Run(args, "dev", strings.NewReader(""), &bytes.Buffer{}, &bytes.Buffer{}); err == nil {
				t.Error("expected an error")
			} else if strings.Contains(err.Error(), "git ") {
				t.Errorf("refused only after trying to fetch: %v", err)
			}
			for _, dir := range []string{home, yunHome} {
				if entries, _ := os.ReadDir(dir); len(entries) != 0 {
					t.Errorf("wrote %v", entries)
				}
			}
		})
	}
}
