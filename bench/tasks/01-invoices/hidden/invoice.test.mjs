import test from 'node:test';
import assert from 'node:assert/strict';
import { invoices } from '../src/invoice.mjs';
import { report } from '../src/report.mjs';
const rules = [{ upTo: null, rate: 0 }];
const head = 'price,quantity,item,customer,invoice,note\n';
test('order, columns, blank rows', () => {
  const list = invoices(head + '1,1,x,Bo,2,n\n\n2,1,"y,z",Al,1,\n3,2,w,Bo,2,\n', { rules });
  assert.deepEqual(list.map(i => [i.invoice, i.customer, i.subtotal, i.discount, i.total]), [['2', 'Bo', 700, 0, 700], ['1', 'Al', 200, 0, 200]]);
  assert.equal(list[1].lines[0].item, 'y,z');
});
test('errors name the row', () => {
  const bad = (row, n) => assert.throws(() => invoices(head + '1,1,x,Bo,2,\n\n' + row + '\n', { rules }), new RegExp('row ' + n + '\\b'));
  bad('1,0,x,Bo,2,', 4); bad('1,1.5,x,Bo,2,', 4); bad('-1,1,x,Bo,2,', 4); bad('q,1,x,Bo,2,', 4); bad('1,1,x,Al,2,', 4);
  assert.throws(() => invoices('invoice,customer,item,quantity\n', { rules }));
});
test('discount', () => {
  const [i] = invoices(head + '0.33,1,x,Bo,2,\n0.66,1,y,Bo,2,\n', { rules: [{ upTo: null, rate: 50 }], discounts: { Bo: 10 } });
  assert.deepEqual([i.subtotal, i.discount, i.lines.map(l => l.discount), i.tax, i.total], [99, 9, [3, 6], 45, 135]);
  const [z] = invoices(head + '0,1,x,Bo,2,\n', { rules, discounts: { Bo: 10 } });
  assert.equal(z.total, 0);
  const [t] = invoices(head + '1,1,x,toString,2,\n', { rules, discounts: {} });
  assert.equal(t.discount, 0);
});
test('report', () => {
  const inv = (customer, total) => ({ customer, total });
  assert.equal(report([inv('b', 100), inv('Zed', 100), inv('b', 123400)]), 'b     | 2 invoices | 1,235.00\nZed   | 1 invoice |     1.00\nTOTAL | 3 invoices | 1,236.00\n');
  assert.equal(report([inv('b', 5), inv('a', 5), inv('B', 5)]).split('\n').slice(0, 3).map(l => l[0]).join(''), 'Bab');
  assert.equal(report([]), 'No invoices\n');
});
