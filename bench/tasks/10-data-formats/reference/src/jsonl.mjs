export async function* readLines(source, { skipBad = false, maxLine = 1000000 } = {}) {
  const decoder = new TextDecoder(); let kept = '', line = 0; const fail = (m, n) => Object.assign(Error(`line ${n}: ${m}`), { line: n });
  function* read(text) { line++; if (text.length > maxLine) throw fail('Too long', line); if (!text.trim()) return; let v; try { v = JSON.parse(text); } catch { if (skipBad) return; throw fail('Not JSON', line); } yield v; }
  for await (const piece of source) { kept += typeof piece === 'string' ? piece : decoder.decode(piece, { stream: true }); let from = 0, e; while ((e = kept.indexOf('\n', from)) >= 0) { yield* read(kept.slice(from, e).replace(/\r$/, '')); from = e + 1; } kept = kept.slice(from); if (kept.length > maxLine + 1) throw fail('Too long', line + 1); }
  kept += decoder.decode(); if (kept) yield* read(kept);
}
