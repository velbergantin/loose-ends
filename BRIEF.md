# Back-end brief: month-end payment-to-invoice matching rules

Goal: a pure rules engine for a static, offline browser demo called **Loose Ends**. At month end it matches received payments (Stripe charges, bank transfers, checks) to open invoices, explains every match, and lists what is still unresolved: unpaid invoices, payments with no invoice, short pays, overpays, duplicates.

Write `rules.js` and `rules.test.js` in this folder. Nothing else (the UI is written separately). No dependencies, no build step, no network. Do not read `.env` or credential files. Do not read outside this folder. Do not commit.

`rules.js` must load as a classic `<script>` from file:// (sets `globalThis.LooseEnds`) and via `require` in Node (`module.exports`). Take the smallest code that is correct. Deterministic: no `Date.now()`. All money in integer cents; never compare floats. One currency (USD) per run; rows with another currency = row error.

## Inputs (two CSVs)
Shared CSV rules: header order- and case-insensitive; quoted fields (commas, doubled quotes, newlines), CRLF, BOM, blank lines. Wrong column count, invalid date (`YYYY-MM-DD`), invalid money or bad enum = row error, excluded, never guessed. Missing required header: one error with row 1, nothing parsed. `row` = 1-based CSV record number (header = 1). Money accepts `1,234.50` when quoted, max 2 decimals.

1. Invoices: `invoice_number,customer,issue_date,due_date,currency,amount`
2. Payments: `payment_id,date,method,payer,reference,currency,gross,fee`
   - `method`: `stripe, ach, wire, check` (case-insensitive). `fee` may be empty (= 0). `gross` is what the customer paid; `net = gross - fee` is what hit the bank.

## API
- `parseInvoices(text)` -> `{ invoices, errors }`: `{ row, number, customer, issueDate, dueDate, currency, amount }`. Duplicate invoice number (normalized) = row error on the later row.
- `parsePayments(text)` -> `{ payments, errors }`: `{ row, id, date, method, payer, reference, currency, gross, fee, net }`.
- `normalize(s)`: lower-case, drop punctuation and spaces, and drop common company suffixes (`inc, llc, ltd, co, corp, company`) as whole words before squashing.
- `reconcile(invoices, payments, { asOf, tolerance = 100 })` -> `{ matches, openInvoices, unmatchedPayments, summary }`. `asOf` is `YYYY-MM-DD` (month-end). `tolerance` is cents.
  - Matching passes in order; each payment is used at most once; an invoice can take several payments:
    1. `REFERENCE` (confidence high): the payment `reference` contains an invoice number (normalized substring, e.g. `INV-1042`, `inv 1042`, `Payment for 1042` matches invoice `INV-1042` when the digits and prefix-insensitive match; take the smallest code that handles: exact normalized number, or the numeric part with 3+ digits as a whole token). If the reference names several invoices (e.g. `INV-1042 INV-1043`), allocate gross to them in listed order (full amount of each until gross runs out).
    2. `AMOUNT_PAYER` (high): same normalized payer/customer and gross equals an open invoice remaining balance (exact). Oldest due date first.
    3. `AMOUNT_ONLY` (medium, needs review): no payer match, gross equals exactly one open invoice's remaining balance. If two or more invoices share that balance, do not match; leave unmatched with message naming the candidates.
    4. `PAYER_PARTIAL` (medium, needs review): same payer, gross below one open invoice's remaining balance → partial allocation to the oldest due open invoice of that payer.
  - Each match: `{ invoice, payments: [{ payment, applied (cents), rule, confidence }], paid (cents), remaining (cents), status, notes }`.
  - Invoice `status` after matching: `paid` (remaining 0), `paid_within_tolerance` (0 < |remaining| <= tolerance; note "short by X, likely bank or card fee written off"), `short_paid` (remaining > tolerance and some paid), `overpaid` (paid > amount + tolerance; overpay = paid - amount), `open` (nothing paid).
  - `DUPLICATE_PAYMENT`: a payment that would match an invoice already fully paid by an earlier payment with the same gross and payer within 7 days → do not apply; put it in `unmatchedPayments` with reason `duplicate` and the related payment id.
  - `openInvoices`: invoices with status `open` or `short_paid`, each with `daysOverdue` = days from `dueDate` to `asOf` (0 if not yet due), sorted by days overdue desc.
  - `unmatchedPayments`: `{ payment, reason: 'no_invoice'|'ambiguous'|'duplicate', message, candidates: [invoice numbers] }`.
  - Stripe fees: matching always uses `gross`. Also report total fees.
  - `summary`: `{ invoices, payments, matchedHigh (count of payments matched with high confidence), needsReview (payments matched medium + ambiguous), paid, shortPaid, overpaid, open, unmatchedPayments, duplicates, invoiced, received (gross), fees, netDeposited, openBalance (sum of remaining on open + short_paid), unappliedCash (sum of gross on unmatched payments + overpay amounts), difference }` where `difference = invoiced - received + unappliedCash - openBalance` written so that it is 0 when everything is explained; include a test that proves it is 0 for the sample (adjust the formula until it is a true identity and document it in a comment). All money in cents.
- `formatCents(cents)` -> `"1,234.50"` (negative with `-`).
- `toReportCSV(result, decisions)` -> one CSV: `type,id,party,amount,status,rule,note,decision`. Rows: each match (type `invoice`), each open invoice not already listed, each unmatched payment (type `payment`). `decisions` keyed by `invoice:<number>` or `payment:<id>`: `{ status: 'approved'|'flagged'|'written_off', note }`, default `pending`. Escape correctly and neutralise spreadsheet formula injection (cells starting with = + - @ tab or CR get a leading `'`).
- `SAMPLE_AS_OF` = `2026-11-30`.
- `SAMPLE_INVOICES_CSV` and `SAMPLE_PAYMENTS_CSV`: a fictional bookkeeping client "Fernhill Design Studio" billing fictional clients (realistic company names, USD, Nov 2026). About 16 invoices and 18 payments. Must produce at least: 4 REFERENCE matches (one with messy reference like `pymt inv1042 thx`, one paying two invoices at once), 2 AMOUNT_PAYER matches (one where payer is `Northwind Traders LLC` and customer is `Northwind Traders`), 1 AMOUNT_ONLY, 1 PAYER_PARTIAL (short_paid), 1 paid_within_tolerance via Stripe, 1 overpaid, 1 duplicate payment, 1 ambiguous payment, 1 no_invoice payment, 2 open overdue invoices, and 1 bad row in each file.

## Verify
`node --test` passes. Cover: every rule and status, tolerance edges, multi-invoice reference, payer suffix normalization, ambiguity, duplicate detection window, fees, the summary identity, CSV edge cases, injection escaping, deterministic order, and the exact `summary` for the samples with `SAMPLE_AS_OF`.
