'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const rules = require('./rules.js');
const { parseInvoices, parsePayments, reconcile, formatCents, normalize, toReportCSV } = rules;
const invoiceHeader = 'invoice_number,customer,issue_date,due_date,currency,amount';
const paymentHeader = 'payment_id,date,method,payer,reference,currency,gross,fee';
const invoice = (number, customer, amount, due = '2026-11-15') =>
  [number, customer, '2026-11-01', due, 'USD', amount].join(',');
const payment = (id, payer, gross, reference = '', date = '2026-11-15') =>
  [id, date, 'ach', payer, reference, 'USD', gross, ''].join(',');
const run = (invoiceRows, paymentRows, options) => reconcile(
  parseInvoices([invoiceHeader, ...invoiceRows].join('\n')).invoices,
  parsePayments([paymentHeader, ...paymentRows].join('\n')).payments,
  { asOf: rules.SAMPLE_AS_OF, ...options });

test('sample produces every rule and status and balances to the cent', () => {
  const { invoices, errors: invoiceErrors } = parseInvoices(rules.SAMPLE_INVOICES_CSV);
  const { payments, errors: paymentErrors } = parsePayments(rules.SAMPLE_PAYMENTS_CSV);
  assert.deepEqual(invoiceErrors.map(({ row }) => row), [18]);
  assert.deepEqual(paymentErrors.map(({ row }) => row), [19]);
  const result = reconcile(invoices, payments, { asOf: rules.SAMPLE_AS_OF });
  const byNumber = Object.fromEntries(result.matches.map((match) => [match.invoice.number, match]));
  for (const [number, rule, status] of [
    [1042, 'REFERENCE', 'paid'], [1043, 'REFERENCE', 'paid'], [1044, 'REFERENCE', 'paid'],
    [1045, 'REFERENCE', 'paid'], [1046, 'AMOUNT_PAYER', 'paid'], [1047, 'AMOUNT_PAYER', 'paid'],
    [1048, 'AMOUNT_ONLY', 'paid'], [1049, 'PAYER_PARTIAL', 'short_paid'],
    [1050, 'REFERENCE', 'paid_within_tolerance'], [1051, 'REFERENCE', 'overpaid']
  ]) {
    const match = byNumber['INV-' + number];
    assert.equal(match.payments[0].rule, rule);
    assert.equal(match.status, status);
  }
  assert.deepEqual(byNumber['INV-1043'].payments.map(({ payment, applied }) => [payment.id, applied]), [['P02', 65000]]);
  assert.deepEqual(byNumber['INV-1044'].payments.map(({ payment, applied }) => [payment.id, applied]), [['P02', 75000]]);
  assert.match(byNumber['INV-1050'].notes[0], /short by 0\.50/);
  assert.equal(byNumber['INV-1050'].payments[0].payment.net, 39735);
  assert.equal(byNumber['INV-1057'].status, 'open');
  assert.deepEqual(result.openInvoices.map(({ daysOverdue }) => daysOverdue), [11, 8, 7, 4]);
  assert.deepEqual(result.unmatchedPayments.map(({ reason }) => reason),
    ['duplicate', 'ambiguous', 'no_invoice', 'no_invoice']);
  assert.deepEqual(result.unmatchedPayments[1].candidates, ['INV-1052', 'INV-1053']);
  assert.match(result.unmatchedPayments[1].message, /INV-1052.*INV-1053/);
  assert.deepEqual(result.summary, {
    invoices: 16, payments: 17, matchedHigh: 11, needsReview: 3, paid: 11, shortPaid: 1,
    overpaid: 1, open: 3, unmatchedPayments: 4, duplicates: 1, invoiced: 877000,
    received: 810150, fees: 4169, netDeposited: 805981, openBalance: 168000,
    unappliedCash: 101200, writtenOff: 50, difference: 0
  });
});

test('tolerance includes both edges and honors zero', () => {
  for (const [gross, tolerance, status, unapplied] of [
    ['8.99', 100, 'short_paid', 0], ['9', 100, 'paid_within_tolerance', 0],
    ['10', 0, 'paid', 0], ['9.99', 0, 'short_paid', 0],
    ['11', 100, 'paid_within_tolerance', 100], ['11.01', 100, 'overpaid', 101]
  ]) {
    const result = run([invoice('INV-101', 'Acme', 10)], [payment('P', 'Acme', gross, 'INV-101')], { tolerance });
    assert.equal(result.matches[0].status, status);
    assert.equal(result.summary.unappliedCash, unapplied);
    const { invoiced, received, unappliedCash, openBalance, writtenOff, difference } = result.summary;
    assert.equal(writtenOff, gross === '9' ? 100 : 0);
    assert.equal(difference, invoiced - received + unappliedCash - openBalance - writtenOff);
    assert.equal(difference, 0);
  }
});

