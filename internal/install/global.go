package install

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const skillPrefix = "yun-"

// yun-sync-repo only serves the workspace mode that a global install replaces.
var excludedSkills = []string{"yun-sync-repo"}

var versionPattern = regexp.MustCompile(`^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

type GlobalOptions struct {
	YunqueSource  string
	YunqueVersion string
	DevFolder     string
	FraguaVersion string
	Out           io.Writer
}

type machine struct{ claude, skills, claudeMd, cursor, cursorRule, yunHome, lock string }

func thisMachine() (machine, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return machine{}, err
	}
	yunHome := os.Getenv("YUN_HOME")
	if yunHome == "" {
		yunHome = filepath.Join(home, ".yun")
	}
	// The lock records folders by path, and a later run may start elsewhere.
	if yunHome, err = filepath.Abs(yunHome); err != nil {
		return machine{}, err
	}
	claude := filepath.Join(home, ".claude")
	return machine{
		claude:     claude,
		skills:     filepath.Join(claude, "skills"),
		claudeMd:   filepath.Join(claude, "CLAUDE.md"),
		cursor:     filepath.Join(home, ".cursor"),
		cursorRule: filepath.Join(home, ".cursor", "rules", "yunque.mdc"),
		yunHome:    yunHome,
		lock:       filepath.Join(yunHome, ".fragua", "lock"),
	}, nil
}

type globalLock struct {
	Version     string                       `json:"version"`
	Sha         string                       `json:"sha,omitempty"`
	Linked      string                       `json:"linked,omitempty"`
	Fragua      string                       `json:"fragua"`
	Skills      map[string]map[string]string `json:"skills"`
	UsageBlock  usageBlock                   `json:"usageBlock"`
	CursorRule  string                       `json:"cursorRule,omitempty"`
	CreatedDirs []string                     `json:"createdDirs"`
}

func readLock(path string) (*globalLock, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var lock globalLock
	if err := json.Unmarshal(data, &lock); err != nil {
		return nil, fmt.Errorf("%s is not a lock fragua can read, so nothing was changed: %w", path, err)
	}
	// The version names a folder to write in and the skills are folders to delete,
	// so one that is a path would reach outside.
	if !filepath.IsLocal(lock.Version) || lock.Version != filepath.Base(lock.Version) {
		return nil, fmt.Errorf("%s names %q, which is not a Yunque version, so nothing was changed", path, lock.Version)
	}
	for name := range lock.Skills {
		if name != filepath.Base(name) || (name != sharedSkills && !strings.HasPrefix(name, skillPrefix)) {
			return nil, fmt.Errorf("%s names %q, which is not a Yunque skill, so nothing was changed", path, name)
		}
	}
	return &lock, nil
}

func Global(o GlobalOptions) error {
	if o.YunqueVersion != "" && !versionPattern.MatchString(o.YunqueVersion) && !shaPattern.MatchString(o.YunqueVersion) {
		return fmt.Errorf("--version %q is neither a Yunque version (vX.Y.Z) nor a commit sha", o.YunqueVersion)
	}
	m, err := thisMachine()
	if err != nil {
		return err
	}
	if err := checkDirs(m.claude, m.skills, m.cursor, filepath.Dir(m.cursorRule)); err != nil {
		return err
	}
	installed, err := readLock(m.lock)
	if err != nil {
		return err
	}
	config, err := readClaudeMd(m.claudeMd)
	if err != nil {
		return err
	}
	if installed == nil && config.block != "" {
		return fmt.Errorf("%s already has a block between %s and %s, and no lock under YUN_HOME %s records it; delete that block and run the install again, or set YUN_HOME to the one it was installed with; nothing was changed", m.claudeMd, openUsageMarker, shutUsageMarker, m.yunHome)
	}
	if installed == nil {
		installed = &globalLock{}
	}
	_, err = os.Stat(m.cursor)
	hasCursor := err == nil

	open := openPublished
	if o.DevFolder != "" {
		open = openLinked
	}
	yunque, cleanup, err := open(o)
	if err != nil {
		return err
	}
	defer cleanup()
	names, err := globalSkills(yunque.dir)
	if err != nil {
		return fmt.Errorf("%s: %w", yunque.label, err)
	}
	rules, err := renderUsage(yunque.dir, "--skills", m.skills)
	if err != nil {
		return fmt.Errorf("%s: %w", yunque.label, err)
	}
	var unowned []string
	for _, name := range names {
		if _, ok := installed.Skills[name]; !ok {
			unowned = append(unowned, filepath.Join(m.skills, name))
		}
	}
	var cursorRule string
	if hasCursor {
		if cursorRule, err = renderUsage(yunque.dir, "--mdc", "--skills", m.skills); err != nil {
			return fmt.Errorf("%s: %w", yunque.label, err)
		}
		if installed.CursorRule == "" {
			unowned = append(unowned, m.cursorRule)
		}
	}
	if err := m.checkForeign(unowned); err != nil {
		return err
	}

	skillStage, err := newStage(m.claude)
	if err != nil {
		return err
	}
	defer func() { _ = skillStage.discard() }()
	lockStage, err := newStage(m.yunHome)
	if err != nil {
		return err
	}
	defer func() { _ = lockStage.discard() }()

	lock := globalLock{
		Version:     yunque.version,
		Sha:         yunque.sha,
		Linked:      yunque.linked,
		Fragua:      o.FraguaVersion,
		Skills:      map[string]map[string]string{},
		CreatedDirs: append(missingDirs(m.skills), missingDirs(filepath.Dir(m.lock))...),
	}
	entries, kept, err := m.keepEdits(installed, config, lockStage)
	if err != nil {
		return err
	}
	if len(kept) > 0 {
		lock.CreatedDirs = append(lock.CreatedDirs, missingDirs(m.editedDir(installed.Version))...)
	}
	for _, name := range names {
		src := filepath.Join(skillStage.dir, name)
		if err := yunque.put(name, src); err != nil {
			return err
		}
		if lock.Skills[name], err = hashFiles(src); err != nil {
			return err
		}
		entries = append(entries, entry{src, filepath.Join(m.skills, name), skillStage})
	}
	var dropped []string
	for name := range installed.Skills {
		if !slices.Contains(names, name) {
			dropped = append(dropped, name)
		}
	}
	removals, _ := m.removeSkills(dropped, skillStage)
	entries = append(entries, removals...)
	text, block := config.withBlock(rules, installed.UsageBlock)
	lock.UsageBlock = block
	configEntry, err := config.stage(skillStage, text)
	if err != nil {
		return err
	}
	entries = append(entries, configEntry)
	if hasCursor {
		cursorStage, err := newStage(m.cursor)
		if err != nil {
			return err
		}
		defer func() { _ = cursorStage.discard() }()
		src := filepath.Join(cursorStage.dir, "yunque.mdc")
		if err := writeFile(src, []byte(cursorRule), 0o644); err != nil {
			return err
		}
		lock.CursorRule = hash([]byte(cursorRule))
		lock.CreatedDirs = append(lock.CreatedDirs, missingDirs(filepath.Dir(m.cursorRule))...)
		entries = append(entries, entry{src, m.cursorRule, cursorStage})
	}
	// A missing folder is never above one that exists, so appending keeps the deepest first.
	for _, dir := range installed.CreatedDirs {
		if _, err := os.Lstat(dir); err == nil {
			lock.CreatedDirs = append(lock.CreatedDirs, dir)
		}
	}
	data, err := json.MarshalIndent(lock, "", "  ")
	if err != nil {
		return err
	}
	lockSrc := filepath.Join(lockStage.dir, "lock")
	if err := writeFile(lockSrc, append(data, '\n'), 0o644); err != nil {
		return err
	}
	entries = append(entries, entry{lockSrc, m.lock, lockStage})

	if err := commit(entries); err != nil {
		return err
	}
	if installed.Version != "" && installed.Version != yunque.version {
		_, _ = fmt.Fprintf(o.Out, "updated Yunque %s → %s (%s) in %s\n", installed.Version, yunque.version, yunque.origin(), m.skills)
	} else {
		_, _ = fmt.Fprintf(o.Out, "installed Yunque %s (%s) into %s\n", yunque.version, yunque.origin(), m.skills)
	}
	_, _ = fmt.Fprintf(o.Out, "usage rules in %s\n", m.claudeMd)
	if hasCursor {
		_, _ = fmt.Fprintf(o.Out, "usage rules in %s\n", m.cursorRule)
	}
	reportEdits(o.Out, kept)
	return nil
}

func latestVersion(source string) (string, error) {
	out, err := exec.Command("git", "ls-remote", "--tags", "--refs", source).Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			err = errors.New(strings.TrimSpace(string(exit.Stderr)))
		}
		return "", fmt.Errorf("cannot read the versions of the Yunque at %s: %w; nothing was changed", source, err)
	}
	var versions []string
	for _, line := range strings.Split(string(out), "\n") {
		if _, tag, _ := strings.Cut(line, "\trefs/tags/"); versionPattern.MatchString(tag) {
			versions = append(versions, tag)
		}
	}
	if len(versions) == 0 {
		return "", fmt.Errorf("the Yunque at %s has no published version (a vX.Y.Z tag); give a commit sha with --version; nothing was changed", source)
	}
	return slices.MaxFunc(versions, compareVersions), nil
}

func compareVersions(a, b string) int {
	as, bs := versionPattern.FindStringSubmatch(a)[1:], versionPattern.FindStringSubmatch(b)[1:]
	return slices.CompareFunc(as, bs, func(x, y string) int {
		// versionPattern allows no leading zero, so the longer number is the higher one.
		return cmp.Or(cmp.Compare(len(x), len(y)), strings.Compare(x, y))
	})
}

func Uninstall(out io.Writer) error {
	m, err := thisMachine()
	if err != nil {
		return err
	}
	lock, err := readLock(m.lock)
	if err != nil {
		return err
	}
	if lock == nil {
		_, _ = fmt.Fprintf(out, "nothing is installed: no lock under YUN_HOME %s\n", m.yunHome)
		return nil
	}
	dirs := []string{m.claude, m.skills}
	if lock.CursorRule != "" {
		dirs = append(dirs, m.cursor, filepath.Dir(m.cursorRule))
	}
	if err := checkDirs(dirs...); err != nil {
		return err
	}
	config, err := readClaudeMd(m.claudeMd)
	if err != nil {
		return err
	}

	skillStage, err := newStage(m.claude)
	if err != nil {
		return err
	}
	defer func() { _ = skillStage.discard() }()
	lockStage, err := newStage(m.yunHome)
	if err != nil {
		return err
	}
	defer func() { _ = lockStage.discard() }()

	entries, kept, err := m.keepEdits(lock, config, lockStage)
	if err != nil {
		return err
	}
	removals, removed := m.removeSkills(slices.Collect(maps.Keys(lock.Skills)), skillStage)
	entries = append(entries, removals...)
	if config.block != "" {
		text := config.withoutBlock(lock.UsageBlock.Separator)
		if text == "" && lock.UsageBlock.CreatedFile {
			entries = append(entries, entry{dst: m.claudeMd, stage: skillStage})
			removed = append(removed, m.claudeMd)
		} else {
			configEntry, err := config.stage(skillStage, text)
			if err != nil {
				return err
			}
			entries = append(entries, configEntry)
			removed = append(removed, "usage rules in "+m.claudeMd)
		}
	}
	if _, err := os.Lstat(m.cursorRule); lock.CursorRule != "" && !errors.Is(err, fs.ErrNotExist) {
		cursorStage, err := newStage(m.cursor)
		if err != nil {
			return err
		}
		defer func() { _ = cursorStage.discard() }()
		entries = append(entries, entry{dst: m.cursorRule, stage: cursorStage})
		removed = append(removed, m.cursorRule)
	}
	entries = append(entries, entry{dst: m.lock, stage: lockStage})
	removed = append(removed, m.lock)
	if err := commit(entries); err != nil {
		return err
	}

	// The stages can sit inside folders the install created, which only go once
	// they are empty.
	err = errors.Join(skillStage.discard(), lockStage.discard())
	emptied, dirsErr := removeEmpty(lock.CreatedDirs)
	_, _ = fmt.Fprintf(out, "removed Yunque %s:\n", lock.Version)
	for _, p := range append(removed, emptied...) {
		_, _ = fmt.Fprintf(out, "  %s\n", p)
	}
	reportEdits(out, kept)
	return errors.Join(err, dirsErr)
}

func (m machine) removeSkills(names []string, stage *stage) (entries []entry, removed []string) {
	slices.Sort(names)
	for _, name := range names {
		dst := filepath.Join(m.skills, name)
		if _, err := os.Lstat(dst); errors.Is(err, fs.ErrNotExist) {
			continue
		}
		entries = append(entries, entry{dst: dst, stage: stage})
		removed = append(removed, dst)
	}
	return entries, removed
}

func checkDirs(dirs ...string) error {
	for _, dir := range dirs {
		info, err := os.Lstat(dir)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%s is a symlink; fragua would write and delete through it, so replace it with a real directory; nothing was changed", dir)
		}
		if !info.IsDir() {
			return fmt.Errorf("%s is not a directory; move it and run this again; nothing was changed", dir)
		}
	}
	return nil
}

func (m machine) checkForeign(destinations []string) error {
	var foreign []string
	for _, dst := range destinations {
		if _, err := os.Lstat(dst); err == nil {
			foreign = append(foreign, dst)
		} else if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	if len(foreign) == 0 {
		return nil
	}
	return fmt.Errorf("already there, and not in a lock under YUN_HOME %s, so fragua did not install it:\n  %s\nmove or delete it and run the install again, or set YUN_HOME to the one it was installed with; nothing was changed", m.yunHome, strings.Join(foreign, "\n  "))
}

func globalSkills(yunque string) ([]string, error) {
	if _, err := os.Stat(filepath.Join(yunque, "skills", sharedSkills)); err != nil {
		return nil, fmt.Errorf("it has no skills/%s; nothing was changed", sharedSkills)
	}
	found, err := os.ReadDir(filepath.Join(yunque, "skills"))
	if err != nil {
		return nil, err
	}
	names := []string{sharedSkills}
	for _, e := range found {
		if e.IsDir() && strings.HasPrefix(e.Name(), skillPrefix) && !slices.Contains(excludedSkills, e.Name()) {
			names = append(names, e.Name())
		}
	}
	if len(names) == 1 {
		return nil, fmt.Errorf("it has no skills/%s*; nothing was changed", skillPrefix)
	}
	return names, nil
}

func hashFiles(dir string) (map[string]string, error) {
	hashes := map[string]string{}
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		// Finder leaves one in any folder it shows, so it is no edit of the user's.
		if d.Name() == ".DS_Store" {
			return nil
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		if d.Type()&fs.ModeSymlink != 0 {
			target, err := os.Readlink(p)
			hashes[filepath.ToSlash(rel)] = "-> " + target
			return err
		}
		if !d.Type().IsRegular() {
			// An install writes only files and links, so this matches nothing recorded.
			hashes[filepath.ToSlash(rel)] = d.Type().String()
			return nil
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		hashes[filepath.ToSlash(rel)] = hash(data)
		return nil
	})
	return hashes, err
}

func hash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
