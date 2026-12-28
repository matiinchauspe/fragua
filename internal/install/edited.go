package install

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

type keptEdit struct{ what, path string }

func (m machine) editedDir(version string) string {
	return filepath.Join(filepath.Dir(m.lock), "edited", version)
}

func (m machine) keepEdits(lock *globalLock, config claudeMd, stage *stage) (entries []entry, kept []keptEdit, err error) {
	keep := func(what, name string, write func(src string) error) error {
		src := filepath.Join(stage.dir, "edited", name)
		if err := write(src); err != nil {
			return fmt.Errorf("cannot keep your edit of %s: %w; nothing was changed", what, err)
		}
		dst, err := freePath(filepath.Join(m.editedDir(lock.Version), name), entries)
		if err != nil {
			return fmt.Errorf("cannot keep your edit of %s: %w; nothing was changed", what, err)
		}
		entries = append(entries, entry{src, dst, stage})
		kept = append(kept, keptEdit{what, dst})
		return nil
	}
	keepPath := func(path string, recorded map[string]string) error {
		if _, err := os.Lstat(path); errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		found, err := hashFiles(path)
		if err != nil {
			return fmt.Errorf("cannot tell whether you edited %s: %w; nothing was changed", path, err)
		}
		if maps.Equal(found, recorded) {
			return nil
		}
		return keep(path, filepath.Base(path), func(src string) error { return copyWithLinks(path, src) })
	}

	for _, name := range slices.Sorted(maps.Keys(lock.Skills)) {
		if err := keepPath(filepath.Join(m.skills, name), lock.Skills[name]); err != nil {
			return nil, nil, err
		}
	}
	if config.block != "" && config.blockHash() != lock.UsageBlock.Hash {
		err := keep("the usage rules in "+m.claudeMd, "usage-rules.md", func(src string) error {
			return writeFile(src, []byte(config.rules()), 0o644)
		})
		if err != nil {
			return nil, nil, err
		}
	}
	if lock.CursorRule != "" {
		if err := keepPath(m.cursorRule, map[string]string{".": lock.CursorRule}); err != nil {
			return nil, nil, err
		}
	}
	return entries, kept, nil
}

func freePath(path string, taken []entry) (string, error) {
	ext := filepath.Ext(path)
	free := path
	for n := 2; ; n++ {
		_, err := os.Lstat(free)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
		if err != nil && !slices.ContainsFunc(taken, func(e entry) bool { return e.dst == free }) {
			return free, nil
		}
		free = strings.TrimSuffix(path, ext) + "-" + strconv.Itoa(n) + ext
	}
}

func copyWithLinks(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		switch {
		case d.IsDir():
			return os.MkdirAll(target, 0o755)
		case d.Type()&fs.ModeSymlink != 0:
			link, err := os.Readlink(p)
			if err != nil {
				return err
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			return os.Symlink(link, target)
		case !d.Type().IsRegular():
			return fmt.Errorf("%s is neither a file, a folder nor a link", p)
		}
		return copyFile(p, target, d)
	})
}

func reportEdits(out io.Writer, kept []keptEdit) {
	for _, k := range kept {
		_, _ = fmt.Fprintf(out, "you had edited %s; your copy is in %s\n", k.what, k.path)
	}
}
