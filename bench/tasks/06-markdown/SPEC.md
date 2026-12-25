# Markdown

Write it in plain JavaScript modules for Node 24, without dependencies and without using the network beyond 127.0.0.1. Every file below is an ES module with named exports. A wrong input means `throw` with an `Error`, unless the text says something else. `accept/` has a few examples: the text decides, also in what they do not cover.

## src/markdown.mjs
`render(text)` returns HTML. It follows only these rules, in this order of importance:

**Blocks.** Lines end with `\n` or `\r\n`. Each block of the result ends with `\n`.
- A line of three or more `` ` ``, with an optional word after it, opens code until a line with at least as many `` ` `` and nothing else, or the end: `<pre><code class="language-js">...</code></pre>`, without the class when there is no word. The content is as it is, with a `\n` after each line.
- `#` to `######` and at least one space: `<h1>`. A `#` tail after a space is removed. Its `id` is the text without marks in lower case, letters and digits of any language kept, each group of anything else as one `-`, none at the ends; `section` when nothing is left. A repeated one gets `-2`, `-3` and so on, and never repeats another id.
- Three or more `-`, `*` or `_` of the same, with optional spaces between them, and nothing else: `<hr>`.
- `>` with an optional space: `<blockquote>\n...</blockquote>`, whose content is again Markdown. A line without `>` ends it.
- Lists: `- `, `* ` or `+ ` for `<ul>`, `1. ` or `1) ` (1 to 9 digits) for `<ol>`, with `start="n"` if the first is not 1. Another mark begins another list. Lines indented at least to the column of the text of the item belong to it, without that indentation, and are again Markdown. An empty line between two items or between two blocks of one item makes the list loose. In a tight one the paragraphs of the items have no `<p>`. An item is `<li>...</li>`: with one tight paragraph `<li>text</li>`, otherwise `<li>` + blocks + `</li>`, where a tight paragraph before other blocks is its text and `\n`.
- A table: a line with `|`, then a line of `---`, `:--`, `--:`, `:-:` with the same number of cells, then the lines with `|` until one without it. The `|` at the ends are optional, `\\|` is a `|` of the text. `<table>\n<thead>\n<tr><th>a</th></tr>\n</thead>\n<tbody>\n<tr><td>1</td></tr>\n</tbody>\n</table>`, without `<tbody>` when there are no rows. `style="text-align:right"` (or left, center) in each cell of that column. Missing cells are empty and those that are too many are left out.
- Anything else is a paragraph: consecutive lines, without spaces at the beginning, until an empty line or another block. A list with another number than 1 does not interrupt a paragraph. A table does not either. Two spaces or `\\` at the end of a line, except the last, are `<br>\n`. Other line breaks stay, and the spaces before them go.

**Inside a line.**
- `` `code` ``: from a group of `` ` `` to the next group of the same length. One space at each side is removed when both are there and there is something else. A group without its pair is text.
- `\\` before a punctuation character of ASCII makes it text.
- `[text](address "title")`, with the title optional; the address has no spaces and may have balanced `( )`. `![alt](address)` is `<img src="" alt="">` with the alt without marks. `<https://...>` is a link to itself. An address whose scheme is not `http`, `https` or `mailto` (without counting spaces, control characters and case) is left out: only the text of the link, or the alt, remains. A link has no other link inside. Order of attributes: `href`, `title`.
- `**strong**`, `*em*`, `~~del~~`, and `__` and `_` the same as `*` but only when no letter or digit touches them on the outside. The opening mark has no space after it and the closing one none before. They can be one inside the other, `***both***` is `<em><strong>both</strong></em>`, and a mark without its pair is text.
- All the rest is text: `&`, `<`, `>` and `"` become `&amp;`, `&lt;`, `&gt;`, `&quot;`. HTML in the text is never passed on. Everything is linear in practice: 50,000 characters `*`, `[` or `` ` `` take less than a second.
