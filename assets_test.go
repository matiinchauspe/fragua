package fragua

import (
	"fmt"
	"slices"
	"testing"
)

// The Review starts Crisol in the PR checkout.
func TestCrisolVersionLoadsNoBunConfigFromTheCheckout(t *testing.T) {
	var major, minor, patch int
	if _, err := fmt.Sscanf(CrisolVersion, "v%d.%d.%d", &major, &minor, &patch); err != nil {
		t.Fatalf("CrisolVersion %q is not vX.Y.Z: %v", CrisolVersion, err)
	}
	if slices.Compare([]int{major, minor, patch}, []int{0, 3, 1}) < 0 {
		t.Errorf("CrisolVersion is %s, below v0.3.1", CrisolVersion)
	}
}
