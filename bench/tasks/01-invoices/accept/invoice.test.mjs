import test from 'node:test';
import assert from 'node:assert/strict';
import { invoices } from '../src/invoice.mjs';
import { report } from '../src/report.mjs';
test('invoice and report', () => {
  const list = invoices('invoice,customer,item,quantity,price\nA1,Ana,pen,2,1.50\nA1,Ana,ink,1,7.00\n', { rules: [{ upTo: null, rate: 10 }], discounts: { Ana: 10 } });
  assert.deepEqual(list, [{ invoice: 'A1', customer: 'Ana', lines: [{ item: 'pen', quantity: 2, price: 150, amount: 300, discount: 30 }, { item: 'ink', quantity: 1, price: 700, amount: 700, discount: 70 }], subtotal: 1000, discount: 100, tax: 90, total: 990 }]);
  assert.equal(report(list), 'Ana   | 1 invoice | 9.90\nTOTAL | 1 invoice | 9.90\n');
});
