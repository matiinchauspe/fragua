# The Outcome is published by its own entry, never by review.ts

A Review's Outcome is one typed record that `outcome.ts` owns, and `publish.ts` carries it out in a step of its own. review.ts never publishes, because the agent runs inside review.ts's process and the publish token is minted only after the agent has finished. Folding the two into one process would mean the token exists while the agent runs.

We keep two entries so that the agent never holds a write token.
