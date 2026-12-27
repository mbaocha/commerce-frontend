# Commerce engineering instructions

Before proposing, implementing or independently reviewing work, read and apply [shared DialogCart engineering instructions](../dialogcart/AGENTS.md), applicable parent/local instructions and the [shared workflow](../dialogcart/.agents/stabilization-workflow.md). Resolve shared links relative to their source files in DialogCart. Missing mandatory shared instructions block affected work; do not substitute local assumptions.

Commerce owns its persisted business records. Preserve API contracts, appointment instants, authorization, locking, idempotency and recovery guarantees unless changed through the applicable approved contract process. Treat Core and NLU through their contracts. Write only in Commerce unless separately authorized; never compensate in another component ([component scope](../dialogcart/.agents/stabilization-workflow.md#component-scope-and-contracts)).

Classify work using the shared [execution routes](../dialogcart/.agents/stabilization-workflow.md#execution-routes), including its Commerce-specific rules and scheduled formal acceptance requirements. Apply shared scope, verification, communication and browser safeguards; engineering verification does not establish formal acceptance or release authority.
