# Pieces arrive by direct download, not through Homebrew

`fragua` downloads Tenaza, Crisol and Buril from their GitHub releases, keeps each version under `$YUN_HOME/.fragua/pieces/`, and links the command from `~/.local/bin`. Tenaza and Crisol already had Homebrew formulas, and Homebrew would have run Tenaza's service and set up the PATH. But it cannot install an exact older version directly, it deletes the previous one after an upgrade, and a person's own `brew upgrade` can change a set of versions that `fragua` checked together.

With a direct download, going back is moving a link. The cost is that Tenaza has to manage its own service, and `fragua` has to check the PATH, because Tenaza's guardrail turns itself off when its command is not found. Those formulas stay for people who install a piece alone.
