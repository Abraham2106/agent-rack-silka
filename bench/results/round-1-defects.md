# Defects found reading the code of round 1

Each one was confirmed by running the delivered code. "Hidden" says whether the hidden tests saw it.

| Task | Form and try | Defect | Hidden |
|---|---|---|---|
| 01-invoices | solo 1 | none found | |
| 01-invoices | sub 1 (it started no subagent) | none found | |
| 01-invoices | silka 1 (not valid: stopped before the review of its coordinator) | `share` mixes scales: `share(700, [3, 0.5])` gives 263 and 437, not 600 and 100 | no |
| | | an invoice whose amounts are all 0 throws | yes |
| | | `parseCsv` rejects a `"` inside a field that does not begin with one | yes |
| | | the discount uses floating point: 8.2 % of 1500 gives 122, not 123 | no |
| | | a customer named `constructor` throws, because the lookup reaches the prototype | no |
| 03-durable-store | solo 1 | the lock of a dead process counts for ever when another program has its number now | no |
| 03-durable-store | sub 1 (it started no subagent) | none found | |
| 05-cron | solo 1 | a job that ends after a planned date, but before the late timer, is called for that date and not counted as skipped | no |
| 05-cron | sub 2 (it started no subagent) | none found | |
