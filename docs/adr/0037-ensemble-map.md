# ADR-0037: One page shows an ensemble, read from its journal

Status: accepted for local use.

An operator could ask for the budget and for single records, but nothing showed the
whole ensemble: who works, on what, and what they told each other. `silka rack` shows
missions and does not know about coordinators.

`src/silka/runs/ensemble-map.mjs` turns the journal and the coordinator state into one
plain object. `src/silka/ensemble-page.mjs` prints it or draws it:

- `silka ensembles` prints the tree, and `--json` the object.
- `silka ensembles --html <file>` writes the page once.
- `silka ensembles serve` serves it on 127.0.0.1 and reads the journal again on each request.

The page has the graph (person, coordinator, verifier, agents) and three boards: tasks,
messages and notes. There is no second store: a board is a view of the same events.

It works without a hub, because the journal is on disk. It has no button and no script,
and the server answers only GET. Everything an agent wrote is escaped, goes through the
same redaction as the other pages, and is shown as its own words. An agent turns green
only when a verdict passed for its current turn.

The page of `serve` has no password, like `silka rack serve`: any program of this
computer can read it while it runs. The journal files are equally readable to the user's
own programs.
