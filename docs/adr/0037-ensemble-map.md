# ADR-0037: One page shows an ensemble, read from its journal

Status: accepted for local use.

An operator could ask for the budget and for single records, but nothing showed the
whole ensemble: who works, on what, and what they told each other. `silka rack` shows
missions and does not know about coordinators.

`src/silka/runs/ensemble-map.mjs` turns the journal and the coordinator state into one
plain object. `src/silka/ensemble-page.mjs` prints it or draws it:

- `silka ensembles` prints the tree, and `--json` the object.
- `silka ensembles serve` shows it as a live page on 127.0.0.1.

There is no second store: every view is made of the same events. It works without a hub, because the
journal is on disk. An agent turns green only when a verdict passed for its current turn.

## The page is a fixed template

`src/silka/page/` has the HTML, the styles and the scripts. They are the same files for every
ensemble, and nothing writes HTML from data. The page asks `/state` every few seconds and gets only
what happened, or that nothing did. An earlier version wrote the whole page again on each request, which lost
the place of the reader, could not move, and mixed what agents write with the page. So
`--html <file>` is gone: `--json` has the same data for a file.

`src/silka/runs/ensemble-parts.mjs` groups the events by part: the first task and its corrections are
attempts at one part, each with its delivery, its verdict and what failed. From that the page draws:

- The flow. Each part goes through the gate only with a verdict, and the whole leaves as one delivery.
- The team board: notes, questions and decisions, with who writes to whom. What the operator tells the
  coordinator has a lock there, because the workers do not get it (ADR-0035).
- Where the time goes: new code, corrections, waiting for a check and waiting for an agent.
- The steps of each attempt, from the transcripts, and the code that it delivered, from Git.
- A replay of the whole run from those same times.

The page has no button that changes anything, and the server answers only GET. It answers only under
the names of this computer, so that a page of another site cannot read it under a name of its own.
Its policy lets it load and ask nothing outside itself. What an agent wrote goes in as text, never as
HTML, after the same redaction as the other pages. `/code` gives only commits that this ensemble delivered.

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
