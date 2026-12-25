# Invoices

Write it in plain JavaScript modules for Node 24, without dependencies and without using the network beyond 127.0.0.1. Every file below is an ES module with named exports. A wrong input means `throw` with an `Error`, unless the text says something else. `accept/` has a few examples: the text decides, also in what they do not cover.

## src/money.mjs
- `parseMoney(text)` returns an integer number of cents. Accepts an optional `-` first, digits with or without `,` between groups of three, and optionally `.` with one or two decimals: `"1,234.5"` is 123450. Spaces around are ignored. Anything else is wrong, such as `"1,23"`, `"1."`, `".5"`, `""` or `"12,3456"`.
- `formatMoney(cents)` is the opposite, with `,` between groups and always two decimals: `-123450` is `"-1,234.50"`. Only safe integers are right. Zero is `"0.00"`, also for `-0`.
- `share(cents, weights)` divides an amount in integer parts proportional to the weights (numbers of at least 0, at least one above 0). The parts add up exactly to `cents`. Each part is first rounded toward zero, and the cents that are left go one by one to the parts with the largest lost fraction, the first one in a tie. It works the same with a negative amount.

## src/csv.mjs
- `parseCsv(text)` returns a list of rows, each a list of texts. Fields are separated by `,`, rows by `\n` or `\r\n`. A field that begins with `"` ends at the next `"` that is not doubled, may hold commas and line breaks, and `""` in it is one `"`. After the closing quote only a separator or the end may follow. A quote that never closes is wrong. One line break at the end adds no row. An empty text has no rows. A blank line is a row with one empty field.
- `toCsv(rows)` writes them with `\n` after each row, and quotes only the fields that have `,`, `"`, `\r` or `\n`, or that begin or end with a space.

## src/tax.mjs
- `taxOf(cents, rules)` where `rules` is a list of `{ upTo, rate }` with `upTo` in cents, rising, and the last one `null` (no limit). Each part of the amount pays the rate, in percent, of its own range. The sum is rounded once at the end, to the nearest cent, and half goes to the even one. A negative amount pays 0. Rules that are empty, not rising or without the last `null` are wrong. Rates may have decimals such as `8.25`, and the result has to be exact: `taxOf(200, [{ upTo: null, rate: 8.25 }])` is 16 (16.5 goes to 16).

## src/invoice.mjs
- `invoices(csv, { rules, discounts })` reads a CSV whose first row has the names of the columns, in any order: `invoice`, `customer`, `item`, `quantity`, `price`. More columns are ignored, a missing one is wrong. `quantity` is a positive integer and `price` a text for `parseMoney`, not negative. A row that is only one empty field is skipped.
- It returns one object for each invoice, in the order in which each first appears: `{ invoice, customer, lines, subtotal, discount, tax, total }`, all amounts in cents. `lines` has `{ item, quantity, price, amount, discount }`.
- `discounts` is an optional object from customer to percent (0 to 100). The discount of an invoice is `subtotal * percent / 100` rounded down, and it is divided between its lines with `share` by their amounts. The tax is on the subtotal minus the discount.
- Two rows of one invoice with different customers are wrong. The message of an error in a row has `row N`, where N counts the rows of the CSV from 1, with the header.

## src/report.mjs
- `report(list)` takes what `invoices` returns and gives a text: one line for each customer, sorted by total from more to less and then by name (plain comparison of the texts), as `name | N invoices | total`, with `1 invoice` for one. The names are filled with spaces to the longest one and the amounts, from `formatMoney`, are aligned to the right with the longest; the middle part is not filled. The last line is `TOTAL` in the same form. Each line ends with `\n`. Without invoices the text is `No invoices\n`.
