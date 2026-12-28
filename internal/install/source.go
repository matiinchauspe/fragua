package install

import (
	"fmt"
	"os"
	"path/filepath"
)

// No sha when linked: the folder moves on without fragua, so a recorded commit
// would soon be wrong.
type yunqueSource struct{ dir, version, sha, linked, label string }

func (y yunqueSource) origin() string {
	if y.linked != "" {
		return "linked to " + y.linked
	}
	return y.sha
}

func (y yunqueSource) put(skill, dst string) error {
	src := filepath.Join(y.dir, "skills", skill)
	if y.linked != "" {
		return os.Symlink(src, dst)
	}
	return copyDisk(src, dst)
}

func openPublished(o GlobalOptions) (y yunqueSource, cleanup func(), err error) {
	version := o.YunqueVersion
	if version == "" {
		if version, err = latestVersion(o.YunqueSource); err != nil {
			return y, nil, err
		}
	}
	rev, label := version, "commit "+version
	isTag := versionPattern.MatchString(version)
	if isTag {
		rev, label = "refs/tags/"+version, "version "+version
	}
	dir, sha, cleanup, err := fetchYunque(o.YunqueSource, rev, label)
	if err != nil {
		return y, nil, err
	}
	if !isTag {
		version = sha[:7]
	}
	return yunqueSource{dir: dir, version: version, sha: sha, label: "yunque@" + sha}, cleanup, nil
}

func openLinked(o GlobalOptions) (y yunqueSource, cleanup func(), err error) {
	dir, err := filepath.Abs(o.DevFolder)
	if err != nil {
		return y, nil, err
	}
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		return y, nil, fmt.Errorf("--dev %s is not a folder; give the root of a Yunque checkout; nothing was changed", dir)
	}
	label := "cannot link to " + dir + ", which must be the root of a Yunque checkout"
	return yunqueSource{dir: dir, version: "dev", linked: dir, label: label}, func() {}, nil
}
