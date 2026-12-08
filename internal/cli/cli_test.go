package cli

import (
	"bytes"
	"strings"
	"testing"
)

func TestInstallRequiresRepoAndVersion(t *testing.T) {
	cases := map[string][]string{
		"no command":      {},
		"no --repo":       {"install", "--version", "abc1234"},
		"no --version":    {"install", "--repo", "."},
		"unknown command": {"uninstall"},
		// Code and workflow ship together: no flag may install one alone.
		"task-only":     {"install", "--repo", ".", "--version", "abc1234", "--tasks-only"},
		"workflow-only": {"install", "--repo", ".", "--version", "abc1234", "--workflow-only"},
	}
	for name, args := range cases {
		err := Run(args, "dev", strings.NewReader(""), &bytes.Buffer{}, &bytes.Buffer{})
		if err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}
