'use strict';

(() => {
  const normalize = (s) => s.toLowerCase()
    .replace(/\b(?:inc|llc|ltd|co|corp|company)\b/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');

  function* csv(text) {
    text = text.replace(/^\uFEFF/, '');
    let fields = [], field = '', quoted = false, closed = false, bad = false;
    let started = false;
    for (let i = 0; i <= text.length; i++) {
      const char = text[i];
      if (quoted && char !== undefined) {
        if (char !== '"') field += char;
        else if (text[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
        continue;
      }
      if (char === undefined || char === '\r' || char === '\n') {
        if (started) yield { fields: [...fields, field], bad: bad || quoted };
        if (char === '\r' && text[i + 1] === '\n') i++;
        fields = [];
        field = '';
        quoted = closed = bad = started = false;
        continue;
      }
      started = true;
      if (char === ',') {
        fields.push(field);
        field = '';
        closed = false;
      } else if (char === '"' && !field && !closed) quoted = true;
      else {
        bad ||= closed || char === '"';
        field += char;
      }
    }
  }

  function validDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
  }

  function cents(value) {
    if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) return NaN;
    const negative = value.startsWith('-');
    const [whole, fraction = ''] = value.replace(/[-,]/g, '').split('.');
    const amount = Number(whole + fraction.padEnd(2, '0'));
    return Number.isSafeInteger(amount) ? (negative ? -amount : amount) : NaN;
  }

  function parse(text, required, convert) {
    const records = csv(text);
    const header = records.next().value;
    const names = header?.fields.map((field) => field.trim().toLowerCase());
    const rows = [], errors = [];
    if (!names || header.bad || required.some((name) => !names.includes(name))) {
      return { rows, errors: [{ row: 1, message: 'Missing or invalid required header' }] };
    }
    let row = 1;
    for (const record of records) {
      row++;
      const values = record.fields;
      const entry = record.bad || values.length !== names.length
        ? 'Invalid CSV record'
        : convert(required.map((name) => values[names.indexOf(name)]), row);
      if (typeof entry === 'string') errors.push({ row, message: entry });
      else rows.push(entry);
    }
    return { rows, errors };
  }

  function parseInvoices(text) {
    const seen = new Set();
    const { rows: invoices, errors } = parse(text,
      ['invoice_number', 'customer', 'issue_date', 'due_date', 'currency', 'amount'],
      ([number, customer, issueDate, dueDate, currency, rawAmount], row) => {
        const amount = cents(rawAmount);
        if (!validDate(issueDate) || !validDate(dueDate)) return 'Invalid date';
        if (currency !== 'USD') return 'Invalid currency';
        if (!Number.isFinite(amount)) return 'Invalid amount';
        const key = normalize(number);
        if (seen.has(key)) return 'Duplicate invoice number';
        seen.add(key);
        return { row, number, customer, issueDate, dueDate, currency, amount };
      });
    return { invoices, errors };
  }

  function parsePayments(text) {
    const seen = new Set();
    const { rows: payments, errors } = parse(text,
      ['payment_id', 'date', 'method', 'payer', 'reference', 'currency', 'gross', 'fee'],
      ([id, date, rawMethod, payer, reference, currency, rawGross, rawFee], row) => {
        const method = rawMethod.toLowerCase();
        const gross = cents(rawGross), fee = rawFee === '' ? 0 : cents(rawFee);
        if (!validDate(date)) return 'Invalid date';
        if (currency !== 'USD') return 'Invalid currency';
        if (!['stripe', 'ach', 'wire', 'check'].includes(method)) return 'Invalid payment method';
        if (![gross, fee, gross - fee].every(Number.isSafeInteger)) return 'Invalid money';
        if (seen.has(id)) return 'Duplicate payment ID';
        seen.add(id);
        return { row, id, date, method, payer, reference, currency, gross, fee, net: gross - fee };
      });
    return { payments, errors };
  }

  const days = (from, to) => (Date.parse(to) - Date.parse(from)) / 86400000;
  const compare = (a, b) => (a > b) - (a < b);
  const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);

  function referenceIndex(reference, number) {
    const key = normalize(number);
    if (!key) return -1;
    const numeric = key.match(/\d{3,}$/)?.[0];
    const alphanumeric = '[\\p{L}\\p{N}]';
    const exact = [...key].join('[^\\p{L}\\p{N}]*');
    const alternatives = numeric ? exact + '|' + numeric : exact;
    const token = new RegExp('(?<!' + alphanumeric + ')(?:' + alternatives + ')(?!' + alphanumeric + ')', 'u');
    return token.exec(reference.toLowerCase())?.index ?? -1;
  }

  const sameName = (a, b) => {
    const key = normalize(a);
    return key !== '' && key === normalize(b);
  };

  function reconcile(invoices, payments, { asOf, tolerance = 100 }) {
    const matches = invoices.map((invoice) => ({
      invoice, payments: [], paid: 0, remaining: invoice.amount, status: 'open', notes: []
    }));
    const byDue = [...matches].sort((a, b) =>
      compare(a.invoice.dueDate, b.invoice.dueDate) || a.invoice.row - b.invoice.row);
    const ordered = [...payments].sort((a, b) => compare(a.date, b.date) || a.row - b.row);
    const resolved = new Set(), high = new Set(), review = new Set();
    const issues = new Map();
    const apply = (match, payment, applied, rule, confidence) => {
      match.payments.push({ payment, applied, rule, confidence });
      match.paid += applied;
      match.remaining -= applied;
      resolved.add(payment);
      (confidence === 'high' ? high : review).add(payment);
    };
    const duplicate = (payment, candidates) => {
      for (const match of candidates) {
        if (match.remaining > 0) continue;
        const earlier = match.payments.at(-1)?.payment;
        if (!earlier || earlier.date > payment.date ||
            (earlier.date === payment.date && earlier.row >= payment.row) ||
            days(earlier.date, payment.date) > 7 || earlier.gross !== payment.gross ||
            !sameName(earlier.payer, payment.payer)) continue;
        issues.set(payment, { payment, reason: 'duplicate',
          message: 'Duplicate of payment ' + earlier.id, candidates: [match.invoice.number] });
        resolved.add(payment);
        return true;
      }
      return false;
    };

    for (const payment of ordered) {
      const named = matches.map((match) => ({ match, index: referenceIndex(payment.reference, match.invoice.number) }))
        .filter(({ index }) => index >= 0).sort((a, b) => a.index - b.index).map(({ match }) => match);
      const available = named.filter(({ remaining }) => remaining > 0);
      if (!available.length && named.length) {
        if (duplicate(payment, named)) continue;
        available.push(named[0]);
      }
      let cash = payment.gross;
      for (const [index, match] of available.entries()) {
        if (cash <= 0) break;
        const applied = index === available.length - 1 ? cash : Math.min(cash, match.remaining);
        apply(match, payment, applied, 'REFERENCE', 'high');
        cash -= applied;
      }
    }

    const samePayer = (match, payment) => sameName(match.invoice.customer, payment.payer);
    for (const payment of ordered) {
      if (resolved.has(payment)) continue;
      const candidates = byDue.filter((match) => samePayer(match, payment));
      const exact = candidates.find(({ remaining }) => remaining > 0 && remaining === payment.gross);
      if (exact) apply(exact, payment, payment.gross, 'AMOUNT_PAYER', 'high');
      else duplicate(payment, candidates);
    }

    for (const payment of ordered) {
      if (resolved.has(payment)) continue;
      const open = byDue.filter(({ remaining }) => remaining > 0);
      if (open.some((match) => samePayer(match, payment))) continue;
      const exact = open.filter(({ remaining }) => remaining === payment.gross);
      if (exact.length === 1) apply(exact[0], payment, payment.gross, 'AMOUNT_ONLY', 'medium');
      else if (exact.length > 1) {
        const candidates = exact.map(({ invoice }) => invoice.number);
        issues.set(payment, { payment, reason: 'ambiguous',
          message: 'Equal balances on ' + candidates.join(', '), candidates });
        resolved.add(payment);
        review.add(payment);
      } else duplicate(payment, byDue.filter(({ invoice }) => invoice.amount === payment.gross));
    }

    for (const payment of ordered) {
      if (resolved.has(payment) || payment.gross <= 0) continue;
      const match = byDue.find((candidate) =>
        samePayer(candidate, payment) && candidate.remaining > payment.gross);
      if (match) apply(match, payment, payment.gross, 'PAYER_PARTIAL', 'medium');
    }

    for (const match of matches) {
      const { paid, remaining } = match;
      if (!paid && remaining !== 0) continue;
      if (remaining === 0) match.status = 'paid';
      else if (Math.abs(remaining) <= tolerance) {
        match.status = 'paid_within_tolerance';
        match.notes.push(remaining > 0
          ? 'short by ' + formatCents(remaining) + ', likely bank or card fee written off'
          : 'over by ' + formatCents(-remaining) + ', within tolerance');
      } else if (remaining > 0) match.status = 'short_paid';
      else {
        match.status = 'overpaid';
        match.notes.push('overpaid by ' + formatCents(-remaining));
      }
    }

    const openInvoices = matches.filter(({ status }) => status === 'open' || status === 'short_paid')
      .map((match) => ({ ...match, daysOverdue: Math.max(0, days(match.invoice.dueDate, asOf)) }))
      .sort((a, b) => b.daysOverdue - a.daysOverdue || a.invoice.row - b.invoice.row);
    const unmatchedPayments = ordered.filter((payment) => issues.has(payment) || !resolved.has(payment))
      .map((payment) => issues.get(payment) ?? {
        payment, reason: 'no_invoice', message: 'No matching invoice', candidates: []
      });
    const count = (status) => matches.filter((match) => match.status === status).length;
    const invoiced = sum(invoices, ({ amount }) => amount);
    const received = sum(payments, ({ gross }) => gross);
    const fees = sum(payments, ({ fee }) => fee);
    const openBalance = sum(openInvoices, ({ remaining }) => remaining);
    const unappliedCash = sum(unmatchedPayments, ({ payment }) => payment.gross) +
      sum(matches, ({ remaining }) => Math.max(0, -remaining));
    const writtenOff = sum(matches, ({ status, remaining }) =>
      status === 'paid_within_tolerance' ? Math.max(0, remaining) : 0);
    // Invoiced = received - unappliedCash + openBalance + writtenOff.
    const difference = invoiced - received + unappliedCash - openBalance - writtenOff;
    const summary = {
      invoices: invoices.length, payments: payments.length, matchedHigh: high.size, needsReview: review.size,
      paid: count('paid') + count('paid_within_tolerance'), shortPaid: count('short_paid'),
      overpaid: count('overpaid'), open: count('open'), unmatchedPayments: unmatchedPayments.length,
      duplicates: unmatchedPayments.filter(({ reason }) => reason === 'duplicate').length,
      invoiced, received, fees, netDeposited: received - fees, openBalance, unappliedCash, writtenOff, difference
    };
    return { matches, openInvoices, unmatchedPayments, summary };
  }

  function formatCents(value) {
    const digits = String(Math.abs(value)).padStart(3, '0');
    return (value < 0 ? '-' : '') +
      digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + digits.slice(-2);
  }

  function toReportCSV(result, decisions = {}) {
    const lines = ['type,id,party,amount,status,rule,note,decision'];
    const encode = (value) => {
      let cell = String(value);
      if (/^[=+\-@\t\r]/.test(cell)) cell = "'" + cell;
      return /[",\r\n]/.test(cell) ? '"' + cell.replace(/"/g, '""') + '"' : cell;
    };
    const add = (type, id, party, amount, status, rule, note) => {
      const decision = decisions[type + ':' + id];
      lines.push([type, id, party, formatCents(amount), status, rule,
        [note, decision?.note].filter(Boolean).join('; '), decision?.status ?? 'pending'].map(encode).join(','));
    };
    const listed = new Set();
    for (const { invoice, payments, status, notes } of [...result.matches, ...result.openInvoices]) {
      if (listed.has(invoice.number)) continue;
      listed.add(invoice.number);
      add('invoice', invoice.number, invoice.customer, invoice.amount, status,
        [...new Set(payments.map(({ rule }) => rule))].join('; '), notes.join('; '));
    }
    for (const { payment, reason, message } of result.unmatchedPayments) {
      add('payment', payment.id, payment.payer, payment.gross, reason, '', message);
    }
    return lines.join('\r\n');
  }

  // Fernhill Design Studio's November 2026 receivables and bank activity.
  const SAMPLE_AS_OF = '2026-11-30';
  const SAMPLE_INVOICES_CSV = `invoice_number,customer,issue_date,due_date,currency,amount
INV-1042,Alder & Finch,2026-11-01,2026-11-15,USD,500
INV-1043,Harbor Millworks,2026-11-01,2026-11-15,USD,650
INV-1044,Harbor Millworks,2026-11-02,2026-11-16,USD,750
INV-1045,Juniper Cartography,2026-11-03,2026-11-17,USD,300
INV-1046,Northwind Traders,2026-11-03,2026-11-17,USD,450
INV-1047,Wren Cycle Works,2026-11-04,2026-11-18,USD,525
INV-1048,Glade Printworks,2026-11-04,2026-11-18,USD,725
INV-1049,Canopy Textiles,2026-11-05,2026-11-19,USD,840
INV-1050,Brook Cabinetry,2026-11-06,2026-11-20,USD,410
INV-1051,Silver Reed Press,2026-11-07,2026-11-21,USD,900
INV-1052,Summit Kiln,2026-11-08,2026-11-22,USD,275
INV-1053,Stonecrop Florals,2026-11-08,2026-11-23,USD,275
INV-1054,Birch House Ceramics,2026-11-09,2026-11-23,USD,610
INV-1055,Elmlight Coffee,2026-11-10,2026-11-24,USD,370
INV-1056,Blue Meadow Goods,2026-11-11,2026-11-25,USD,560
INV-1057,Pine Loom Studio,2026-11-12,2026-11-26,USD,630
INV-1058,Marsh Letterpress,2026-11-31,2026-11-27,USD,315`;
  const SAMPLE_PAYMENTS_CSV = `payment_id,date,method,payer,reference,currency,gross,fee
P01,2026-11-15,ach,Alder & Finch,pymt inv1042 thx,USD,500,
P02,2026-11-16,wire,Harbor Millworks,INV-1043 INV-1044,USD,"1,400.00",5
P03,2026-11-17,check,Juniper Cartography,Payment for 1045,USD,300,
P04,2026-11-18,ach,Northwind Traders LLC,,USD,450,
P05,2026-11-18,ach,Wren Cycle Works,,USD,525,
P06,2026-11-19,ach,Glade AP Desk,,USD,725,
P07,2026-11-19,ach,Canopy Textiles,,USD,340,
P08,2026-11-20,stripe,Brook Cabinetry,INV-1050,USD,409.50,12.15
P09,2026-11-21,wire,Silver Reed Press,inv 1051,USD,925,8
P10,2026-11-21,ach,Alder & Finch,INV-1042,USD,500,
P11,2026-11-22,ach,Shared Services Desk,,USD,275,
P12,2026-11-22,check,Orchard Shipping,,USD,125,
P13,2026-11-23,ach,Birch House Ceramics,INV-1054,USD,310,
P14,2026-11-24,ach,Birch House Ceramics,INV-1054,USD,300,
P15,2026-11-24,check,Elmlight Coffee,,USD,370,
P16,2026-11-25,stripe,Blue Meadow Goods,INV-1056,USD,560,16.54
P17,2026-11-26,ach,Unknown Remitter,,USD,87,
P18,2026-11-27,cash,Pine Loom Studio,INV-1057,USD,630,`;

  const api = { parseInvoices, parsePayments, normalize, reconcile, formatCents, toReportCSV,
    SAMPLE_AS_OF, SAMPLE_INVOICES_CSV, SAMPLE_PAYMENTS_CSV };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.LooseEnds = api;
})();
