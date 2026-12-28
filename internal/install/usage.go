package install

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const (
	usageScript     = "scripts/usage-rules"
	openUsageMarker = "<!-- fragua:yunque -->"
	shutUsageMarker = "<!-- /fragua:yunque -->"
)

type usageBlock struct {
	Hash        string `json:"hash"`
	Separator   string `json:"separator"`
	CreatedFile bool   `json:"createdFile"`
}

func renderUsage(yunque string, flags ...string) (string, error) {
	script := filepath.Join(yunque, usageScript)
	if _, err := os.Stat(script); err != nil {
		return "", fmt.Errorf("it has no %s to render its usage rules; nothing was changed", usageScript)
	}
	cmd := exec.Command(script, append(flags, yunque)...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("its %s failed (%w): %s; nothing was changed", usageScript, err, strings.TrimSpace(stderr.String()))
	}
	if strings.TrimSpace(stdout.String()) == "" {
		return "", fmt.Errorf("its %s printed no rules; nothing was changed", usageScript)
	}
	return stdout.String(), nil
}

type claudeMd struct {
	path                 string
	exists               bool
	mode                 fs.FileMode
	before, block, after string
}

func readClaudeMd(path string) (claudeMd, error) {
	f := claudeMd{path: path, mode: 0o644}
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return f, nil
	}
	if err != nil {
		return f, err
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		return f, fmt.Errorf("%s is a symlink; fragua would replace it with a file, so put the real file there; nothing was changed", path)
	}
	if !info.Mode().IsRegular() {
		return f, fmt.Errorf("%s is not a regular file; move it and run this again; nothing was changed", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return f, err
	}
	f.exists, f.mode = true, info.Mode().Perm()
	if f.before, f.block, f.after, err = splitUsageBlock(string(data)); err != nil {
		return f, fmt.Errorf("%s has %w, so fragua cannot tell where its block starts and ends; restore or delete the markers and run this again; nothing was changed", path, err)
	}
	return f, nil
}

func splitUsageBlock(text string) (before, block, after string, err error) {
	var opens, shuts, start, end, at int
	for line := range strings.Lines(text) {
		switch strings.TrimRight(line, "\r\n") {
		case openUsageMarker:
			opens++
			start = at
		case shutUsageMarker:
			shuts++
			end = at + len(line)
		}
		at += len(line)
	}
	switch {
	case opens == 0 && shuts == 0:
		return text, "", "", nil
	case shuts == 0:
		return "", "", "", fmt.Errorf("%s without %s", openUsageMarker, shutUsageMarker)
	case opens == 0:
		return "", "", "", fmt.Errorf("%s without %s", shutUsageMarker, openUsageMarker)
	case opens > 1 || shuts > 1 || end <= start:
		return "", "", "", fmt.Errorf("%s and %s repeated or out of order", openUsageMarker, shutUsageMarker)
	}
	return text[:start], text[start:end], text[end:], nil
}

func (f claudeMd) withBlock(rules string, earlier usageBlock) (text string, record usageBlock) {
	block := openUsageMarker + "\n" + rules + shutUsageMarker + "\n"
	record.Hash = hash([]byte(block))
	record.CreatedFile = !f.exists || earlier.CreatedFile
	if f.block != "" {
		record.Separator = earlier.Separator
		return f.before + block + f.after, record
	}
	switch {
	case f.before == "":
	case strings.HasSuffix(f.before, "\n"):
		record.Separator = "\n"
	default:
		record.Separator = "\n\n"
	}
	return f.before + record.Separator + block, record
}

// An editor can strip the file's last newline, which is no edit to the rules.
func (f claudeMd) blockHash() string {
	return hash([]byte(strings.TrimSuffix(f.block, "\n") + "\n"))
}

func (f claudeMd) rules() string {
	_, rules, _ := strings.Cut(f.block, "\n")
	return rules[:strings.LastIndex(rules, shutUsageMarker)]
}

func (f claudeMd) withoutBlock(separator string) string {
	before := f.before
	// Any other shape was edited: trimming could join two user lines or take the newline that ends the user's text.
	if f.after == "" && strings.HasSuffix(before, "\n\n") {
		before = strings.TrimSuffix(before, separator)
	}
	return before + f.after
}

func (f claudeMd) stage(stage *stage, text string) (entry, error) {
	src := filepath.Join(stage.dir, filepath.Base(f.path))
	if err := writeFile(src, []byte(text), f.mode); err != nil {
		return entry{}, err
	}
	// The umask can take bits off the mode that the user's file has.
	return entry{src, f.path, stage}, os.Chmod(src, f.mode)
}
