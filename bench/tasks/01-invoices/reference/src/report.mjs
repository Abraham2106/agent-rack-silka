import { formatMoney } from './money.mjs';
export function report(list) {
  if (!list.length) return 'No invoices\n';
  const by = new Map(); for (const i of list) { const c = by.get(i.customer) ?? { name: i.customer, n: 0, total: 0 }; c.n++; c.total += i.total; by.set(i.customer, c); }
  const rows = [...by.values()].sort((a, b) => b.total - a.total || (a.name < b.name ? -1 : 1)); rows.push({ name: 'TOTAL', n: list.length, total: rows.reduce((n, r) => n + r.total, 0) });
  const count = r => r.n === 1 ? '1 invoice' : r.n + ' invoices', wide = f => Math.max(...rows.map(r => f(r).length)), money = r => formatMoney(r.total), a = wide(r => r.name), c = wide(money);
  return rows.map(r => `${r.name.padEnd(a)} | ${count(r)} | ${money(r).padStart(c)}\n`).join('');
}
