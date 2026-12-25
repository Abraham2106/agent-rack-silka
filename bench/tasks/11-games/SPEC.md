# Games

Write it in plain JavaScript modules for Node 24, without dependencies and without using the network beyond 127.0.0.1. Every file below is an ES module with named exports. A wrong input means `throw` with an `Error`, unless the text says something else. `accept/` has a few examples: the text decides, also in what they do not cover.

Pure rules of five games. No function changes what it receives. `random` is always a function like `Math.random`.

## src/connect4.mjs
- `newGame()`: `{ cells, turn: "R", winner: null, line: null, over: false }` with `cells` as 6 texts of 7 characters `.`, `R` or `Y`, the first one above. `drop(game, column)` returns the new game; a full column, one that does not exist or a game that ended is wrong. `winner` is `R`, `Y`, `"draw"` or `null`, and `line` the 4 `[row, column]` of the winner, sorted by row and then column (if there are more than 4 or several lines, the first 4 of the first line, looking at directions horizontal, vertical, diagonal down to the right, diagonal down to the left).
- `best(game, depth = 6)`: a column that wins at once if there is one; otherwise it never leaves the other player a win in the next move if that can be avoided, and it finds a forced win within `depth` moves (counting both players). Less than 2 seconds with depth 6.

## src/twenty48.mjs
- `move(board, direction)` with a board of N×N numbers (0 is empty) and `up`, `down`, `left`, `right`: `{ board, gained, moved }`. Each tile joins only once for each move, beginning at the side to which they move. `gained` is the sum of the new tiles.
- `addTile(board, random)`: puts a tile in an empty cell chosen as `floor(random() * empties)` in reading order, and then a second call decides: less than 0.9 is 2, else 4. A full board is wrong. `state(board, goal = 2048)`: `"won"`, `"lost"` (no move is possible) or `"playing"`, and won is looked at first.

## src/minesweeper.mjs
- `create({ width, height, mines, random, safe: [x, y] })`: the mines are never in the safe cell or, when there is room, next to it. `reveal(game, x, y)`, `flag(game, x, y)`, `chord(game, x, y)` (on an open number with exactly that number of flags around, opens the rest around) return a new game. `view(game)` is a list of texts: `#` closed, `F` flag, `.` open without mines around, `1`-`8`, and when it is lost `*` for the mines without a flag, `X` for the one that was opened and `!` for a wrong flag. `status(game)`: `"playing"`, `"won"` (everything without mines is open) or `"lost"`. Opening a `.` opens everything around, and goes on, but not flags. A flag cannot be opened. After the end nothing changes. A board of 500×500 with 10 mines opens in less than 2 seconds, without a stack error. `fromMines(width, height, [[x, y], ...])` creates a game with those mines.

## src/sudoku.mjs
- `solve(text)` takes 81 characters, with `.` or `0` as empty, and returns `{ solution, unique }`, with `solution` `null` when there is none. Any other text is wrong. Hard ones in less than a second. `candidates(text, index)`: the sorted digits that row, column and box permit in an empty cell, `[]` in a full one. `generate(random)`: a puzzle with one solution and at most 40 given digits.

## src/wordle.mjs
- `score(guess, answer)`: a text of `g` (right place), `y` (elsewhere) and `-`, counting repeated letters as the game does: greens first, and yellows from left to right while there are letters left. Different lengths are wrong, and case does not count. `possible(words, history)` with `history` a list of `{ guess, score }`: the words that agree, in their order. `suggest(words, history)`: of the possible ones, the one whose scores against all the possible ones leave the smallest expected number of words (the sum of the squares of the groups); the first one in a tie; `null` when there is none.
