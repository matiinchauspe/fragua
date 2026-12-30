# fragua arrives by a one-line script and updates itself first

A person installs `fragua` by running `install.sh`, a file published with each GitHub release, and every `fragua update` replaces `fragua` before it touches a Piece. Tenaza and Crisol also have Homebrew formulas, but once the Pieces arrive by direct download (ADR 0003), a formula for `fragua` would make a person install Homebrew only for that, and `brew upgrade` would compete with `fragua update` over one binary. `fragua` goes first because an old one may call a setup command that a new version of a Piece no longer has.

The cost is that people run a script from the internet, that updating one Piece can also change `fragua`, and that a broken release may be unable to update itself: the way out is to run the script again once a fix is published.
