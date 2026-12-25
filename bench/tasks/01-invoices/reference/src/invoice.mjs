import { parseCsv } from './csv.mjs'; import { parseMoney, share } from './money.mjs'; import { taxOf } from './tax.mjs';
export function invoices(csv, { rules, discounts = {} }) {
  const [head = [], ...rows] = parseCsv(csv), at = Object.fromEntries(['invoice', 'customer', 'item', 'quantity', 'price'].map(n => [n, head.indexOf(n)]));
  for (const n in at) if (at[n] < 0) throw Error('row 1: no column ' + n);
  const found = new Map();
  rows.forEach((r, i) => {
    if (r.length === 1 && r[0] === '') return;
    try {
      const v = Object.fromEntries(Object.entries(at).map(([n, k]) => { if (r[k] === undefined) throw Error('no ' + n); return [n, r[k]]; })), quantity = Number(v.quantity), price = parseMoney(v.price);
      if (!/^\s*\d+\s*$/.test(v.quantity) || quantity < 1 || !Number.isSafeInteger(quantity)) throw Error('wrong quantity'); if (price < 0) throw Error('negative price');
      const one = found.get(v.invoice) ?? { invoice: v.invoice, customer: v.customer, lines: [] }; if (one.customer !== v.customer) throw Error('another customer');
      found.set(v.invoice, one); one.lines.push({ item: v.item, quantity, price, amount: quantity * price });
    } catch (e) { throw Error(`row ${i + 2}: ${e.message}`); }
  });
  return [...found.values()].map(({ invoice, customer, lines }) => {
    const subtotal = lines.reduce((n, l) => n + l.amount, 0), percent = Object.hasOwn(discounts, customer) ? discounts[customer] : 0;
    if (!(percent >= 0 && percent <= 100)) throw Error('Wrong discount for ' + customer);
    const [i, d = ''] = percent.toFixed(10).split('.'), discount = Number(BigInt(subtotal) * BigInt(i + d) / 10n ** 12n), parts = subtotal ? share(discount, lines.map(l => l.amount)) : lines.map(() => 0);
    const tax = taxOf(subtotal - discount, rules);
    return { invoice, customer, lines: lines.map((l, k) => ({ ...l, discount: parts[k] })), subtotal, discount, tax, total: subtotal - discount + tax };
  });
}