test('references allocate in written order and numeric shorthand requires a whole token', () => {
  const result = run([invoice('INV-101', 'A', 10), invoice('INV-102', 'B', 10)], [
    payment('P1', 'X', 14, 'Payment for 102, then 101'.replace(',', '')),
    payment('P2', 'X', 1, 'Payment for 9101')
  ]);
  assert.deepEqual(result.matches.map(({ paid }) => paid), [400, 1000]);
  assert.equal(result.unmatchedPayments[0].payment.id, 'P2');
});

test('duplicates include day seven and exclude day eight', () => {
  const result = run([invoice('INV-101', 'Acme', 10)], [
    payment('later', 'Acme', 10, 'INV-101', '2026-11-23'),
    payment('repeat', 'Acme LLC', 10, 'INV-101', '2026-11-22'),
    payment('original', 'Acme', 10, 'INV-101')
  ]);
  assert.deepEqual(result.unmatchedPayments.map(({ reason }) => reason), ['duplicate']);
  assert.equal(result.matches[0].status, 'overpaid');
  assert.deepEqual(result.matches[0].payments.map(({ payment }) => payment.id), ['original', 'later']);
  assert.match(result.unmatchedPayments[0].message, /original/);
});

test('payer normalization, due-date order, row tie-breaks, and future due dates', () => {
  assert.equal(normalize('LTD. Cocoa, Inc. / LLC'), 'cocoa');
  const result = run([
    invoice('late', 'Cocoa', 10, '2026-12-01'),
    invoice('first', 'Cocoa', 10),
    invoice('second', 'Cocoa', 10)
  ], [payment('P1', 'Cocoa Co.', 10), payment('P2', 'Cocoa Company', 3)]);
  assert.deepEqual(result.matches.map(({ paid }) => paid), [0, 1000, 300]);
  assert.deepEqual(result.openInvoices.map(({ invoice, daysOverdue }) => [invoice.number, daysOverdue]),
    [['second', 15], ['late', 0]]);
});

test('CSV handles BOM, header order and case, CRLF, blanks, quoted money and multiline fields', () => {
  const input = '\uFEFFAMOUNT,Currency,DUE_DATE,ISSUE_DATE,CUSTOMER,INVOICE_NUMBER\r\n\r\n' +
    '"1,234.50",USD,2026-11-30,2024-02-29,"A, ""B""\r\nC",INV-101\r\n' +
    '10,USD,2026-11-30,2026-11-01,A,inv 101\r\n' +
    '1.001,USD,2026-11-30,2026-11-01,A,INV-102\r\n' +
    '10,EUR,2026-11-30,2026-11-01,A,INV-103\r\n' +
    '10,USD,2026-11-30,2026-02-29,A,INV-104\r\n' +
    '10,USD,2026-11-30,2026-11-01,A\r\n';
  const result = parseInvoices(input);
  assert.deepEqual(result.invoices, [{
    row: 2, number: 'INV-101', customer: 'A, "B"\r\nC', issueDate: '2024-02-29',
    dueDate: '2026-11-30', currency: 'USD', amount: 123450
  }]);
  assert.deepEqual(result.errors.map(({ row }) => row), [3, 4, 5, 6, 7]);
  assert.deepEqual(parseInvoices('customer\nA').errors.map(({ row }) => row), [1]);
  const parsed = parsePayments(paymentHeader + '\n' +
    'p,2026-11-01,STRIPE,A,,USD,1.2,\nq,2026-11-01,cash,A,,USD,1,\n' +
    'r,2026-11-01,wire,A,,USD,1,0.001\ns,2026-11-01,ach,"broken"x,,USD,1,');
  assert.deepEqual(parsed.payments.map(({ method, gross, fee, net }) => [method, gross, fee, net]),
    [['stripe', 120, 0, 120]]);
  assert.deepEqual(parsed.errors.map(({ row }) => row), [3, 4, 5]);
});

