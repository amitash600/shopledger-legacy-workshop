const assert = require('node:assert/strict');
const test = require('node:test');

const config = require('../config');
const coupons = require('../lib/coupons');
const invoice = require('../lib/invoice');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

const mixedSlabItems = [
  { id: 1, name: 'Rice', hsn: '1006', price: 100, qty: 2 },
  { id: 2, name: 'Ghee', hsn: '0405', price: 300, qty: 1 },
  { id: 3, name: 'Tea', hsn: '0902', price: 100, qty: 1 }
];

function addBilledOrder(db, items, coupon = '') {
  const { subtotal, discount, tax, total } = pricing.computeTotals(items, coupon);
  return orders.add(db, {
    date: '2021-11-15',
    items,
    coupon,
    subtotal,
    discount,
    tax,
    total
  });
}

test('checkout apportions a valid coupon and computes GST by HSN on discounted lines', () => {
  const coupon = coupons.validate(' save10 ', pricing.subtotal(mixedSlabItems));
  assert.equal(coupon.valid, true);
  assert.equal(coupon.code, 'SAVE10');
  assert.equal(coupon.discount, 60);

  const { lines, ...totals } = pricing.computeTotals(mixedSlabItems, coupon.code);
  assert.deepEqual(totals, {
    subtotal: 600, discount: 60, taxable: 540, tax: 57.6,
    cgst: 28.8, sgst: 28.8, total: 597.6
  });
  assert.deepEqual(lines.map(({ gstPercent, discount, taxable, tax }) => ({
    gstPercent, discount, taxable, tax
  })), [
    { gstPercent: 5, discount: 20, taxable: 180, tax: 9 },
    { gstPercent: 12, discount: 30, taxable: 270, tax: 32.4 },
    { gstPercent: 18, discount: 10, taxable: 90, tax: 16.2 }
  ]);
});

test('invoice shows the billed total and GST breakdown for a mixed-slab order with a coupon', () => {
  const db = { orders: [], nextOrderId: 1001 };
  const order = addBilledOrder(db, mixedSlabItems, 'SAVE10');
  assert.equal(order.total, 597.6);
  assert.equal(order.tax, 57.6);

  const { rows, ...figures } = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures, {
    subtotal: 600, discount: 60, tax: 57.6, cgst: 28.8, sgst: 28.8, total: 597.6
  });
  assert.deepEqual(rows.map(({ hsn, gstPercent, lineTax }) => ({ hsn, gstPercent, lineTax })), [
    { hsn: '1006', gstPercent: 5, lineTax: 9 },
    { hsn: '0405', gstPercent: 12, lineTax: 32.4 },
    { hsn: '0902', gstPercent: 18, lineTax: 16.2 }
  ]);

  const html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">\u20b957\.60/);
  assert.match(html, /Invoice Total<\/td><td class="r">\u20b9597\.60/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice discounts follow the billing cap, minimum and active flag', () => {
  const cases = [
    { coupon: 'SAVE10', price: 2000, billed: [150, 2183] },
    { coupon: 'FLAT50', price: 20, billed: [0, 23.6] },
    { coupon: 'DIWALI20', price: 1000, billed: [0, 1180] }
  ];

  for (const { coupon, price, billed } of cases) {
    // Model a stored coupon. Checkout itself rejects below-minimum and expired coupons.
    const items = [{ name: 'Item', price, qty: 1 }];
    const ledger = pricing.computeTotals(items, coupon);
    const figures = invoice.computeInvoiceFigures({ items, coupon });
    assert.deepEqual([ledger.discount, ledger.total], billed, coupon);
    assert.deepEqual([figures.discount, figures.total], billed, coupon);
  }

  assert.equal(coupons.validate('FLAT50', 20).valid, false);
  assert.equal(coupons.validate('DIWALI20', 1000).valid, false);
});

