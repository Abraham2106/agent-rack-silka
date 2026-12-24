# ADR-0003: Code Mode, an API typed with `silka_search` and `silka_execute` for the manager

- Status: Accepted
- Date: 2026-11-21
- Related: ADR-0002, ADR-0004, ADR-0033

## Decision

The bridge adds two tools: `silka_search(query)` returns only the relevant
signatures from the typed `silka.d.ts` API, and `silka_execute(code)` runs a
short program against that API in a sandbox (ADR-0004) and returns only its
return value (or a reference if large). Existing MCP tools stay for clients
without Code Mode. The `silka` API is a versioned public contract.

An ensemble coordinator uses a third surface, the single `silka` command grammar
of ADR-0033, over CLI or MCP. It does not extend the `silka.d.ts` contract.

Rejected: MCP tool calls only (scales poorly in tokens/turns), composite tool
sets (the surface grows per combination), and manager-written shell scripts
(no types, full system access).

Pointer: `src/silka/codemode/silka.d.ts`, `openspec/specs/code-mode/spec.md`,
`test/codemode.test.mjs`.
