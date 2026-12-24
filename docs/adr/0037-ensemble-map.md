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

## Inside `silka ui`

`ctrl+e` opens the same map in the terminal. `src/silka/ui/ensembles.mjs` turns it into lines:

- A tree with the person, the coordinator, the verifier and the workers. It says who waits for
  whom and who checks whom on lines of its own, so that a long title never hides it.
- The three boards (`t`, `m`, `n`), newest first, and `w` for the tree. `tab` changes the ensemble.
- `enter` on a worker shows its evidence: tasks, last delivery and last verdict, and apart from
  them what the worker says. The map has these two for every worker, so the page can use them too.
- The activity of a worker comes from the transcripts that the interface already reads. The shim
  notes each turn under its own id and in the worktree, and that worktree belongs to one worker, so
  its turns are the ones of that worker. Only an agent that runs through the shim has them. For any
  other one the view says that there is none.

It reads the journal every three seconds, only while it is open. It reads in the main thread, and
not in one of its own like Git: a thread that is stopped during a read leaves the lock behind, and
the hub needs that lock. The price is that the keyboard waits for each read. If a hub dies while it
writes, that wait can last about eight seconds, until its lock expires.

No key launches, sends, approves or stops anything. Control characters, marks that reverse the
direction of the text, and secrets are removed before anything is cut or drawn.

## Who can read it

The page of `serve` has no password, like `silka rack serve`: any program of this
computer can read it while it runs. The journal files are equally readable to the user's
own programs.
