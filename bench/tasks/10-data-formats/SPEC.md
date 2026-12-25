# Data formats

Write it in plain JavaScript modules for Node 24, without dependencies and without using the network beyond 127.0.0.1. Every file below is an ES module with named exports. A wrong input means `throw` with an `Error`, unless the text says something else. `accept/` has a few examples: the text decides, also in what they do not cover.

Six modules that do not need each other. Errors of the parsers have `line`, from 1.

## src/ini.mjs
- `parseIni(text)`: an object without prototype. `key = value` before any section goes to the top; `[a.b]` opens nested objects `a` and in it `b`, and a repeated section goes on. `;` and `#` begin a comment only at the beginning of a line or after white space, not between `"`. A value between `"` keeps its spaces and has the escapes `\\n`, `\\t`, `\\"`, `\\\\`; others are texts without the spaces around. `key[] = x` adds to a list. A key without `=` is `true`. A key that already is an object, or the reverse, is wrong; a repeated key takes the last value. `__proto__` is a normal key.
- `formatIni(object)`: the plain keys first and then a section for each object that has plain keys or has nothing, in the order of the object, with an empty line before each section unless it is the first thing. `parseIni(formatIni(x))` equals `x` for objects of texts, `true`, lists of texts and objects.

## src/jsonl.mjs
- `readLines(source, { skipBad = false, maxLine = 1000000 } = {})`: an async iterator over the values of an async iterable of `Buffer` or text pieces, cut anywhere, also inside a character. Empty lines are ignored. With `skipBad` a wrong line gives nothing, otherwise it is an error with `line`. A line with more than `maxLine` characters is an error, also with `skipBad`, before keeping all of it in memory.

## src/toml.mjs
- `parseToml(text)`: this part of TOML: comments, bare, quoted and dotted keys, `[table]`, `[[list of tables]]`, basic and literal texts of one line (with `\\uXXXX`), integers with `_`, `0x`, `0o` and `0b`, floats with exponent, `inf` and `nan`, booleans, lists over several lines with a final comma, inline tables, and dates with time and offset as `Date`. Other dates are texts. As in TOML 1.0, defining the same key or the same table twice is wrong, inline tables are closed, leading zeros are wrong, and an integer that is not safe is wrong. Objects have no prototype.

## src/bytes.mjs
- `parseSize(text)`: `"1.5 KiB"` is 1536 and `"2MB"` is 2000000. Units, in any case, with optional spaces before: `B` or none, `KB MB GB TB` (1000) and `KiB MiB GiB TiB` (1024). It is rounded to the nearest byte. Negative or not safe is wrong.
- `formatSize(bytes, { binary = true, decimals = 1 } = {})`: the largest unit with a value of at least 1 after rounding: 1023.99 KiB is written `1 MiB`. Final zeros are left out: `1.5 KiB`, `512 B`.

## src/duration.mjs
- `parseDuration(text)` in milliseconds: `1d 2h 3m 4s 5ms` (any subset, once each, in this order, with or without spaces, decimals only in the last one), `HH:MM:SS(.mmm)` and `MM:SS`, where only the first number may be above 59, and ISO `P1DT2H3M4.5S`, `PT1M`, `P2W`. A `-` first makes it negative. Empty is wrong.
- `formatDuration(ms, { parts = 2 } = {})`: the largest units, `1d 2h`, rounded in the last one that is shown, with carry: 3599999 with 1 part is `1h`. Units of zero in the middle count as a part but are not written: 86400000 + 60000 with 2 parts is `1d`. `0ms` for zero.

## src/glob.mjs
- `matcher(pattern)` returns `path => boolean` for paths with `/`. `*` is anything without `/`, `**` as a whole part is any number of parts, also none, `?` one character that is not `/`, `[a-z]` and `[!a]`, `{a,b{c,d}}`, and `\\` makes the next one plain. A name that begins with `.` needs a `.` written in the pattern, also under `**`. `!` first is the opposite. It is not slow with `*a*a*a*a*a*b` and 10,000 letters `a`: less than 200 ms.
