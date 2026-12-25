# Web kit

Write it in plain JavaScript modules for Node 24, without dependencies and without using the network beyond 127.0.0.1. Every file below is an ES module with named exports. A wrong input means `throw` with an `Error`, unless the text says something else. `accept/` has a few examples: the text decides, also in what they do not cover.

## src/router.mjs
- `createRouter()` returns `{ add(method, pattern, handler), find(method, path) }`. A pattern is `/users/:id/files/*rest`: a part `:name` takes one non-empty part of the path and `*name`, only at the end, takes the rest, also with `/` and also empty.
- `find` returns `{ handler, params }`, `{ allowed: [...] }` with the methods of that path in alphabetical order when only the method is wrong, or `null`. Parts are decoded with `decodeURIComponent` after dividing the path; a part that cannot be decoded finds `null`. A fixed part wins over `:name`, which wins over `*name`, decided from left to right, and a dead end tries the next option. Whatever the order in which they were added. `HEAD` uses the handler of `GET` when it has none of its own, and it is then in `allowed`.
- The path is exact: `/a/` is not `/a`. Adding the same method and an equivalent pattern (`/a/:x` and `/a/:y`) is wrong, and so are a pattern without `/` first, a repeated name and a `*` that is not the end.

## src/query.mjs
- `parseQuery(text)` takes what follows `?` and returns an object without prototype. `+` and `%20` are spaces, a broken `%` stays as it is, `a=1&a=2` is `["1", "2"]`, `a[]=1` is always a list, `a[b][c]=1` is `{ b: { c: "1" } }`, `a` alone is `""`. Empty pairs are ignored. When two pairs do not agree (`a=1&a[b]=2`), the last one wins. The names `__proto__`, `constructor` and `prototype` at any level are ignored. More than 5 levels of `[ ]` make the whole name plain: `a[b][c][d][e][f][g]` with 6 is a key with that text.
- `formatQuery(object)` is the opposite, in the order of the keys, with `encodeURIComponent` for each name and value, but the `[` `]` of the structure stay as they are: `{ a: ["x y"], b: { c: 1 } }` is `a[]=x%20y&b[c]=1`. `undefined` and `null` are left out.

## src/cookies.mjs
- `parseCookies(header)` returns an object without prototype. The first one with a name wins, values may be between quotes, `%XX` is decoded when it can be, and what has no `=` is ignored.
- `formatCookie(name, value, options)` returns the text for `Set-Cookie`. Order: `name=value` (the value with `encodeURIComponent`), `Max-Age`, `Expires` (a `Date`, as `toUTCString`), `Path`, `Domain`, `HttpOnly`, `Secure`, `SameSite`, separated by `; `. Options: `maxAge` (integer), `expires`, `path`, `domain`, `httpOnly`, `secure`, `sameSite` (`strict`, `lax` or `none`, written `Strict`...). `none` without `secure` is wrong, and so are a name that is not a token of HTTP and a path or a domain with `;` or a control character.

## src/body.mjs
- `readBody(request, { limit = 100000 } = {})` returns a promise with the body of a request of `node:http`: an object for `application/json`, the result of `parseQuery` for `application/x-www-form-urlencoded`, a text for `text/*` and a `Buffer` for the rest. The type ignores upper case and its parameters. Without a body it is `undefined`. Errors have a `status`: 413 for more bytes than the limit (also when `content-length` says so, and without keeping what comes later in memory), 400 for JSON or UTF-8 that is not valid, 400 when the request ends before its time.

## src/app.mjs
- `createApp()` returns `{ use(middleware), route(method, pattern, handler), listen(port) }`. `listen` listens on 127.0.0.1 and resolves to `{ port, close() }`. `close` ends idle connections, waits for the requests in progress and then resolves.
- A middleware is `async (context, next)` and a handler `async (context)`. `context` has `request`, `method`, `path`, `params`, `query`, `cookies`, `body()` (only read once, whoever asks), `status` (200), `headers` (an object to fill) and `setCookie(name, value, options)`. Middlewares run in order around the handler, also when no route was found. `next()` resolves to the result of what follows. Calling it twice is wrong.
- What the function returns is the answer: a text is `text/plain; charset=utf-8`, a `Buffer` is `application/octet-stream`, `undefined` or `null` is 204 without a body, anything else JSON as `application/json; charset=utf-8`. A `content-type` in `headers`, in any case, wins.
- No route is 404 `{"error":"Not found"}`, a wrong method is 405 `{"error":"Method not allowed"}` with `Allow: GET, HEAD`. An error with a `status` from 400 to 499 answers with it and `{"error": message}`. Any other error is 500 `{"error":"Internal error"}`, without its message. `HEAD` has the headers of `GET`, with `content-length`, and no body.
