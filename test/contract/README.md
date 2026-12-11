# Beta contract (frozen)

These tests pin what the beta promises: delegate, wait, follow-up, review and sync.
They run through production entry points (hub + MCP bridge + CLI), not only library calls.

**Do not edit, weaken or delete these files without the user's explicit OK** (for example when a
feature moves to FLAG-OFF). Every change elsewhere must leave them green: `npm run test:contract`.
