package install

import (
	"errors"
	"os"
	"testing"
)

// The global tests drive cli.Run, which imports this package, so they live in
// install_test and reach the shared helpers through here.
var (
	Git      = git
	Write    = write
	Read     = read
	Snapshot = snapshot
)

var ErrInjected = errors.New("injected")

func FailRename(t *testing.T, n int) (restore func()) {
	t.Helper()
	calls := 0
	rename = func(from, to string) error {
		calls++
		if calls == n {
			return ErrInjected
		}
		return os.Rename(from, to)
	}
	restore = func() { rename = os.Rename }
	t.Cleanup(restore)
	return restore
}