test('an invoice preserves the billed discount after its coupon is deactivated', t => {
  const db = { orders: [], nextOrderId: 1001 };
  const items = [{ name: 'Ghee', hsn: '0405', price: 300, qty: 1 }];
  const order = addBilledOrder(db, items, 'FLAT50');
  const coupon = config.coupons.FLAT50;
  const originalActive = coupon.active;
  t.after(() => { coupon.active = originalActive; });
  coupon.active = false;

  assert.equal(coupons.validate('FLAT50', 300).valid, false);
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual([figures.discount, figures.tax, figures.total], [50, 30, 280]);
  assert.equal(figures.rows[0].lineTax, 30);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('the invoice uses the same percent, decimal and zero GST overrides as billing', () => {
  const items = [
    { name: 'Percent rate', price: 100, qty: 1, gstRate: 5 },
    { name: 'Decimal rate', price: 100, qty: 1, gstRate: 0.05 },
    { name: 'Zero rate', price: 100, qty: 1, gstRate: 0 }
  ];

  const billed = pricing.computeTotals(items);
  const printed = invoice.computeInvoiceFigures({ items });
  assert.deepEqual(billed.lines.map(line => line.tax), [5, 5, 0]);
  assert.deepEqual(printed.rows.map(row => row.lineTax), [5, 5, 0]);
  assert.deepEqual(printed.rows.map(row => row.gstPercent), [5, 5, 0]);
});

test('invoice GST sums rounded line amounts and splits an odd paisa like checkout', () => {
  const items = [
    { name: 'First item', price: 0.03, qty: 1 },
    { name: 'Second item', price: 0.03, qty: 1 },
    { name: 'Third item', price: 0.03, qty: 1 }
  ];

  const billed = pricing.computeTotals(items);
  const printed = invoice.computeInvoiceFigures({ items });
  assert.deepEqual(printed.rows.map(row => row.lineTax), [0.01, 0.01, 0.01]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.03, 0.02, 0.01, 0.12]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [0.03, 0.02, 0.01, 0.12]);
});

test('CURRENT BEHAVIOUR: reconciliation flags a GST-only difference without an invoice notice', () => {
  const db = { orders: [], nextOrderId: 1001 };
  const items = [{ name: 'Tea', hsn: '0902', price: 100, qty: 1 }];
  const matching = addBilledOrder(db, items);
  const taxOnly = addBilledOrder(db, items);
  taxOnly.tax = 17;
  const higherInvoice = addBilledOrder(db, items);
  higherInvoice.total = 115;
  const lowerInvoice = addBilledOrder(db, items);
  lowerInvoice.total = 123;
  const cancelled = addBilledOrder(db, mixedSlabItems, 'SAVE10');
  cancelled.status = 'cancelled';

  const { rows, ...summary } = reports.getGstReconciliation(db);
  assert.deepEqual(summary, { totalChecked: 4, mismatchCount: 3, totalDelta: 8 });
  assert.deepEqual(rows.map(({ orderId, ledgerTax, invoiceTax, delta, matched }) => ({
    orderId, ledgerTax, invoiceTax, delta, matched
  })), [
    { orderId: matching.id, ledgerTax: 18, invoiceTax: 18, delta: 0, matched: true },
    { orderId: taxOnly.id, ledgerTax: 17, invoiceTax: 18, delta: 0, matched: false },
    { orderId: higherInvoice.id, ledgerTax: 18, invoiceTax: 18, delta: 3, matched: false },
    { orderId: lowerInvoice.id, ledgerTax: 18, invoiceTax: 18, delta: -5, matched: false }
  ]);

  assert.doesNotMatch(invoice.render(matching), /Accountant Reconciliation Notice/);
  assert.doesNotMatch(invoice.render(taxOnly), /Accountant Reconciliation Notice/);
  assert.match(invoice.render(higherInvoice), /by \+\u20b93\.00\./);
  assert.match(invoice.render(lowerInvoice), /by -\u20b95\.00\./);
});
