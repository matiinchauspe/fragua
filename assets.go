package fragua

import "embed"

// A bump ships as a fragua release, so a repo only moves when it re-runs the
// install.
const CrisolVersion = "v0.3.1"

// Embedded so the binary, its tasks and its workflows are always one version,
// and an install needs no network for them.
//
//go:embed tasks workflows
var Assets embed.FS
