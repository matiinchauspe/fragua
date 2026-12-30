# Glossary

**Run**:
One execution of Crisol: an agent working one task in isolation, ending verified, not-converged or parked. A Review holds one or more Runs.
_Avoid_: run (for the Actions job), execution

**Review**:
One execution of the `review` Task on a pull request, from the `agent:review` label to what it publishes.
_Avoid_: run, job, workflow run

**Outcome**:
What a Review ends in: the fixes it keeps (the tip it pushes, carried as its commits), its Verdict or the reason it blocked, and what it publishes — the review, the labels and the comment.
_Avoid_: Run outcome, result

**Piece**:
One of the tools `fragua` installs on a person's machine: Yunque, Tenaza, Crisol or Buril.
_Avoid_: component, package, tool

**Engine**:
The part of `fragua` that installs, updates, checks and removes Pieces on a person's machine. `install --repo` is not part of it.
_Avoid_: installer, core

**Project window**:
The editor window that shows one project's code together with the folders Yunque keeps for that project.
_Avoid_: workspace, review window
