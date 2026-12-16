package fragua

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

var versionPattern = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)$`)

func semver(t *testing.T, label, text string) []int {
	t.Helper()
	match := versionPattern.FindStringSubmatch(text)
	if match == nil {
		t.Fatalf("%s %q is not X.Y.Z", label, text)
	}
	parts := make([]int, 3)
	for i, digits := range match[1:] {
		parts[i], _ = strconv.Atoi(digits)
	}
	return parts
}

// The runner downloads CrisolVersion, and the Review refuses a Crisol below its MIN_CRISOL.
func TestCrisolVersionMeetsTheReviewsMinimum(t *testing.T) {
	if !strings.HasPrefix(CrisolVersion, "v") {
		t.Fatalf("CrisolVersion %q is not vX.Y.Z", CrisolVersion)
	}
	source, err := Assets.ReadFile("tasks/review/review.ts")
	if err != nil {
		t.Fatal(err)
	}
	match := regexp.MustCompile(`const MIN_CRISOL = "([^"]+)";`).FindSubmatch(source)
	if match == nil {
		t.Fatal("review.ts declares no MIN_CRISOL")
	}
	pinned := semver(t, "CrisolVersion", CrisolVersion)
	minimum := semver(t, "MIN_CRISOL", string(match[1]))
	if slices.Compare(minimum, []int{0, 4, 0}) < 0 {
		t.Errorf("MIN_CRISOL is %s, below 0.4.0, the first Crisol with --no-project-settings", match[1])
	}
	if slices.Compare(pinned, minimum) < 0 {
		t.Errorf("CrisolVersion is %s, below the Review's MIN_CRISOL %s", CrisolVersion, match[1])
	}
}
