function decimal(n) { const [m, e = '0'] = String(n).split('e'), [i, d = ''] = m.split('.'); return { n: BigInt(i + d), e: Number(e) - d.length }; }
export function taxOf(cents, rules) {
  if (!Number.isSafeInteger(cents) || !Array.isArray(rules) || !rules.length || rules.at(-1).upTo !== null) throw Error('Wrong rules');
  let from = 0;
  const rates = rules.map(r => { if (typeof r.rate !== 'number' || !(r.rate >= 0) || !Number.isFinite(r.rate)) throw Error('Wrong rate'); return decimal(r.rate); });
  const low = Math.min(0, ...rates.map(r => r.e)); let sum = 0n;
  rules.forEach((r, i) => {
    if (i < rules.length - 1 && !(Number.isSafeInteger(r.upTo) && r.upTo > from)) throw Error('Ranges have to rise');
    sum += BigInt(Math.max(0, Math.min(cents, r.upTo ?? Infinity) - from)) * rates[i].n * 10n ** BigInt(rates[i].e - low); from = r.upTo;
  });
  const by = 100n * 10n ** BigInt(-low), whole = sum / by, twice = sum % by * 2n;
  return Number(twice > by || (twice === by && whole % 2n) ? whole + 1n : whole);
}