test('report quotes CSV, escapes all formula prefixes, and includes decisions once', () => {
  const result = run([invoice('=1', '+Party', 1234.5)], []);
  result.unmatchedPayments.push(...['-', '@', '\t', '\r'].map((prefix) => ({
    payment: { id: prefix + 'P', payer: 'A, "B"', gross: 1 },
    reason: 'no_invoice', message: 'No match'
  })));
  const report = toReportCSV(result, { 'invoice:=1': { status: 'approved', note: '@note' } });
  assert.equal(report, 'type,id,party,amount,status,rule,note,decision\r\n' +
    "invoice,'=1,'+Party,\"1,234.50\",open,,'@note,approved\r\n" +
    "payment,'-P,\"A, \"\"B\"\"\",0.01,no_invoice,,No match,pending\r\n" +
    "payment,'@P,\"A, \"\"B\"\"\",0.01,no_invoice,,No match,pending\r\n" +
    "payment,'\tP,\"A, \"\"B\"\"\",0.01,no_invoice,,No match,pending\r\n" +
    "payment,\"'\rP\",\"A, \"\"B\"\"\",0.01,no_invoice,,No match,pending");
  assert.equal(formatCents(-123450), '-1,234.50');
  assert.equal(formatCents(0), '0.00');
});

test('classic script exposes the same API without Node globals', () => {
  const browser = {};
  runInNewContext(readFileSync(require.resolve('./rules.js'), 'utf8'), browser);
  assert.deepEqual(Object.keys(browser.LooseEnds), Object.keys(rules));
  assert.equal(browser.LooseEnds.formatCents(123450), '1,234.50');
});

test('detects a duplicate of the payment that settled a partially paid invoice', () => {
  const result = run([invoice('INV-101', 'Acme', 10)], [
    payment('deposit', 'Acme', 4, 'INV-101'),
    payment('balance', 'Acme', 6),
    payment('retry', 'Acme', 6)
  ]);
  assert.equal(result.matches[0].paid, 1000);
  assert.equal(result.unmatchedPayments[0].reason, 'duplicate');
  assert.match(result.unmatchedPayments[0].message, /balance/);
});

test('reference matching respects invoice number boundaries', () => {
  for (const reference of ['inv 1042', 'inv1042', 'pymt inv1042 thx', 'Payment for 1042']) {
    const result = run([invoice('INV-1042', 'A', 10)], [payment('P', 'B', 4, reference)]);
    assert.equal(result.matches[0].payments[0]?.rule, 'REFERENCE', reference);
  }
  const result = run([invoice('INV-1042', 'A', 10), invoice('INV-10420', 'B', 10)], [
    payment('P', 'C', 4, 'INV-10420')
  ]);
  assert.deepEqual(result.matches.map(({ paid }) => paid), [0, 400]);
});

test('a nonduplicate payment stays with its named paid invoice', () => {
  const result = run([invoice('INV-101', 'A', 10), invoice('INV-102', 'A', 4)], [
    payment('original', 'A', 10, 'INV-101'),
    payment('extra', 'A', 4, 'INV-101')
  ]);
  assert.deepEqual(result.matches.map(({ paid, status }) => [paid, status]), [
    [1400, 'overpaid'], [0, 'open']
  ]);
  assert.equal(result.matches[0].payments[1].rule, 'REFERENCE');
});

test('empty normalized names do not qualify for payer matching or duplicate detection', () => {
  const result = run([invoice('INV-101', '', 10)], [
    payment('partial', 'LLC', 3),
    payment('exact', 'Inc.', 10)
  ]);
  assert.equal(result.matches[0].payments[0].rule, 'AMOUNT_ONLY');
  assert.deepEqual(result.unmatchedPayments.map(({ payment }) => payment.id), ['partial']);

  const named = run([invoice('INV-101', '', 10)], [
    payment('original', '', 10, 'INV-101'),
    payment('extra', 'LLC', 10, 'INV-101')
  ]);
  assert.equal(named.matches[0].paid, 2000);
  assert.equal(named.summary.duplicates, 0);
});

test('parsePayments reports a repeated payment ID on the later row', () => {
  const result = parsePayments([
    paymentHeader, payment('P1', 'A', 10), payment('P1', 'B', 20), payment('P2', 'B', 20)
  ].join('\n'));
  assert.deepEqual(result.payments.map(({ id, row }) => [id, row]), [['P1', 2], ['P2', 4]]);
  assert.deepEqual(result.errors, [{ row: 3, message: 'Duplicate payment ID' }]);
});
