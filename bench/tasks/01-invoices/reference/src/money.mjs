export function parseMoney(text) {
  const m = /^(-?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(String(text).trim());
  if (!m) throw Error('Not an amount: ' + text);
  const n = Number(m[2].replaceAll(',', '')) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(n)) throw Error('Too large: ' + text);
  return m[1] && n ? -n : n;
}
export function formatMoney(cents) {
  if (!Number.isSafeInteger(cents)) throw Error('Not an amount: ' + cents);
  const s = String(Math.abs(cents)).padStart(3, '0');
  return (cents < 0 ? '-' : '') + s.slice(0, -2).replace(/\B(?=(\d{3})+$)/g, ',') + '.' + s.slice(-2);
}
export function share(cents, weights) {
  if (!Number.isSafeInteger(cents) || !Array.isArray(weights) || !weights.every(w => Number.isFinite(w) && w >= 0)) throw Error('Wrong amount or weights');
  // Weights may have decimals: all of them grow by one power of ten until they are whole.
  const text = weights.map(w => { const [m, e = '0'] = w.toString().split('e'); const [i, d = ''] = m.split('.'); return { n: BigInt(i + d), e: Number(e) - d.length }; });
  const low = Math.min(0, ...text.map(t => t.e)), big = text.map(t => t.n * 10n ** BigInt(t.e - low)), total = big.reduce((a, b) => a + b, 0n);
  if (!total) throw Error('No weight above 0');
  const amount = BigInt(Math.abs(cents)), parts = big.map(w => amount * w / total), rest = big.map((w, i) => ({ i, r: amount * w % total }));
  let left = Number(amount - parts.reduce((a, b) => a + b, 0n));
  for (const { i } of rest.sort((a, b) => a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1)) if (left-- > 0) parts[i]++;
  return parts.map(p => cents < 0 && p ? -Number(p) : Number(p));
}
