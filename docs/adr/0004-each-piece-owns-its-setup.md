# Each Piece owns its setup, its check and its undo

Tenaza, Crisol and Buril must each offer commands to set themselves up, check themselves and undo their own setup. The Engine calls them and records what it put on the machine itself and whether each setup ran, not what the setup wrote. The alternative was for `fragua` to know what each Piece writes, such as Tenaza's status line in `settings.json`. That needs no change in the Pieces, but `fragua` would leave behind whatever a new version of a Piece starts writing.

The cost is that all three need new commands, and `fragua` cannot install a version older than them. Yunque has no program, so the Engine does its part.
