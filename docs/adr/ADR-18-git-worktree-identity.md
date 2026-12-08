# ADR-18: Ask Git for branch and worktree identity together

Read the worktree's canonical Git common directory and full symbolic HEAD
in one process. Preserve the canonical path and repository checks and
require the exact refs/heads ref; detached or mismatched HEAD fails closed.

Run project-sessions, delegation-evidence and task-envelope tests, then
the synthetic delegation E2E. Compare both implementations on the same
real worktree, alternating order with one warm-up and 16 measured pairs.
Windows p50: 285.7 to 196.1 ms (1.46x); p95: 330.1 to 226.8 ms.
Both rejected detached HEAD. This is identity validation, not total
delivery or a reduction of assertions.
