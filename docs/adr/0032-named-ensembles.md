# ADR-0032: Named ensembles reuse project sessions and setup runs

Status: accepted for local use.

A named ensemble belongs to a canonical Git workspace. The project registry
normalizes the name and uses a fixed origin, silka-ensemble, independent of the
MCP client. Its setup run is the root journal. A single record keyed by project
session ID in the existing run store holds the ensemble UUID, generation zero,
null parent, creation time and versioned charter. Existing run storage locks
serialize concurrent opens. A retry after interruption reuses the project and
setup before inserting the charter. There is no second message store.

Enable both `persistentRuns: true` and `ensembles: true` in a local delegation
profile with an authorized workspace. This does not start workers. Call
`silka_ensemble_open` with these fields:

```json
{
  "workspace": "sample",
  "name": "Build",
  "originalRequest": "Double each input.",
  "purpose": "Implement doubling",
  "doneWhen": "The selected acceptance tests pass",
  "limits": "No network"
}
```

The original request is preserved verbatim and hashed with SHA-256. The
charter is immutable. A different charter for the same identity conflicts.
Use `silka_ensemble_get` with projectSessionId to recover it and its base history.
The limits are descriptive. Budget enforcement and child creation are separate work.

Advancing HEAD alone does not change the pinned commit. Call
`silka_ensemble_advance_base` with projectSessionId, expectedBase, newBase and
reason. Both commits must be full hashes. The project registry checks the
previous pin, requires a descendant at HEAD and saves the new pin and audit
entry in the same locked write. New tasks read that pin at preparation time.
Existing tasks retain their own base for change reports and verification.

Run `node scripts/e2e-ensemble.mjs` to exercise two MCP clients, conflict
handling and recovery after restarting a disposable authenticated hub.
The test does not start an agent or restart the user's hub.
