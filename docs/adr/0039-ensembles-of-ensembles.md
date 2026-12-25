# ADR-0039: an ensemble can ask for another one

Status: accepted (2026-12-25). It ends the shadow mode of ADR-0034 for the grants that opt in.

## Context

A coordinator could ask for workers and only record that it wanted a child ensemble. A large request needs parts that are
divided, corrected and finished on their own, without all of it passing through one conversation.

## Decision

```json
"coordinator": { "persist": true, "children": { "generations": 1 }, "workers": { "maxActive": 12, "check": { "tests": ["a.test.mjs", "b.test.mjs"] } } }
```

`children` is off by default and needs `persist`: a child ends when one commit passes its checks, and nothing else says so.
In its answer the coordinator may then return:

- `ensembles: [{name, purpose, turns, agents, tests?, doneWhen?, limits?, after?}]` to ask for a child;
- `ensembles: [{name, do}]` with `tell` (and `text`), `pause`, `resume` or `close` for one that is open.

The rules of the hub:

1. **For its parent a child is one more request with a name.** It is open until it ends, `after` works with its name in both
   directions, and its commit arrives with the verdict of the check that it passed.
2. **All it has comes from its parent.** It gets the turns and the places that the parent names, and nobody else can use
   them meanwhile. What it does not spend comes back. Its agent, access, expiry and checks are those of the parent, read
   again at each start, so it never keeps what the operator took away. Every turn is charged to all its ancestors.
3. **The request of the operator arrives whole**, with the same hash. The purpose is of the parent. Limits only grow.
4. **The child, its first message and the mark in its parent are one transaction**, and its project is found by the
   request that asked for it. A hub that dies at any step starts it once.
5. **The operator stops the tree** with `silka stop --all`. The pause of a parent is another one, and neither undoes the
   other. A parent that pauses a child lets the turns that already run end; closing it, or reaching the goal, stops them.
6. **`generations` limits the depth.** A child has one less than its parent and at zero it cannot ask.
7. A child that needs a person, or has no turns or time left, ends as `stopped`. Its parent reads why and which commits it
   left, checked or not, so that another one can go on from them.

A child works in the repository of its parent. How to divide, and whether a child is worth it, is for the coordinator: the
prompt only says what one costs and when it can pay off.

## Consequences

- With a child, two coordinators spend turns for the same work. For one small part a worker is cheaper.
- The grants of the policy file still accept only one generation. Those written there share the turns of their parent
  without a part of their own, as before.

## Reproduction

`node --test --import ./test/setup-env.mjs test/ensemble-children.test.mjs` simulates the agents: a hub that dies at each step, three
levels, a budget that cannot be exceeded, and the pause of the tree.
