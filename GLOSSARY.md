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
