# Loose Ends

**Every payment tied to an invoice. Every loose end on one page.**

Loose Ends is a portfolio demo for bookkeepers and small-business owners. At month end it matches payments (Stripe, ACH, wire, check) to invoices and explains every match. Then it lists what is still unresolved: open invoices, short pays, overpays, duplicates, and payments with no invoice.

**Live demo:** https://velbergantin.github.io/loose-ends/ · The studio, clients, invoices and payments are all fictional.

![Loose Ends demo](portfolio/02_demo_desktop.png)

## Matching, in four passes
1. **Reference** (high confidence): the memo names the invoice, even messy ones like `pymt inv1042 thx`. One payment can cover several invoices.
2. **Payer + amount** (high): the same client and the exact open balance. Legal suffixes such as LLC and Inc are ignored.
3. **Amount only** (needs review): exactly one open invoice has that balance. If two invoices have it, the payment is left for a person to match.
4. **Partial** (needs review): the client paid less than the balance. The payment goes to that client's oldest invoice.

Differences up to $1.00 count as a fee that was written off. A second identical payment within 7 days is held back as a likely duplicate. Matching always uses the gross amount, and Stripe fees are reported separately. The summary checks that the numbers add up exactly: invoiced − received + unapplied cash − open balance − written off = 0.

## How it runs in production
[`n8n/loose-ends-workflow.json`](n8n/loose-ends-workflow.json) has 7 nodes and passes n8n-mcp validation:
- An n8n Form takes two CSV uploads and the month-end date.
- Extract from File reads each upload, and Merge joins them.
- A Code node runs this repo's `rules.js`, copied in without changes.
- The results go to a Google Sheets close report, and Gmail sends a summary of the loose ends.

Before you import it, replace every `REPLACE_ME` credential, `REPLACE_WITH_SHEET_ID` and the recipient email. The workflow never posts anything to QuickBooks or Xero. It never writes to the decision column either, so that column stays yours.

## Files
- `index.html`: the page and the demo. There is no build step.
- `rules.js`: parses the CSVs, matches payments to invoices, explains each match and exports the report. It works in the browser and in Node.
- `rules.test.js`: run it with `node --test`.
- `n8n/loose-ends-workflow.json`: the workflow, ready to import.

## Sources
- [Webgility: Stripe reconciliation (vendor guide)](https://www.webgility.com/blog/stripe-reconciliation)
