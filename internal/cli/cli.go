// Package cli parses the fragua command line and hands it to the installer.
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

const usage = `usage: fragua install --repo <path> --version <yunque-sha> [--check-name <check-run-name>] [--yunque <url-or-path>]

--check-name is the check run name as the check-runs API reports it: the job's name: if it sets one, else its id, plus the matrix suffix (e.g. build or build (ubuntu-latest, 20)), not the "Workflow / job" name GitHub's checks list shows`

func Run(args []string, version string, in io.Reader, out, errOut io.Writer) error {
	if len(args) == 0 || args[0] != "install" {
		return errors.New(usage)
	}
	fs := flag.NewFlagSet("install", flag.ContinueOnError)
	fs.SetOutput(errOut)
	repo := fs.String("repo", "", "target repo to install the factory into")
	sha := fs.String("version", "", "Yunque sha the skills are vendored from")
	check := fs.String("check-name", "", "check run name of the repo's required PR check, as the check-runs API reports it: the job's name: if it sets one, else its id, plus the matrix suffix (e.g. build or build (ubuntu-latest, 20)), not the \"Workflow / job\" name GitHub's checks list shows; asked for when missing")
	source := fs.String("yunque", defaultYunqueSource, "where the Yunque repo is cloned from")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	// Only --repo exists today: the global install is a separate effort, and
	// guessing at it here would write into ~/.claude without a design for it.
	if *repo == "" {
		return fmt.Errorf("--repo is required: the global install is not built yet\n%s", usage)
	}
	if *sha == "" {
		return fmt.Errorf("--version is required\n%s", usage)
	}
	return install.Run(install.Options{
		Repo:          *repo,
		YunqueSource:  *source,
		YunqueVersion: *sha,
		CheckName:     *check,
		FraguaVersion: version,
		CrisolVersion: fragua.CrisolVersion,
		Assets:        fragua.Assets,
		In:            in,
		Out:           out,
	})
}
