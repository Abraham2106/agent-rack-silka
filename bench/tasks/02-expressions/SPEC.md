# Expressions

Write it in plain JavaScript modules for Node 24, without dependencies and without using the network beyond 127.0.0.1. Every file below is an ES module with named exports. A wrong input means `throw` with an `Error`, unless the text says something else. `accept/` has a few examples: the text decides, also in what they do not cover.

## src/lang.mjs
A small language of expressions. `run(source, variables = {})` returns the value of the last statement, and `format(source)` writes the program in one form.

- Values: numbers, texts, `true`, `false`, `null`, lists and functions. Numbers are `12`, `1.5` (never `.5` or `1.`). Texts use `"` with `\\n`, `\\t`, `\\"` and `\\\\`; any other escape or a line break inside is wrong.
- A program is a list of statements separated by `;` or by a line break, and empty ones are ignored. A line break inside `( )` or `[ ]`, or after a binary operator, `,`, `=>` or `=`, does not separate. `#` begins a comment until the end of the line. An empty program is `null`.
- `let name = expression` creates a variable in the current scope and has that value. Creating it again in the same scope is wrong. `name = expression` changes the nearest one that exists, and it is wrong when there is none. Names are letters, digits and `_`, without a digit first. `let`, `true`, `false`, `null`, `if`, `then`, `else`, `and`, `or`, `not` are not names.
- Operators, from the weakest: `=` (right), `=>`, `if a then b else c`, `or`, `and`, `not`, comparisons `== != < <= > >=` (they cannot be chained), `+ -`, `* / %`, unary `-`, `^` (right), and call `f(x)` or index `l[i]`. So `-2^2` is `-4`, `2^-1` is `0.5`, and `not a == b` is `not (a == b)`.
- `+` adds two numbers, joins two texts or joins two lists. The other arithmetic operators need numbers. `<` and the like need two numbers or two texts. `==` compares lists by content and never fails: values of different types are different. Functions are equal only to themselves. Dividing by zero, also with `%`, is wrong. `%` has the sign of the divisor.
- `and`, `or`, `not` and `if` need `true` or `false` in what they evaluate. `and` and `or` do not evaluate the right side when the left one decides.
- `(a, b) => expression` is a function, `a => expression` too, and `() => 1`. It sees the variables of the place where it was written, and its own are created for each call. A call with another number of arguments is wrong. Recursion works at least 5,000 calls deep: `let f = n => if n == 0 then 0 else 1 + f(n - 1); f(5000)`.
- Index: from 0, negative ones count from the end, for lists and texts. Out of range or not an integer is wrong.
- Built in: `len(x)`, `map(list, f)`, `filter(list, f)`, `fold(list, start, f)`, `range(n)` (0 to n-1), `str(x)`. `str` writes a text as it is, lists as `[1, "a"]` (texts inside with quotes and escapes), and functions as `<function>`. A program may create a variable with the name of a built in.
- `variables` are the outer scope: JavaScript numbers, texts, booleans, `null`, arrays and functions. A program never changes that object.
- Every error is a `LangError` (exported) with `line` and `column`, from 1, of the token where the problem is: the operator, the name, the `(` of the call, the `[` of the index, or the token that was not expected. The end of the program is after its last character.

`format(source)` returns the statements one in each line with `\n` after each, one space around binary operators, `=` and `=>`, one after `,` and after `;`-free keywords, no comments, and only the parentheses that are needed to keep the meaning. A function of one parameter has no parentheses around it: `a => a + 1`. `run(format(s))` is always the same as `run(s)`, and `format(format(s))` is `format(s)`. Numbers are written as JavaScript writes them.
