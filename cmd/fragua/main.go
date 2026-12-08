package main

import (
	"fmt"
	"os"

	"github.com/matiinchauspe/fragua/internal/cli"
)

// version is set at build time (-ldflags "-X main.version=...").
var version = "dev"

func main() {
	if err := cli.Run(os.Args[1:], version, os.Stdin, os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "fragua:", err)
		os.Exit(1)
	}
}
