package cli

import (
	"errors"
	"flag"
	"fmt"
	"io"

	"github.com/matiinchauspe/fragua"
	"github.com/matiinchauspe/fragua/internal/install"
)

const defaultYunqueSource = "https://github.com/matiinchauspe/yunque.git"

const usage = `usage:
  fragua install [--version <version-or-sha>] [--yunque <url-or-path>]
  fragua install --dev <yunque-folder>
  fragua install --repo <path> --version <yunque-sha> [--check-name <check-run-name>] [--yunque <url-or-path>]
  fragua uninstall

install puts Yunque's skills in ~/.claude/skills and its usage rules in ~/.claude/CLAUDE.md, and in Cursor's rules when ~/.cursor exists; uninstall takes them off again. install --repo puts the factory into a repo instead.

With no --version, install picks the latest published one. Running it again moves this machine to the version asked for, older or newer.

install --dev is for developing Yunque: it makes each installed skill a link into that folder, so an edit there is what the next session loads. Run it again after adding or removing a skill, or changing the usage rules in its AGENTS.md. To leave it, install a version or uninstall.

An installed skill or usage rule you edited is copied to $YUN_HOME/.fragua/edited (YUN_HOME is ~/.yun when unset) before install or uninstall replaces or removes it.

--check-name is the check run name as the check-runs API reports it: the job's name: if it sets one, else its id, plus the matrix suffix (e.g. build or build (ubuntu-latest, 20)), not the "Workflow / job" name GitHub's checks list shows`

func Run(args []string, version string, in io.Reader, out, errOut io.Writer) error {
	if len(args) == 0 {
		return errors.New(usage)
	}
	switch args[0] {
	case "install":
		return runInstall(args[1:], version, in, out, errOut)
	case "uninstall":
		return runUninstall(args[1:], out, errOut)
	}
	return errors.New(usage)
}

func runUninstall(args []string, out, errOut io.Writer) error {
	fs := flag.NewFlagSet("uninstall", flag.ContinueOnError)
	fs.SetOutput(errOut)
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q\n%s", fs.Arg(0), usage)
	}
	return install.Uninstall(out)
}

func runInstall(args []string, version string, in io.Reader, out, errOut io.Writer) error {
	fs := flag.NewFlagSet("install", flag.ContinueOnError)
	fs.SetOutput(errOut)
	repo := fs.String("repo", "", "target repo to install the factory into; without it, Yunque is installed on this machine")
	yunqueVersion := fs.String("version", "", "Yunque version (vX.Y.Z) or commit sha to install, the latest published version when missing; with --repo, a commit sha, required")
	check := fs.String("check-name", "", "check run name of the repo's required PR check, as the check-runs API reports it: the job's name: if it sets one, else its id, plus the matrix suffix (e.g. build or build (ubuntu-latest, 20)), not the \"Workflow / job\" name GitHub's checks list shows; asked for when missing")
	source := fs.String("yunque", defaultYunqueSource, "where the Yunque repo is cloned from")
	dev := fs.String("dev", "", "for developing Yunque: the Yunque folder to link this machine's skills to")
	if err := fs.Parse(args); err != nil {
		return err
	}
	given := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { given[f.Name] = true })
	// An unset variable in a script must not turn into another install.
	for _, name := range []string{"dev", "repo", "version"} {
		if given[name] && fs.Lookup(name).Value.String() == "" {
			return fmt.Errorf("--%s is empty\n%s", name, usage)
		}
	}
	for _, name := range []string{"repo", "version", "yunque"} {
		if given["dev"] && given[name] {
			return fmt.Errorf("--dev cannot be combined with --%s\n%s", name, usage)
		}
	}
	if !given["repo"] {
		if given["check-name"] {
			return fmt.Errorf("--check-name needs --repo\n%s", usage)
		}
		if fs.NArg() > 0 {
			return fmt.Errorf("unexpected argument %q\n%s", fs.Arg(0), usage)
		}
		return install.Global(install.GlobalOptions{
			YunqueSource:  *source,
			YunqueVersion: *yunqueVersion,
			DevFolder:     *dev,
			FraguaVersion: version,
			Out:           out,
		})
	}
	if !given["version"] {
		return fmt.Errorf("--version is required with --repo\n%s", usage)
	}
	return install.Run(install.Options{
		Repo:          *repo,
		YunqueSource:  *source,
		YunqueVersion: *yunqueVersion,
		CheckName:     *check,
		FraguaVersion: version,
		CrisolVersion: fragua.CrisolVersion,
		Assets:        fragua.Assets,
		In:            in,
		Out:           out,
	})
}
