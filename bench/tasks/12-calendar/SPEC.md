# Calendar

Write it in plain JavaScript modules for Node 24, without dependencies and without using the network beyond 127.0.0.1. Every file below is an ES module with named exports. A wrong input means `throw` with an `Error`, unless the text says something else. `accept/` has a few examples: the text decides, also in what they do not cover.

All in UTC. Times are ISO texts like `2026-01-02T03:04:00Z`, exactly in that form unless the text says something else.

## src/ics.mjs
- `parseIcs(text)` reads the `VEVENT` of a calendar: `[{ uid, summary, description, start, end, allDay, rrule, exdates }]`. Lines that begin with a space or a tab continue the one before; lines end with `\r\n` or `\n`. Texts have `\\n`, `\\,`, `\\;`, `\\\\`. `DTSTART:20260102T030400Z`; `DTSTART;VALUE=DATE:20260102` is `allDay: true` with the time `00:00:00`. Without `DTEND`, `DURATION` (`PT1H30M`, `P1D`, `P1W`) counts, and without both, the end is the start, or a day later when it is of the whole day. `rrule` is a text or `null`, and `exdates` a list of times. Parameters are ignored, also with `:` or `;` between quotes. What is missing in `summary` or `description` is `""`. Other components are ignored, also those inside an event, such as `VALARM`. An event without `UID` or `DTSTART`, or that does not close, is wrong.
- `formatIcs(events)` writes a calendar with `VERSION:2.0` and a `PRODID`, lines with `\r\n` of at most 75 bytes without dividing a character, and `parseIcs(formatIcs(x))` equals `x`.

## src/recurrence.mjs
- `expand(event, from, to)` with an event as above gives the times when it starts, `from <= t < to`, sorted, without those of `exdates`, at most 10,000. Without `rrule` it is only its start. The rule has `FREQ` (`DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY`), `INTERVAL`, `COUNT`, `UNTIL` (included), `BYDAY` (`MO`, and for `MONTHLY` also `2MO` or `-1FR`), `BYMONTHDAY` (also negative) and `BYMONTH`. Weeks begin on Monday. The start counts as the first even when it does not agree with the rule, and `COUNT` counts it and also those in `exdates`. A month without that day is left out, so the 31st monthly does not happen in April, and a yearly 29 February only in leap years. `COUNT` with `UNTIL`, an unknown part or value is wrong. A daily rule since 1970 expanded in 2026 takes less than 200 ms.

## src/slots.mjs
- `merge(ranges)`: `[{ start, end }]` sorted, joining those that overlap or touch. Those without a duration disappear, and an end before the start is wrong.
- `free({ busy, from, to, minutes, open = "00:00", close = "24:00", days = [1,2,3,4,5,6,7], step = minutes })`: the slots of `minutes` that fit in the opening hours of the days of the week (1 is Monday) and do not touch the inside of any `busy`. They begin at `open` plus multiples of `step`, and never before `from` or after `to`. `free` across several people is the same with all their ranges.

## src/conflicts.mjs
- `conflicts(events, from, to)`: expands the events and returns `[{ a, b, start, end }]` for each pair of occurrences of different `uid` that overlap, with `a < b` (plain comparison of the uid) and the time that they share, cut to the range, sorted by start, end, a and b. Occurrences that began before `from` and still last count. Touching is not overlapping. 5,000 events without overlaps take less than a second.

## src/agenda.mjs
- `agenda(events, from, to)`: a text. For each day with something, `2026-01-02 Friday` and under it, for each occurrence, first those of the whole day by summary, `  all day    Summary`, and then by start, end and summary, `  03:04-05:00 Summary`. One of several days is in each of its days: `  00:00-24:00`, and the end at midnight is `24:00` of the day before. One without a duration is `  03:04       Summary`. An empty summary is `(no title)`. A line break in the summary is a space. Days are separated by an empty line, and each line ends with `\n`. Only days from `from` to before `to`. Without anything, `Nothing\n`.
