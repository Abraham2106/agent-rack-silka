# ADR-0026: Use one loop for declared command evidence

> Formerly ADR-16 (ADR-16-shared-command-evidence.md).

Setup and verification keep their public wrappers, shell, environment,
timeout, logs, stop-on-failure rule, and receipt fields. They share only the
execution loop. Verifying without evidence still writes no log files.
Setup link, inference, and skip rules stay in setup.

Run the existing setup, worktree, recipe, integration, and memory suites.
Compare before/after for empty lists, success, failure and remaining
commands not executed. Strip only wall-clock durations; require equal logs,
exit codes, references, and success. Twelve comparisons matched on Windows
(measured at the time).
