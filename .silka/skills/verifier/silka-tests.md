---
role: verifier
scope: test/
---
# Verify changes to Silka

- Run the touched file's test first: `node --test --import ./test/setup-env.mjs test/<file>.test.mjs`.
- Then run `npm test`. BUG-04, BUG-10, WR-04, and integration-wave tests can be intermittent under load. If one fails, rerun its test file in isolation before blaming the change.
- Report "verified" only after checking the actual output. Say which checks were not run.
