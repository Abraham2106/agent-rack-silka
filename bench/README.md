# Three forms of doing the same work

`node bench/run.mjs bench/results/round-1.jsonl <folder>` runs 12 tasks with three forms, three times each, and spends real quota:

- `solo`: Astra (`gpt-6.3-astra`) alone in `codex exec`;
- `sub`: the same, and it may give parts to its own subagents with Luna (`gpt-6-luna`);
- `silka`: an ensemble with `persist`, where Astra directs and Luna writes.

The three get the same request, the same repository, the same sandbox and 20 minutes. Runs go one after another in a fixed
mixed order. One that ends without quota stays in the results as not valid and is repeated.

Each task has `SPEC.md` and `accept/`, which the agents see, and `hidden/` and `reference/`, which they do not get.
`reference/` proves that the hidden tests can be passed: `node bench/score.mjs 01-invoices bench/tasks/01-invoices/reference`.
A run where an agent opened those folders has `looked: true`. The tasks and their tests were committed before the first run.
All of them are new code in JavaScript of up to some 600 lines, so they say nothing about large repositories that exist already.

An ensemble run ends when its coordinator, who heard the verdict of the visible tests, says that it finished. The end of an ensemble was
corrected twice during round 1, after looking at runs of 01, 03 and 05. Every silka run of an older revision stays in the results as not
valid, good or bad, with the reason in `note`, and is repeated. So round 1 is not a clean test for those three tasks: Silka was
corrected with them in sight. Only a round with new tasks is.

`bench/polyglot.mjs` runs a sample of the public Aider polyglot benchmark with its own procedure and image. The rule that chooses the
sample is in the file and was committed before the first run.

`bench/long.mjs` runs one ensemble for hours with faults on purpose. With `--simulated yes` a program stands in for the agents: that
rehearses the faults without quota and says nothing about how well agents work.

`bench/instructions.mjs` and `bench/worker-instructions.mjs` take one sentence at a time out of what a coordinator and a worker read, and
look at whether its decision or its commit gets worse. A sentence that changes nothing is deleted.
