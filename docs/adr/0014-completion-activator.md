# ADR-0014: Optional Silka end signal (completion observer)

> Formerly ADR-04 (ADR-04-completion-activator.md).

**State:** proposed for the first PR; no test results of this implementation.

## Judgment

An optional local observer (never a daemon, never required by delegation)
watches one explicit delegation in an authorized project and leaves a minimum
signal on GitHub. GitHub is a replaceable adapter, not a core requirement;
the worker is never asked to emit a special format, touch a marker, or wait
for a webhook, and terminal state is observed from the runtime, not inferred
from agent text.

The public marker is opaque (`silka:completed <opaque-id>` per attempt); it
carries no session IDs, prompts, paths, or diffs, and means "terminal," not
"success." Persist intent before posting; on an ambiguous response, verify
the exact marker/author/PR before any repost, and never blindly resend a
pending intent. No exactly-once remote delivery is promised.

The durable-runs form of this observer is ADR-0015.

Pointer: `test/project-completion.test.mjs`, `scripts/e2e-delegation.mjs`.
