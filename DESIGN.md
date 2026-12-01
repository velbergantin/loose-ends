# Design: bank statement with red thread

A calm, trustworthy statement page where red thread ties each payment to an invoice.

- **Ground:** off-white paper (`#f7f8f3`) with white sheets, 1px hairline rules (`#d7e0da`) and 4px radii.
- **Security band:** a guilloche wave pattern in pale green (an inline SVG data URI), used on the statement header and the pilot panel only.
- **Type:** Palatino-family serif for headlines (calm, ledger-like), monospace with tabular figures for every amount and ID, and system sans for body text.
- **Accent:** thread red (`#c3242d`) for matches and loose ends. Amber dashed lines mean a match needs review. Green left borders mark clean matches.
- **Signature elements:** the hero mini-ledger with threads that draw in; the demo board with live SVG threads between payment and invoice rows; and the balance line "Invoiced − received + unapplied − open = 0.00".
- **Mobile:** the threads hide, and each row shows its link as text (`→ INV-1042`).
- **Motion:** only the thread drawing animates, and it is off when the user prefers reduced motion.
