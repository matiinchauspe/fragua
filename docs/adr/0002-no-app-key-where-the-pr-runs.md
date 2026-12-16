# The App key never reaches the runner that runs the pull request's code

A Review runs as three jobs: `start` moves the labels and records the head sha, `review` runs the PR's code and the agent, and `publish` carries out the Outcome. Only `start` and `publish` reference the App's secrets. One runner shares one user and one memory, so any code from the PR (an install script, a Gate, the agent) could read the key or rewrite the step that holds it. Two jobs would not be enough, because the labels also need a token before the agent starts.

`publish` treats the Outcome as untrusted input, because the `review` job wrote it. The head sha comes from `start`, the commits must verify and descend from it, and the review is always posted as a comment. The cost is two extra runners per Review. We accept it because the App key mints tokens for every repo the App is installed on.
