# Durable store

Write it in plain JavaScript modules for Node 24, without dependencies and without using the network beyond 127.0.0.1. Every file below is an ES module with named exports. A wrong input means `throw` with an `Error`, unless the text says something else. `accept/` has a few examples: the text decides, also in what they do not cover.

## src/store.mjs
`open(directory, options = {})` returns (a promise of) a store of texts that survives a crash. The directory is created when it is missing. Keys and values are texts of any content.

- `get(key)` returns the value or `undefined`, `has(key)`, `size` and `keys({ prefix = "", after, limit } = {})`: the keys in the order of a plain comparison, only those that begin with `prefix` and come after `after`, at most `limit`. All of them are synchronous.
- `set(key, value)`, `delete(key)` (resolves to whether it was there) and `batch(list)` with `{ set: key, value }` or `{ delete: key }` return promises. When a promise resolves, the change is in a file and `fsync` was called. `get` shows a change as soon as the call was made. A batch is kept whole or not at all, also after a crash.
- Calls made at the same time share the `fsync`: 1,000 calls to `set` without waiting between them take fewer than 50 calls to `fsync`. The option `fsync` (an async function that receives a file handle of `node:fs/promises`) replaces the normal one.
- `snapshot()` returns an object with the same reading methods over what the store had at that moment, whatever comes later.
- `compact()` leaves in the directory only what the current data needs. Writes made meanwhile are not lost. By itself, the store does it when the files are larger than `options.compactAt` bytes (1 MB by default) and at least four times larger than after the last time.
- `close()` waits for what is pending. After it every method fails, and calling `close` again does nothing.
- One directory has one open store: another `open` in the same process or in another one that is alive fails with the `code` `E_LOCKED`. The lock of a process that died does not count.
- A crash can leave the last write incomplete or damaged. `open` then keeps everything before it, ignores the damaged end, and new writes work and survive another opening. Damage that has valid records after it means that data was lost: `open` fails with the `code` `E_CORRUPT`.
- If writing fails, the promises of those changes reject, `get` shows again what is in the files, and later calls may work.
