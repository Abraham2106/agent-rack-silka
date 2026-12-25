# Cron

Write it in plain JavaScript modules for Node 24, without dependencies and without using the network beyond 127.0.0.1. Every file below is an ES module with named exports. A wrong input means `throw` with an `Error`, unless the text says something else. `accept/` has a few examples: the text decides, also in what they do not cover.

All the functions use UTC, and dates are `Date` objects unless the text says ISO.

## src/parse.mjs
- `parseCron(text)` returns `{ minute, hour, day, month, weekday, anyDay, anyWeekday }`. The first five are sorted lists of numbers without repetition. Five fields separated by spaces or tabs: minute 0-59, hour 0-23, day 1-31, month 1-12 or `jan`-`dec`, weekday 0-7 or `sun`-`sat`, where 7 is also Sunday and becomes 0. Names ignore the case. A field is a list with `,` of `*`, `n`, `a-b`, each with an optional `/step`. `n/step` means from n to the maximum. A range has to rise, but the weekday may go around: `fri-mon`. The step is an integer of at least 1. `anyDay` and `anyWeekday` say whether that field begins with `*`.
- Also `@hourly`, `@daily`, `@midnight`, `@weekly` (Sunday), `@monthly`, `@yearly` and `@annually`.
- The message of an error names the field: `minute`, `hour`, `day`, `month` or `weekday`.

## src/next.mjs
- `next(cron, after)` takes a text or a parsed object and returns the first minute that matches and is strictly later than `after`, with 0 seconds. When both `anyDay` and `anyWeekday` are false, a date matches with either of the two. Otherwise both have to match. It returns `null` when nothing matches in the 8 years (2,922 days) after `after`, such as 30 February. It has to be fast: 29 February on a Monday in less than 50 ms.
- `previous(cron, before)` is the same toward the past, strictly earlier.
- `between(cron, from, to, limit = 1000)` gives all of them with `from <= date < to`, at most `limit`.

## src/describe.mjs
- `describe(cron)` returns an English sentence without a period. Time: when minute and hour have one value each, `At 09:05`. With one minute and several hours, `At minute 5 past hour 1, 2 and 3`. All the hours: `At minute 5 past every hour`. Every minute (60 values): `Every minute`, and then ` past hour 9` if the hours are not all. Several minutes: `At minutes 0, 15 and 30 past every hour`. With every hour and every minute, only `Every minute`.
- Days: nothing when there is no restriction (all 31 days and all 7 weekdays). ` on day 1 of the month` or ` on days 1 and 15 of the month`; ` on Monday and Tuesday`, from Sunday to Saturday; with both restricted, ` on day 1 of the month or on Monday` when either matches and ` on day 1 of the month and on Monday` when both have to.
- Months: ` in January and March`, nothing for all 12.
- The order is time, days, months. Lists use `, ` and ` and ` before the last.

## src/scheduler.mjs
- `createScheduler({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {})` returns `{ add(name, cron, job), remove(name), list(), stop() }`. `add` with a name that exists is wrong. `remove` returns whether it was there.
- Each job is called with the `Date` for which it was planned. If the timer comes late and several dates have passed, it is called once, with the last one that passed. While an async job runs its dates are skipped and counted. An error of a job, thrown or rejected, is kept and does not affect the others or later calls.
- A timer is never asked for more than 2,147,483,647 ms, and one that comes early does not call the job.
- `list()` returns, sorted by name, `{ name, cron, next, runs, skipped, error }`: `next` is an ISO text or `null`, `error` is the message of the last run or `null` when it went well.
- `stop()` cancels everything and resolves when the jobs that run have ended. Later calls to `add` are wrong.
