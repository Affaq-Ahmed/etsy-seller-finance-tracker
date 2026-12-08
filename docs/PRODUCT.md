# Product

**Last updated:** 2026-11-29
**Product:** Etsy Seller Finance Tracker (PRD title: "Etsy Payment Tracker SaaS"), a multi-tenant SaaS
**Currencies:** USD (primary), PKR (secondary)

This is the baseline product document: scope, user journeys, business and financial rules, acceptance criteria and product decisions. Architecture lives in [ARCHITECTURE.md](ARCHITECTURE.md), setup and workflow in [DEVELOPMENT.md](DEVELOPMENT.md), and progress in [STATUS.md](STATUS.md).

## Source-of-truth hierarchy

1. **Implemented database constraints:** `src/db/schema.ts`, migrations `drizzle/0000–0009` and their tests are authoritative for what the database enforces.
2. **Baseline documents:** `PRODUCT.md`, `ARCHITECTURE.md`, `DEVELOPMENT.md`, `STATUS.md`.
3. **Owner reference specifications**, kept unchanged as originally provided:
   - [PRD v1.2](PRD.md) (2026-11-23): the complete V1 requirements.
   - [System Architecture v1.1](System_Architecture.md) (2026-11-23).
   - [Database ERD v1.2](Database_ERD.md) (2026-11-24).

This document consolidates PRD v1.2 and records clarifications and decisions made since. For any detail it does not restate, PRD v1.2 applies. If this document, the PRD and the implementation disagree, **stop and ask the owner**. Do not pick an interpretation.

---

## 1. Product summary (PRD §1)

The product helps Etsy sellers manually manage the full financial lifecycle of an order: Etsy order → supplier purchase → delivery → Etsy payout → Payoneer receipt → Pakistani bank withdrawal → profitability reporting. V1 relies on manual entry. Payoneer imports are CSV only (D27); Excel import is deferred. The import format for products and orders is pending Q7g and is unchanged until that question is answered. There are no Etsy or Payoneer APIs.

The core questions it answers:
- How much the seller expects to receive, and how much they have actually received.
- How much they have spent, and how much profit they have made.
- How much money is held in Etsy, Payoneer and the bank.

## 2. Users and tenancy (PRD §2)

- Sellers self-register. **One user owns exactly one business (tenant), and each business represents one Etsy shop.** There are no team members and no roles in V1.
- Every business record belongs to its owner's tenant. Only the owner can access it.
- **No customer (buyer) personal data** is collected or stored: no names, addresses, emails or phone numbers. The Etsy Order ID is the only external order reference.

## 3. V1 scope

V1 is the complete PRD v1.2 scope, delivered in phases (PRD §10). The summary below shows where each area is specified.

| Area | PRD | Key requirements |
| --- | --- | --- |
| Authentication | §3.1 | Email and password registration, login, logout; password reset (subject to free email); secure hashing; sessions; no paid auth provider |
| Orders | §3.2 | Quick and detailed entry; Etsy Order ID, order date, **Etsy net payable**, currency, delivery date, status, notes; multiple items and quantities; direct costs; order-level expenses; full and partial refunds |
| Suppliers | §3.3 | eBay, Amazon, AliExpress, custom. Supplier order reference, URL, date, amount, currency, notes. Many purchases per order |
| Etsy payouts | §3.4 | Expected payouts kept separate from actual payouts; eligibility evaluated on demand (D21); payout statuses derived (D17); the delay and weekday are configurable (D20); partial, adjusted, missing and corrected payouts |
| Payoneer | §3.5 | Manual USD entry and CSV import (D27). Excel import is deferred. Duplicate detection, deposits, withdrawals, fees and manual reconciliation. A deposit may aggregate several payouts. Payoneer is USD-only in V1 |
| Bank withdrawals | §3.6 | Date, USD amount, actual PKR received, principal and effective rates (D4); the rate is entered from the statement (D29); Payoneer fee, bank reference, notes |
| Expenses | §3.7 | Ads, subscriptions, shipping, refund-related, Payoneer fees, miscellaneous, custom categories; DIRECT or SHARED |
| Refunds | §3.8 | Full, partial, supplier refunds, non-refundable fees, manual refunds; adjust calculations through adjustment entries |
| Products | §3.9 | Manual and bulk import, name, SKU, image URL, supplier, cost, order association; no inventory |
| Shipment tracking | §3.10 | Manual carrier, tracking number, ship and delivery dates, status, notes; no paid tracking API |
| Dashboard | §3.11 | Phase 3 provides an overview only. The full metric list in PRD §3.11, including profit definitions, is Phase 5 (D30) |
| Reporting | §3.12 | Phase 3 provides an overview only. Profit definitions, reports and exports are Phase 5 (D30). The PRD still specifies date presets, a custom range, order-date and cash-date perspectives, and CSV and Excel export (PDF deferred) |
| Notifications | §5 | In-app alerts (overdue unshipped, delayed delivery, refunds, negative profit, missing payouts, unmatched Payoneer, renewals); email optional |
| Non-functional | §8 | Tenant isolation, responsive PWA, light and dark themes, validation, import duplicate detection, audit logs, idempotent jobs, graceful provider limits, data export, manual backup and restore |

**Out of scope for V1 (PRD §9):** Etsy, Payoneer and supplier APIs; automated supplier ordering; automated tracking APIs; inventory; team accounts; paid subscriptions or billing; AI analytics; native mobile apps.

## 4. User journeys

These are derived from PRD v1.2 (the §10 success criterion and §3). The screens and flows themselves are not yet designed.

1. **Register and onboard.** Sign up with email and password, sign in, then create the single business (shop) and get a working set of financial accounts. *Implemented 2026-11-25 (ARCHITECTURE.md §7.2).* Sign-up never signs the user in, so a duplicate registration reveals nothing.
2. **Record an order.** Enter the Etsy Order ID, net payable amount, currency, items and quantities, and optionally link products. *Implemented in Phase 2a (2026-11-26).*
3. **Buy from a supplier.** Record a supplier purchase against the order's items, then **confirm** it. Costs count toward profit only after confirmation. *Implemented in Phase 2a; a confirmed purchase is corrected by reversing it and recording a new one, only while it has no unreversed supplier refunds.*
4. **Ship and deliver.** Add one or more manual shipments and append status events. Separately, confirm order-level delivery.
5. **Expect a payout.** The order becomes eligible after the configured delay and is grouped into the expected payout batch.
6. **Receive the Etsy payout.** Record the actual payout and allocate it to expected batch items, including partial amounts, adjustments and missing payouts.
7. **Receive in Payoneer.** Record or import the deposit, then reconcile it against one or more Etsy payouts. Partial and unmatched balances are allowed.
8. **Withdraw to the bank.** Record the USD withdrawal and the actual PKR received, with fees kept separate.
9. **Handle exceptions.** Expenses, customer refunds (full or partial), supplier refunds and explicit corrections or reversals. *Expenses (draft, confirm, void, reverse; order-level and shared) are implemented in Phase 2b, Slice 1 (2026-11-26). Customer refunds (record, reverse) are implemented in Phase 2b, Slice 2 (2026-11-28). Supplier refunds (record, reverse) are implemented in Phase 2b, Slice 3 (2026-11-29). Refund adjustments and non-refundable fees are not.*
10. **Review results.** Dashboard and reports in both order-date and cash-date perspectives; export to CSV or Excel.

## 5. Business rules

Changing any of these needs owner approval and an update to this document and/or ARCHITECTURE.md.

1. V1 uses **manual** Etsy data entry. No Etsy API without explicit approval.
2. Store the Etsy Order ID only, never buyer or customer PII. Free-text fields (notes, import rows, URLs, audit payloads) must be filtered for PII **before** storage, because the database cannot enforce this.
3. One user owns one business in V1.
4. Suppliers are eBay, Amazon, AliExpress and custom.
5. **Product default costs are informational** and never affect actual profit or the ledger.
6. **Supplier costs affect actual profit only after the supplier purchase is confirmed.** Confirmation freezes the purchase's costs and items.
7. **The Etsy order amount is the Etsy net payable.** Never deduct Etsy fees again if that amount already reflects them. Gross customer value and individual Etsy fees are not required.
8. **Etsy payouts, Payoneer deposits and bank withdrawals are distinct financial events**, with Payoneer withdrawal and PKR bank receipt also kept distinct (System Architecture §6.2).
9. A Payoneer deposit may aggregate several Etsy payouts. **Partial and unmatched reconciliation must be supported.** Only deposits can be reconciled to payouts.
10. A Payoneer withdrawal can be any amount and does not need to map to orders.
11. **Estimated FX and actual realized USD/PKR conversion stay distinct.** Actual PKR received is authoritative for realized reporting.
12. Shipment tracking is manual in V1. An order can have several shipments. **Shipment delivery does not automatically make an order delivered or payout-eligible.** Order-level delivery confirmation is a separate action.
13. **Shared expense allocation is analytical only.** It never creates a second expense, and a shared expense is deducted exactly once at business level.
14. Refunds, supplier refunds, fees, corrections and reversals are represented explicitly (ARCHITECTURE.md §4).
15. Payout eligibility delay (default 14 days) and payout weekday (default Monday) are **configurable per business** and must not be hard-coded.
16. Payoneer fees are shared business expenses by default (PRD §3.5). A bank withdrawal is a transfer, not an expense; only its fee is.
17. Payoneer is USD-only in V1.
18. A DELIVERED order cannot have its Etsy Order ID, order date or net payable edited (D8). The correction path for those three facts is not decided (Q3, or a deferral under Q11).
19. Payout and order payout statuses are derived. A payout batch stores only EXPECTED or CANCELLED (D17).
20. Payoneer imports are CSV only (D27). Excel is deferred. Whether D27 also covers product and order imports is Q7g, which is not decided.

## 6. Financial rules

### 6.1 Profit definitions (PRD §4, ERD §15)

| Measure | Definition |
| --- | --- |
| Direct (actual) order profit | Etsy net payable (zero if the order is cancelled) − unreversed customer refunds (contra-revenue, D5 = A) − (confirmed supplier purchase costs − unreversed supplier refunds) − confirmed direct order expenses − refund adjustments (D12, **not yet implemented**) |
| Business profit | Total direct order profit − shared business expenses |
| Business-adjusted order profit | Direct order profit − the order's analytical allocation of shared expenses |

- **Customer refunds are subtracted once, as contra-revenue (D5 = A).** "Refund adjustments" in the formula (PRD §3.8, ERD §15) means only the separate `refund_adjustments` rows of D12, which are not implemented; it does not mean the refund amounts themselves, which the formula already subtracts. Because a refund amount is the seller-side deduction after any fee credit (§6.3), any fee that Etsy keeps is already reflected in (net payable − refund). D12 must not subtract either again unless Etsy charges it as a separate deduction.
- The default allocation is **proportional** to each order's Etsy net payable in the reporting period. Equal, manual and custom methods are also supported.
- Each method and period combination is an **alternative scenario**. Reports select one scenario and never sum alternatives.
- Reports distinguish expected, realized and cash profit, as well as direct and business-adjusted profit. Those profit definitions are Phase 5 (D30). Phase 3 does not define them and does not post an FX gain or loss.
- **Order-date perspective:** revenue and relevant costs are dated to the order date. **Cash-date perspective:** actual receipts and payments are dated to when they occurred.

### 6.2 Financial integrity (PRD §4)

- Finalized financial transactions are immutable. Corrections use adjustment entries or exact reversals.
- Every financial record has an audit trail.
- All amounts use exact decimals, and every amount has an explicit currency.
- **USD and PKR are never added together without an explicit conversion.**
- Each real-world financial event is posted exactly once. Duplicate manual entry of the same fee or purchase must be prevented by provenance and duplicate review, because the ledger cannot detect it.

### 6.3 Clarified financial semantics (recorded 2026-11-24)

- **Refunds** post their recorded amount, never the original order or purchase total. A refund may be represented as contra-revenue or as an expense, and reports must count it **once** in either form.
- **No cumulative refund cap against Etsy net payable is enforced**, because net payable does not establish gross refund or fee-compensation limits. **D6 = D (resolved 2026-11-28):** instead of a cap, an acknowledgement is required when the unreversed refunds plus the new one would exceed the order's net payable, and it is recorded in the audit entry (see "Customer refunds" below).
- **Fees stay separate from principal.** An embedded Payoneer fee and a standalone fee transaction are different events, and one fee is never posted twice or re-entered as a manual expense. When a statement reports net amounts, the import must declare that convention instead of subtracting the fee again. The approved deposit reading (D25) is that a net credit is principal minus fee, so a net file is normalized by adding the fee back. The withdrawal reading, that a total debit is principal plus fee, is **pending Q7h** and is not an approved reinterpretation of D25. The persisted job convention and the fixed import profile are **Proposed (Phase 3 P8), not approved.**
- **Withdrawal:** the USD principal belongs to the Payoneer withdrawal and the PKR receipt to the bank withdrawal. **No `usd × rate = pkr` equality is imposed.** The approved rates (D4) are the principal rate (PKR / USD principal) and the effective rate (PKR / (USD principal + fee)). The rate is entered from the statement (D29); an implied rate stays separate. FX gains or losses are not posted in Phase 3 (D30). How the withdrawal fee is stored is **Proposed (Phase 3 P9), pending Q7d.**
- **Supplier purchase confirmation (Phase 2a).** Confirming debits `SUPPLIER_COST` and credits **Supplier Payable**, a liability account, for the exact purchase total, dated at the purchase date. The cost is recognized once and the obligation to pay stays open. Paying the supplier is a separate event (Phase 3, D7) and must never post the cost again. `PAYONEER` is deliberately **not** credited at confirmation, so a later Payoneer statement import cannot double-count the payment.
- **Actual order profit shown in Phase 2a (superseded by Phase 2b Slice 1 below, and then by Slice 2; kept for the record)** was "direct profit before expenses and refunds": Etsy net payable minus confirmed, unreversed supplier costs on the order's items. Draft, cancelled and reversed purchases never count. The label and response flags state that order expenses and refunds are not included yet (Phase 2b).
- **Cancelled orders (D9, resolved).** A CANCELLED order contributes **zero** Etsy revenue to profit, because Etsy will not pay for it; the recorded net payable is still shown, marked "not counted". Supplier costs already **confirmed** stay recorded and keep counting, so a cancelled order with confirmed costs shows a loss. **Nothing is reversed automatically.** A recovered supplier cost may be recorded as a supplier refund (Slice 3; debit Supplier Refunds Receivable, credit Supplier Costs). A purchase can still be reversed, but only when it has no unreversed supplier refunds. New supplier purchases cannot be created for, or edited to include, a cancelled order's items. A draft purchase that already covers a cancelled order cannot be confirmed (the owner removes those lines or cancels the draft). Confirming such a draft again after it was confirmed earlier stays a harmless no-op.
- **Corrections to a confirmed purchase** use the existing exact, idempotent journal reversal with a required reason. A reversed purchase keeps its stored status (confirmed rows are immutable) and is shown as REVERSED, derived from the ledger. A corrected purchase is entered as a new one with a blank or different supplier reference and notes which purchase it replaces. Supplier-reference uniqueness is not relaxed.
- **Expenses (Phase 2b, Slice 1, 2026-11-26).**
  - **States.** An expense is a DRAFT (counts nowhere, posts nothing), then CONFIRMED (posts once) or VOIDED (a draft discarded, posts nothing). A DIRECT expense belongs to one order; a SHARED expense belongs to the business and has no order. There is no draft editing: a wrong draft is voided and entered again.
  - **Posting.** Confirming debits the `DIRECT_EXPENSE` or `SHARED_EXPENSE` account and credits **Expenses Payable**, a liability account (existing `UNCLASSIFIED` role, found by exact name, type and currency, created once and audited inside the first confirmation), for the exact amount, dated at the expense date. The expense is recognized once and the obligation to pay stays open. Paying it is a separate Phase 3 event (D14) and must never post the expense again. `PAYONEER`, Supplier Payable and any other asset are never credited, so a later Payoneer import cannot double-count it.
  - **Corrections.** A confirmed expense is immutable. It is corrected by an exact reversal with a required reason (shown as REVERSED, derived from the ledger), followed by a new expense if needed.
  - **Categories.** Only the six fixed types of PRD §3.7 exist (advertising, marketplace subscription, software subscription, shipping, refund-related, miscellaneous). **Payoneer fees are not a manual expense category**: they arrive from Payoneer transactions (Phase 3) and are never entered by hand, so a manual entry cannot double-count them. Custom categories are deferred.
  - **Profit (superseded by Slice 2 for the refund part).** Order profit became **direct profit before refunds** = Etsy net payable (zero for a cancelled order) − confirmed, unreversed supplier costs − confirmed, unreversed DIRECT expenses. Draft expenses are shown separately and never counted. **SHARED expenses are never included in order profit** (business profit and allocation are a later slice; allocation stays analytical, never a second expense). Slice 2 now also subtracts customer refunds (below).
  - **Cancelled orders.** Unlike supplier purchases (D9), DIRECT expenses on a cancelled order stay valid: they can be recorded or confirmed after the cancellation (for example return postage caused by the cancellation) and they count toward profit. Nothing is reversed automatically.
  - **Not duplicated elsewhere.** Etsy fees are already in net payable (§5 rule 7), supplier costs belong in supplier purchases, and a customer refund is a refund, not a "refund-related" expense (that category means costs caused by a refund).
- **Customer refunds (Phase 2b, Slice 2, 2026-11-28; D5 = A, D6 = D, D11 resolved).**
  - **What the amount means (the owner's definition).** The refund amount is **the actual seller-side Etsy deduction after any fee credit**. It is not the buyer's payment, and the order's Etsy net payable is not the gross order value and is **never a gross cap**: it only decides whether an acknowledgement is needed. An Etsy fee credit is already reflected in the amount, so it is never deducted again.
  - **Recording.** A refund is recorded against one order and **posts immediately in one transaction: there is no draft.** It debits **Etsy Refunds** (an INCOME contra-revenue account with the `REFUND` role, in the business currency; D5 = A) and credits **Etsy Refunds Payable** (a LIABILITY with the existing `UNCLASSIFIED` role, found by exact name, type and currency), for the exact amount, dated at the refund date. The obligation to Etsy stays open; a later phase settles it (D15) and must never post the refund again. `PAYONEER`, Etsy Receivable, Supplier Payable and Expenses Payable are never credited. New businesses get Etsy Refunds in their starter chart; an earlier business gets it, and Etsy Refunds Payable, created once and audited inside its first refund's transaction.
  - **Labels (D11).** FULL, PARTIAL and OTHER are **descriptive labels only**. They never change an amount, a status or the ledger and are never compared with the net payable.
  - **State is derived (D11).** A refund has no stored status. It is RECORDED while its posting stands and REVERSED once the posting is reversed (NOT_POSTED for a row without a posting, which can exist only outside the application, is never counted and cannot be reversed). **The order statuses REFUNDED and PARTIALLY_REFUNDED are never written**; an order shows its refunds, their total and a notice when the total is above its net payable.
  - **Acknowledgement above the net payable (D6 = D).** When the unreversed refunds of the order **plus the new refund** are strictly above the order's net payable, the request needs an explicit acknowledgement (409 `REFUND_EXCEEDS_NET_PAYABLE` otherwise). An equal total needs none. There is no hard cap, so a refund larger than the whole order is allowed once acknowledged. The audit entry records the figures the server computed and the acknowledgement given.
  - **Duplicate review (default pending owner objection, cited to §6.2).** Because a refund has no draft step, a double click or a retried request would post twice. A posted, unreversed refund on the same order with the **same amount and the same refund date** is therefore treated as a possible duplicate (409 `POSSIBLE_DUPLICATE_REFUND`) unless the request acknowledges it; the acknowledgement and the original refund are recorded in the audit entry. Reversed refunds never match.
  - **Dates.** The refund date is a calendar date in the business timezone. It must not be before the order's date (422 `REFUND_BEFORE_ORDER`); a future date is allowed. An order's date cannot be edited to a day after the date of its earliest unreversed refund (422 `ORDER_DATE_AFTER_REFUND`).
  - **Profit.** Unreversed customer refunds are subtracted once from the order's profit, which is shown as **direct profit so far**. Supplier refunds are included (Slice 3). Refund adjustments and non-refundable fees are not included yet; the response flags say so. Reversed and unposted refunds never count.
  - **Mutual exclusion with cancellation.** A refund on a CANCELLED order is refused (422 `ORDER_CANCELLED`): Etsy will not pay for it, so there is nothing to refund. An order with unreversed refunds cannot be cancelled (409 `ORDER_HAS_REFUNDS`); the owner reverses the refunds first. This narrows the status rule of A26 and keeps one real-world event from being counted twice (zero revenue and a refund).
  - **Corrections.** A recorded refund is immutable. It is corrected by an exact reversal with a required, PII-screened reason (1-500 characters), followed by a new refund if needed. A reversal is allowed whatever the order's status is.
  - **Not the same as an expense.** Return postage and other costs caused by a refund are order expenses (category *Refund-related*), never part of the refund amount. Entering both for the same cost double counts it.
  - **Out of scope here:** refund adjustments and non-refundable fees (D12), supplier refunds (D13, implemented in Slice 3 below), shared expense allocation, payout statuses and how a payout or Etsy balance deduction settles Etsy Refunds Payable (D15).
- **Supplier refunds (Phase 2b, Slice 3, 2026-11-29; D13 resolved).**
  - **Posting.** A supplier refund is recorded against one confirmed purchase and **posts immediately in one transaction: there is no draft.** It debits **Supplier Refunds Receivable** (an ASSET with the existing `UNCLASSIFIED` role, in the purchase currency, found by exact name, type and currency) and credits **Supplier Costs**, for the exact amount, dated at the refund date. The amount the supplier owes stays open. The approved settlement (D16, A47) is an OTHER Payoneer transaction that debits Payoneer and credits Supplier Refunds Receivable, and is never a DEPOSIT and never credits Supplier Costs again. That posting is not implemented. Caps and links for the receipt are **Proposed (Phase 3 P3, P4), pending Q8 and Q10.** `PAYONEER`, the bank, Etsy Receivable and clearing accounts are never debited. The receivable is not in the starter chart: every business gets it created once and audited inside its first supplier refund.
  - **Single order.** A supplier refund is allowed only when the purchase covers exactly one order (422 `PURCHASE_COVERS_SEVERAL_ORDERS` otherwise, including a purchase with no order). There is no per-line allocation and no migration.
  - **Cap.** The unreversed supplier refunds of a purchase, plus the new refund, may not exceed the confirmed purchase total (422 `SUPPLIER_REFUNDS_EXCEED_PURCHASE`). An equal total is allowed. A reversed refund frees capacity. The comparison is exact (scale-4 integers).
  - **State is derived.** The purchase statuses PARTIALLY_REFUNDED and REFUNDED are **never written**. A confirmed purchase shows CONFIRMED, PARTIALLY_REFUNDED or REFUNDED from its unreversed refunds. A stored refunded status with no refunds still shows CONFIRMED. A supplier refund itself is RECORDED, REVERSED or (raw SQL only) NOT_POSTED.
  - **Exclusion with purchase reversal.** A purchase cannot be reversed while it has unreversed supplier refunds (409 `PURCHASE_HAS_SUPPLIER_REFUNDS`). Once those refunds are reversed, the purchase can be reversed. A repeat on an already reversed purchase stays a no-op. Reversal of a purchase remains legitimate, including a supplier cancellation before payment: Supplier Payable is still open (D7), and a reversal removes the cost and the payable together.
  - **Cancelled orders.** A supplier refund on a cancelled order is valid. The confirmed cost stays and the refund reduces the loss. Supplier refunds and customer refunds are never netted.
  - **Reference and duplicates (defaults pending owner objection).** An optional supplier reference is an exact duplicate key on the purchase (409 `DUPLICATE_SUPPLIER_REFUND_REFERENCE`), including after the refund that used it is reversed. A blank reference never collides. A posted, unreversed refund on the same purchase with the same amount and refund date needs an audited acknowledgement (409 `POSSIBLE_DUPLICATE_SUPPLIER_REFUND`). Reversed and unposted rows never match.
  - **Dates.** The refund date is a calendar date in the business timezone. It must not be before the purchase date (422 `SUPPLIER_REFUND_BEFORE_PURCHASE`); the same day is allowed, and a future date is allowed. There is no order-date rule. `PURCHASE_NOT_CONFIRMED` is 422 when recording a refund and 409 when reversing a purchase.
  - **Corrections.** A recorded supplier refund is immutable. It is corrected only by an exact reversal with a required, PII-screened reason (1-500 characters), followed by a new refund if needed. A reversal is allowed whatever the order or purchase state is.
  - **Profit.** Confirmed supplier costs stay gross. Unreversed supplier refunds are added once, from their own query, so `direct profit so far` = revenue − customer refunds − confirmed supplier costs + supplier refunds − confirmed direct expenses. `includesSupplierRefunds` is true. A refund on a purchase that covers several orders (raw SQL only) is attributed to no order.
- **Phase 3 payout rules (approved 2026-11-29; not implemented).** Each item below states the approved rule and, where a design is still only proposed, says so.
  - **D8, revenue at delivery.** The order's INITIAL journal (debit Etsy Receivable, credit Revenue) posts in the same transaction as delivery confirmation, dated at the order date. A delivered order cannot have its Etsy Order ID, order date or net payable edited (rule 18). Historical orders must be posted idempotently when this is built. The correction path for those three facts is **open (Q3)**. Whether delivery posting may proceed while that path is deferred is **open (Q11)**. What a zero-net delivered order posts is **open (Q4a)**. Which fields besides the three facts stay editable is **open (Q7e)**.
  - **D7, D14, D15 and D16 legs (approved).** A supplier payment debits Supplier Payable and credits Payoneer (D7) and never posts supplier cost again. An Etsy Ads deduction debits Expenses Payable and credits Etsy Receivable (D14) and never posts the expense again. A refund settlement debits Etsy Refunds Payable and credits Etsy Receivable (D15), and a settled refund cannot be directly reversed. A supplier-refund receipt is an OTHER Payoneer transaction that debits Payoneer and credits Supplier Refunds Receivable (D16), never a DEPOSIT and never a credit to Supplier Costs. Caps, same-order links and link storage are **Proposed (Phase 3 P3, P4 and P10), pending Q8 and Q10**, and are not part of the approved legs.
  - **D19, expected amount (approved).** Expected amount is max(0, net payable minus unreversed customer refunds). It is recomputed until the first allocation, then frozen; a later refund is settled under D15. The freeze marker, the persisted refund basis, refresh-before-freeze and whether a deduction may freeze an item before its first allocation are **Proposed (Phase 3 P1 and P2), pending Q9**.
  - **D24 (approved).** A payout shortfall or overpayment is not posted automatically.
  - **D25 (approved), with proposed import machinery.** Principal is recorded before fees, and fees are separate events. An import declares whether the file is net or gross. A standalone FEE row stays standalone. The persisted job convention, fixed profile, double-fee detection and storage allowlist are **Proposed (Phase 3 P8)**. The withdrawal total-debit reading is **pending Q7h**. Q7g does not govern this Payoneer import; it only asks whether D27 also covers product and order imports.
  - **FX (D3, D4, D29, approved).** Phase 3 FX and reporting round half-even: 2 decimals for display and PKR, 8 for rates, using scale-integer arithmetic and never floating point (D3). Purchase and order arithmetic keeps the no-rounding interim (A30) until **Q7c**. The rate is entered from the statement; the implied rate is separate; transfer clearing stays open; there is no FX API and no FX gain or loss journal (D29, D30). How a withdrawal fee is copied onto the bank receipt is **Proposed (Phase 3 P9), pending Q7d**.
  - **Import storage allowlist.** **Proposed (Phase 3 P8), not approved.** It is not an approved privacy rule until S8 is separately approved.
  - **S2, eligibility and expected batches (implemented 2026-12-07, owner decisions Q4a, Q4b, Q7b, Q7f, Q9).** On-demand evaluation (`POST /api/v1/payouts/evaluate`) writes eligibility rows and groups eligible, delivered, positive-net orders into one EXPECTED batch per (payout date, currency). Expected amount = max(0, net payable − unreversed customer refunds), recomputed until the item shows freeze evidence (a FREEZE audit marker, an allocation or an item-linked settlement journal) and never changed afterwards. A frozen item keeps its ID, is never moved or deleted, its batch is never cancelled, and a hold on it answers 409. Hold and release carry an `expectedVersion` token. Zero-net and refund-zero items are excluded as decided. Shipment delivery never makes an order eligible. A batch is derived EXPECTED, SHORT, PAID or MISSING (Missing from day 8 after its date with an amount outstanding). Allocations, payouts and the freeze marker writes are S4.
- **Signed adjustments are valid.** Negative Payoneer ADJUSTMENT/OTHER transactions are legitimate (confirmed defect fix, migration 0008).
- **Opening balances, refund adjustments, Payoneer ADJUSTMENT/OTHER and generic corrections** require explicit declared posting instructions. No accounting direction is ever inferred from descriptions, signs or "OTHER".
- **A reversed journal cannot also receive a generic adjustment.** Corrections after a reversal are new events.

## 7. Acceptance criteria

- **V1 success (PRD §10):** a seller can manually manage the complete lifecycle of an Etsy order, from creation through supplier purchase, delivery, Etsy payout, Payoneer receipt and bank withdrawal to final profitability reporting.
- Every journey in §4 keeps the ledger balanced per currency, posts each event once (idempotent retries) and rolls back fully on failure.
- No user can read or change another tenant's data. This is verified by cross-tenant tests for every data path.
- Expected and actual figures, and estimated and actual FX, are never conflated in any report.
- The architecture testing strategy's scenarios (System Architecture §12) have automated tests: tenant isolation, duplicate imports, 14-day eligibility, payout-day batching, partial payouts, multiple payouts per deposit, partial refunds, USD/PKR conversion, shared allocation, ledger balancing, idempotent jobs.
- The application runs with **zero mandatory cost** (PRD §7) and fails safely when a free quota is exhausted.

## 8. Product decision log

| Date | Decision | Source |
| --- | --- | --- |
| 2026-11-23 | PRD v1.2 defines the complete V1 scope; delivery is phased but the scope is not reduced | PRD §10 |
| 2026-11-24 | Exchange rates and background jobs are **tenant-owned**; there are no global rows. This supersedes the earlier ERD's global rates and system jobs | Owner requirement during the schema audit; ERD v1.2 §13–14 |
| 2026-11-24 | Declared posting instructions are required for refund adjustments, Payoneer ADJUSTMENT/OTHER, opening balances and generic adjustments | Owner-approved during financial hardening |
| 2026-11-24 | Manual shipments with append-only event history; several shipments per order; shipment delivery is independent of order delivery and payout eligibility | ERD v1.2 §18 |
| 2026-11-24 | Adjustments against an already reversed journal are rejected | Owner-requested integrity follow-up (migration 0007) |
| 2026-11-24 | Negative non-deposit Payoneer transactions must not hit the reconciliation cap | Reproduced defect, fixed in migration 0008 |
| 2026-11-25 | The repository is public; the owner accepted publishing these documents | Owner |
| 2026-11-25 | **D1 resolved:** email and password with Better Auth's default secure hashing (work factor unchanged) stay. Authentication runs on separate free Node compute behind the Worker proxy; the provider is chosen and validated at deployment. PRD §3.1 is unchanged | Owner (ARCHITECTURE.md A19) |
| 2026-11-25 | Sign-up is enumeration-resistant (generic response, no auto sign-in). **Accepted limitation:** an email can still be tested through the sign-in flow until email verification exists (D2) | Owner (ARCHITECTURE.md A20) |
| 2026-11-25 | Onboarding creates the starter chart **without** a REFUND account until D5 is decided; payout settings default to 14 days and Monday | Owner (ARCHITECTURE.md A22) |
| 2026-11-26 | **Phase 2a** (orders, products, suppliers, supplier purchases, profit before expenses and refunds) is split from Phase 2b (expenses and refunds, refunds after D5). Order items keep name, SKU and quantity snapshots only: the Etsy net payable stays at order level and items carry no price (PRD §3.2) | Owner (ARCHITECTURE.md A32) |
| 2026-11-26 | Orders are **not** posted to the ledger in Phase 2a; they stay editable and profit is computed from records. Posting timing is decided with Phase 3 payouts (D8) | Owner (ARCHITECTURE.md A27) |
| 2026-11-26 | Order status changes in Phase 2a: NEW → SUPPLIER_ORDERED → SHIPPED → IN_TRANSIT → DELIVERED, one step at a time, CANCELLED before DELIVERED, DELIVERED needs a delivery date, and confirming the first purchase moves NEW to SUPPLIER_ORDERED. Payout and refund statuses cannot be set yet | Owner (ARCHITECTURE.md A26) |
| 2026-11-26 | Supplier cost is credited to a **Supplier Payable** liability account (existing UNCLASSIFIED role, no new role) | Owner (ARCHITECTURE.md A25) |
| 2026-11-26 | A confirmed purchase is corrected by a reversal with a required reason; a replacement notes what it replaces | Owner (ARCHITECTURE.md A28) |
| 2026-11-26 | Phase 2a records money only in the business currency (USD by default); a mismatched currency is rejected with a clear error. No FX | Owner (ARCHITECTURE.md A32) |
| 2026-11-26 | Calendar dates are interpreted and displayed in the business timezone (Asia/Karachi by default) | Owner (ARCHITECTURE.md A29) |
| 2026-11-26 | **Purchase and order money does not round:** amounts have at most 2 decimals, a line total is exactly quantity × unit cost, uneven totals are split into lines, and the user allocates shipping, tax and discounts across lines. This interim still governs purchases and orders (Q7c). D3 for FX and reporting was resolved on 2026-11-29 | Owner (ARCHITECTURE.md A30, A49) |
| 2026-11-26 | Free-text fields are screened for email and phone patterns before storage; purchase and image URLs must be http(s), at most 2048 characters, with no credentials or email. **Postal addresses and names cannot be detected reliably** | Owner (ARCHITECTURE.md A31) |
| 2026-11-26 | **D5 resolved (option A):** refunds are **contra-revenue**. The REFUND account is an INCOME account named *Etsy Refunds* in the business base currency. New businesses get it with the refund slice; an existing business gets it lazily at its first refund, inside the same transaction. No migration | Owner (ARCHITECTURE.md A34) |
| 2026-11-26 | **D9 resolved:** a cancelled order counts zero Etsy revenue; confirmed supplier costs stay and keep affecting profit; new purchases on cancelled orders are rejected at the API and the data layer; nothing is reversed automatically | Owner (ARCHITECTURE.md A35) |
| 2026-11-26 | **D10 resolved (Phase 2b, Slice 1: expenses).** Confirming an expense credits a new **Expenses Payable** liability (UNCLASSIFIED role, found by exact name, type and currency; Phase 3 settles it, see D14). **Manual Payoneer-fee expenses are blocked** (Payoneer fees come from Payoneer transactions only). DIRECT expenses on a cancelled order stay valid and count toward profit. Confirmed expenses are immutable and corrected by a reversal with a required reason. Shared expense allocation stays out of scope | Owner (ARCHITECTURE.md A36, A37, A38) |
| 2026-11-28 | **D6 resolved (option D, Phase 2b Slice 2):** no hard refund cap; an acknowledgement is required when the unreversed refunds plus the new one exceed the order's net payable, and it is recorded in the audit entry. The refund amount is the actual seller-side Etsy deduction after any fee credit; the net payable is not gross and never a gross cap | Owner (ARCHITECTURE.md A39) |
| 2026-11-28 | **D11 resolved (Phase 2b Slice 2):** a refund credits **Etsy Refunds Payable** (LIABILITY, `UNCLASSIFIED`); FULL, PARTIAL and OTHER are descriptive labels only; refund state is derived from unreversed refund records and the order statuses REFUNDED and PARTIALLY_REFUNDED are never written; a refund and a cancellation exclude each other; refunds post immediately (no draft) and are corrected only by a reversal with a required reason. D5 = A is implemented: Etsy Refunds joins the starter chart and is created lazily, audited, inside the first refund of an earlier business | Owner (ARCHITECTURE.md A34, A39, A40) |
| 2026-11-26 | **Defaults applied in Slice 1, pending owner objection:** custom expense categories are deferred (six fixed types only); Expenses Payable is created lazily at the first confirmation and is not added to the starter chart; no draft editing (void and re-enter); an expense amount must be above zero; business currency only | Planner defaults, adopted by the orchestrator (ARCHITECTURE.md A36, A37) |
| 2026-11-28 | **Defaults applied in Slice 2, pending owner objection:** (1) **duplicate review**: a posted, unreversed refund on the same order with the same amount and refund date needs an audited acknowledgement (409 `POSSIBLE_DUPLICATE_REFUND`), the only in-architecture defence against a double click because a refund has no draft (§6.2); (2) **editing an order's net payable below its unreversed refunds needs no acknowledgement**: an edit is a correction, requiring an acknowledgement there would widen D6 = D beyond recording refunds, and the order shows the `refundsExceedNetPayable` notice instead; (3) Etsy Refunds Payable is created lazily at the first refund and is not added to the starter chart; (4) the refund date may not precede the order date, a future date is allowed, and the order date cannot be moved after an unreversed refund; (5) a reversal also locks the order and is allowed whatever the order's status; (6) a refund on a cancelled order answers 422; (7) the profit field is named `directProfit` with four flags (`includesExpenses`, `includesCustomerRefunds`, `includesSupplierRefunds`, `includesRefundAdjustments`), replacing the per-slice names | Planner defaults reviewed by the Documentation Reviewer and adopted by the orchestrator (ARCHITECTURE.md A39, A40) |
| 2026-11-29 | **D13 resolved (owner, Phase 2b Slice 3).** (a) Debit **Supplier Refunds Receivable** (ASSET, `UNCLASSIFIED`), not Supplier Payable. (b) Supplier refunds are allowed only on purchases that cover exactly one order; no per-line allocation and no migration. (c) PARTIALLY_REFUNDED and REFUNDED are derived and never written. (d) Cumulative unreversed refunds are capped at the confirmed purchase total; an equal total is allowed. Refunds post immediately and are corrected only by a reversal with a required reason. A purchase cannot be reversed while unreversed supplier refunds exist | Owner (ARCHITECTURE.md A41, A42) |
| 2026-11-29 | **Defaults applied in Slice 3, pending owner objection:** (1) an optional supplier reference is an exact duplicate key on the purchase (409), and a posted, unreversed refund with the same amount and date on that purchase needs an audited acknowledgement; (2) the refund date may not precede the purchase date (calendar dates in the business timezone), a future date is allowed, and there is no order-date rule. Supplier Refunds Receivable is created lazily and is not added to the starter chart | Planner defaults reviewed by the Documentation Reviewer and adopted with the owner's Slice 3 scope (ARCHITECTURE.md A41) |
| 2026-11-29 | **D3 resolved for Phase 3 FX and reporting.** Half-even rounding: 2 decimals for display and PKR, 8 for rates; exact scale-integer arithmetic; never floating point. Validation of the helpers is an acceptance criterion of the later FX slice. **Applying D3 to purchase and order arithmetic is not decided (Q7c).** The 2026-11-26 no-rounding interim (A30) still governs purchases and orders | Owner (ARCHITECTURE.md A49) |
| 2026-11-29 | **D4 resolved.** A withdrawal records a principal rate (PKR divided by the USD principal) and an effective rate (PKR divided by the USD principal plus the fee). How the fee is stored is proposed, not approved (Phase 3 P9, Q7d) | Owner (ARCHITECTURE.md A49) |
| 2026-11-29 | **D7 resolved.** A supplier payment debits Supplier Payable and credits Payoneer, and never posts supplier cost again. The posting is not implemented. Caps and links are proposed (Phase 3 P3, P4, Q10) | Owner (ARCHITECTURE.md A47) |
| 2026-11-29 | **D8 resolved.** Revenue posts when delivery is confirmed, in that same transaction, dated at the order date. A delivered order cannot have its Etsy Order ID, order date or net payable edited. The correction path is open (Q3), and whether posting may proceed while that path is deferred is open (Q11). Not implemented | Owner (ARCHITECTURE.md A43); narrows A26 for those three facts once built |
| 2026-11-29 | **D14 resolved.** An Etsy Ads deduction debits Expenses Payable and credits Etsy Receivable, and the expense is never posted a second time. A Payoneer expense payment uses a template (D26). Not implemented | Owner (ARCHITECTURE.md A47) |
| 2026-11-29 | **D15 resolved.** A refund settlement debits Etsy Refunds Payable and credits Etsy Receivable, and a settled refund cannot be directly reversed. Not implemented. Further reversal-blocking links are proposed (Phase 3 P10) | Owner (ARCHITECTURE.md A47) |
| 2026-11-29 | **D16 resolved.** A supplier-refund receipt is an OTHER Payoneer transaction: debit Payoneer, credit Supplier Refunds Receivable. It is never recorded as a DEPOSIT and never credits Supplier Costs. Not implemented. The earlier netting-against-Supplier-Payable example is not approved | Owner (ARCHITECTURE.md A47). This resolves plan conflict C-1 |
| 2026-11-29 | **D17 resolved.** Payout and order payout statuses are derived. A batch stores only EXPECTED or CANCELLED | Owner (ARCHITECTURE.md A44) |
| 2026-11-29 | **D18 resolved.** Eligibility uses calendar days in the business timezone, on or after delivery plus the delay. ON_HOLD is manual. The missing-payout grace is a fixed 7 days | Owner (ARCHITECTURE.md A45) |
| 2026-11-29 | **D19 resolved.** The expected amount is max(0, net payable minus unreversed customer refunds). It is recomputed until the first allocation, then frozen. A later refund is handled by D15. The freeze mechanism itself is proposed (Phase 3 P1, P2), pending Q9 | Owner (ARCHITECTURE.md A45, A52) |
| 2026-11-29 | **D20 resolved.** The eligibility delay is an integer from 0 to 365. Any weekday is allowed. A change affects future eligibility and batches that have no allocation. An allocated batch never moves | Owner (ARCHITECTURE.md A45) |
| 2026-11-29 | **D21 resolved.** Phase 3 evaluates eligibility on demand. The queue, cron and notifications are Phase 4 | Owner (ARCHITECTURE.md A45) |
| 2026-11-29 | **D22 resolved.** An allocation may be updated or deleted, and that change is audited. A payout reversal is refused while allocations or reconciliations exist | Owner (ARCHITECTURE.md A46) |
| 2026-11-29 | **D23 resolved.** Re-confirming a reconciliation updates the row with a new `confirmed_at` and an audit entry | Owner (ARCHITECTURE.md A46) |
| 2026-11-29 | **D24 resolved.** A shortfall or an overpayment is not posted automatically | Owner (ARCHITECTURE.md A46) |
| 2026-11-29 | **D25 resolved for deposits.** Principal is recorded before fees. Fees are separate. An import declares net or gross. A standalone FEE row stays standalone. For a deposit, a net credit is principal minus fee. Whether a withdrawal total debit means principal plus fee is **Q7h, not decided** (plan conflict C-3) | Owner (ARCHITECTURE.md A48) |
| 2026-11-29 | **D26 resolved.** The Payoneer templates are supplier payment, expense payment, supplier-refund receipt and opening balance against Opening Balance Equity. Opening Balance Equity does not exist yet; creating it is Q2, so opening balances are blocked | Owner (ARCHITECTURE.md A48) |
| 2026-11-29 | **D27 resolved for Payoneer.** Payoneer import is CSV only, parsed in the browser with a shared parser, and chunked. Excel is deferred. Whether the same rule covers product and order imports is **Q7g, not decided**, and Q7g is not a prerequisite of the Payoneer import design | Owner (ARCHITECTURE.md A48) |
| 2026-11-29 | **D28 resolved.** An external ID or reference is the exact duplicate key, including after reversal. Without one, the same type, amount and date needs an audited acknowledgement | Owner (ARCHITECTURE.md A48) |
| 2026-11-29 | **D29 resolved.** The rate is entered from the statement. An implied rate is stored separately. Transfer clearing stays open and is shown. A PKR fee is descriptive. Estimates are entered by hand. There is no FX API | Owner (ARCHITECTURE.md A49) |
| 2026-11-29 | **D30 resolved.** Phase 3 has a read-only payout overview only. Profit definitions, reports, exports and dashboard profit metrics are Phase 5 | Owner (ARCHITECTURE.md A50) |
| 2026-12-07 | **Phase 3 S2 owner decisions.** **Q4a:** a zero-net DELIVERED order posts no INITIAL journal (the posting itself arrives with S3), gets no `payout_eligibility` row and no batch item, and an audit entry `PAYOUT_EXCLUDED_ZERO_NET` is recorded once. **Q4b:** an item whose expected amount is 0.00 is excluded; when refund reversals make it positive again it is added back, provided no freeze evidence exists. **Q7b:** yes, D20 includes past-dated batches, subject to the P1 freeze evidence. **Q7f:** holding an already frozen item answers 409 `PAYOUT_ITEM_FROZEN`. **Q9:** P1 and P2 approved exactly as in plan Rev 7. **U1, U2, U5 accepted** and kept as architectural technical debt (ARCHITECTURE.md §10). **P6, P7, P11, P12 approved for S2.** S2 implementation approved | Owner (ARCHITECTURE.md A58) |

## 9. Open product decisions

| # | Decision needed | Why it matters |
| --- | --- | --- |
| D1 | ~~Sign-in method if secure password hashing cannot run on Workers Free~~ | **Resolved 2026-11-25** (decision log above) |
| D2 | A free email provider for password reset and verification | PRD §3.1 makes reset conditional on free email. Also needed to close the remaining account-enumeration gap (ARCHITECTURE.md §7.2) |
| D3 | ~~Currency rounding rules~~ | **Resolved 2026-11-29 for Phase 3 FX and reporting** (half-even; decision log). Purchase and order arithmetic stays on the A30 interim until Q7c |
| D4 | ~~Whether bank fees are deducted before or after conversion~~ | **Resolved 2026-11-29:** principal rate and effective rate (decision log). Fee storage is proposed (Phase 3 P9, Q7d) |
| D5 | ~~Which REFUND representation (contra-revenue or expense) new businesses use by default~~ | **Resolved 2026-11-26, option A: contra-revenue INCOME** (decision log above; ARCHITECTURE.md A34) |
| D6 | ~~Whether any refund cap or validation against order value is wanted~~ | **Resolved 2026-11-28, option D: no cap, an audited acknowledgement above the net payable** (decision log above; ARCHITECTURE.md A39) |
| D7 | ~~How a supplier payment settles Supplier Payable~~ | **Resolved 2026-11-29:** debit Supplier Payable, credit Payoneer, never post supplier cost again (A47). Not implemented |
| D8 | ~~When an order's INITIAL journal is posted~~ | **Resolved 2026-11-29:** at delivery confirmation, same transaction, dated at the order date (A43). Not implemented. The correction path remains Q3 or Q11 |
| D9 | ~~What a CANCELLED order contributes to profit, and whether the API refuses purchases on cancelled orders~~ | **Resolved 2026-11-26** (decision log above; ARCHITECTURE.md A35) |
| D10 | ~~Expenses (Phase 2b): which account a confirmed expense credits, and whether manual Payoneer-fee expenses are blocked~~ | **Resolved 2026-11-26** (decision log above; ARCHITECTURE.md A36, A37) |
| D11 | ~~Customer refunds (Phase 2b): the credit side and the meaning of FULL / PARTIAL / OTHER~~ | **Resolved 2026-11-28:** Etsy Refunds Payable credit, descriptive labels, derived state, no REFUNDED or PARTIALLY_REFUNDED status written (decision log above; ARCHITECTURE.md A39, A40) |
| D12 | **Refund adjustments and non-refundable fees (PRD §3.8).** Which adjustment types exist and how each is posted (they need explicit posting legs). **Customer refund amounts are already subtracted once (§6.1); a fee that Etsy keeps is already reflected in (net payable − refund), so neither is subtracted again unless Etsy charges it as a separate deduction.** The open part is only the `refund_adjustments` rows themselves | Not implemented; left out of Slice 2 |
| D13 | ~~Supplier refunds (Phase 2b)~~ | **Resolved 2026-11-29 (owner):** (a) debit Supplier Refunds Receivable; (b) single-order purchases only; (c) derive the refunded state, never write it; (d) cap unreversed refunds at the purchase total. No migration. See the decision log and ARCHITECTURE.md A41, A42 |
| D14 | ~~How a payment settles Expenses Payable~~ | **Resolved 2026-11-29:** Etsy Ads debit Expenses Payable and credit Etsy Receivable; a Payoneer expense payment uses a template; the expense is never posted again (A47). Not implemented |
| D15 | ~~How a payout or Etsy balance deduction settles Etsy Refunds Payable~~ | **Resolved 2026-11-29:** debit Etsy Refunds Payable, credit Etsy Receivable; a settled refund cannot be directly reversed (A47). Not implemented. Until orders post, the ledger holds contra-revenue without revenue |
| D16 | ~~How a receipt settles Supplier Refunds Receivable~~ | **Resolved 2026-11-29:** OTHER transaction, debit Payoneer, credit Supplier Refunds Receivable, never a DEPOSIT and never a credit to Supplier Costs (A47). Not implemented. Netting against Supplier Payable was not approved |

**Purchase and order arithmetic** still does not round or divide (A30). Whether D3 applies there is Q7c, which is still open. FX conversion and PKR display use D3. The D3 helpers themselves (Phase 3 slice S10a) are pure arithmetic with no production caller, so Q7c does not gate them. Reports that divide remain Phase 5 (D30).

### Phase 3 open questions

These are unresolved and are decided by the owner. A planner default is recorded beside each one and is **not applied**. Each question blocks only the slices in its "Blocks" column. Slices S1 and S10a need no answer. The Phase 3 plan (Revision 7, final, §12.4) carries the same table.

Answering Q9, Q12 or Q13 must also record acceptance of the audit-backed guarantees and of the data-loss limits those designs cannot close inside the frozen schema (ARCHITECTURE.md §10, limits U1–U5):
- audit rows can be tampered with or deleted;
- request records and withdrawal successors are unique only by application locks;
- an out-of-band deletion of a freeze marker together with its allocations cannot be reconstructed.

| # | Question | Blocks | Planner default (not applied) |
| --- | --- | --- | --- |
| Q2 | Create Opening Balance Equity (EQUITY, UNCLASSIFIED), which the schema allows, or defer opening balances | S9c ("defer" drops S9c) | Defer |
| Q3 | The correction path for a delivered order's Etsy Order ID, order date or net payable | S3, unless Q11 approves deferral. An answer must state the path | A design is still needed |
| ~~Q4a~~ **Answered 2026-12-07** | A delivered order whose net payable is 0.00 cannot post INITIAL. Post nothing, with an audit entry? Include it in a batch? | S3 and S2 | Post nothing, and create no eligibility row or batch item |
| ~~Q4b~~ **Answered 2026-12-07** | A positive-net order whose refunds reduce the expected amount to 0. Post INITIAL normally. Include a 0.00 batch item? | S2 | Leave it out while the expected amount is 0; add it if the amount becomes positive and no freeze marker exists |
| Q5 | An imported ADJUSTMENT or OTHER row: mark it FAILED, or hold it for a later template? | S8. The import cannot be finalized without this answer | FAILED, code `TEMPLATE_ROW_NOT_SUPPORTED` |
| Q6 | A statement with no rate: refuse it, or accept the implied rate and mark it as implied? | S10b | Refuse |
| Q7a | A settlement can be reversed with a reason, and then its source can be reversed | S5 | Yes |
| ~~Q7b~~ **Answered 2026-12-07** | "Batches without allocations" (D20) includes past-dated batches. Under the proposed freeze, the same idea is "items without freeze evidence" | S2 | Yes |
| Q7c | D3 governs Phase 3 FX and reporting only. Purchase and order arithmetic stays on the A30 interim | **No Phase 3 slice.** It stays open for purchase and order arithmetic and gates only a future change to that arithmetic. It does **not** gate S10a (isolated D3 helpers with no production caller) or S11 | Yes |
| Q7d | The D4 fee is the withdrawal's embedded fee, copied onto the bank-withdrawal fee fields (Phase 3 P9). A standalone FEE is not linked, so the effective rate uses the principal only. A PKR charge is notes only | S10b | As stated |
| Q7e | D8 locks only the Etsy Order ID, the order date, the net payable and the currency. Notes and item edits stay as they are | S3 | Yes |
| ~~Q7f~~ **Answered 2026-12-07** | A hold on an already frozen batch item answers 409 | S2 | Yes |
| Q7g | Does D27 (CSV only) also govern product and order imports? | Only the wording for products and orders in §1, §3 and ARCHITECTURE.md §6. No Phase 3 slice imports products or orders. **Not a prerequisite of the Payoneer import design (Phase 3 P8)** | Yes, CSV only |
| Q7h | Confirm that a withdrawal statement amount that is a total debit means principal plus fee, so principal = total − fee (plan conflict C-3), checked against the sample. This is separate from Q7g | S10b, and imported withdrawal rows in S8 | Yes |
| Q8 | A supplier-refund receipt links to one supplier refund, is capped, blocks that refund's reversal, and is corrected by reversing the receipt and recording a new transaction | S9b | As stated |
| ~~Q9~~ **Answered 2026-12-07 (approve P1 and P2; U1, U2, U5 accepted)** | **Proposed designs Phase 3 P1 and P2.** An audit freeze marker stores the refund basis. The amount and the payout schedule are compared exactly before the freeze, and a stale item answers 409. Freeze evidence fails closed, and the last witness of a freeze whose marker is missing cannot be deleted. The residual risk of an out-of-band deletion is accepted only if the owner says so. Alternatives that store the expected amount on the item, or that reconstruct it, conflict with D17 and D22. The deduction question is Q9-i | S2 and S4 (S5 through S4) | Approve P1 and P2 |
| Q9-i | May an item-linked deduction freeze an item before its first allocation? | S5 only | Yes |
| Q10 | **Proposed designs Phase 3 P3 and P4.** Obligation caps across channels, and links stored in structured keys plus a mirrored audit row | S5, S9a and S9b | Approve |
| Q11 | May delivery posting (S3) proceed while the Q3 correction path is deferred? | S3, as an alternative to answering Q3 | The owner's choice |
| Q12 | **Proposed design Phase 3 P5.** The client sends a `requestId`. The server keeps a durable audit-backed request record with a canonical-input hash and the outcome, serialized by the tenant write lock | S4, S5, S6, S7, the S8 job create, S9a–S9c, S10b and S11. Not S1, S2, S3 or S10a | Approve |
| Q13 | Correcting the PKR receipt on an **imported** withdrawal: W-A, a replacement with no external ID plus audit provenance, so a later re-import is a duplicate; or W-B, a declared PKR delta adjustment | S10b (imported withdrawal rows in S8 inherit it) | W-A |
| Q14 | How browser QA reaches `next start`, which requires an https origin (plan conflict C-2): H-A, a throwaway Node TLS proxy kept outside the repository; H-B, an approved tool; or H-C, record browser QA as unverified | The browser half of the final lifecycle check (S13) | H-A |

The anonymized Payoneer CSV sample is required before S10b and S8. It is not in the repository.

### Phase 3 proposed designs

Phase 3 P15 is approved with S1. Phase 3 P1–P12 stay proposed, except the tenant write-lock helper inside P6, which S1 implements; the rest of P6 waits for S2. Phase 3 P13 and P14 are recorded in STATUS.md. They are not the 2026-11-24 decision-log rows that also use the labels P1–P3.

Each design is approved in exactly one way, shown in the last column: either by the owner's answer to its question, or by the implementation approval of the first slice that builds it (plan Revision 7, §0 and §12.5).

| # | Design | Recorded as | Approved with |
| --- | --- | --- | --- |
| P1 | An audit-backed freeze marker that stores the refund basis; freeze evidence that fails closed; the last-witness guard | A52, A58 — Approved and implemented in S2 (reads and retention; marker writes arrive in S4) | Q9, answered 2026-12-07 |
| P2 | Compare the expected amount and the payout schedule exactly before freezing (409 when stale) | A52, A58 — Approved and implemented in S2 (reads and retention; marker writes arrive in S4) | Q9, answered 2026-12-07 |
| P3 | Obligation caps across channels, a combined item cap under one item lock (built in S5), same-order link rules, and the item's order locked for every item-linked deduction | A53, Proposed | Q10 |
| P4 | Store settlement and template links in structured keys plus an audit row, read by one parser | A53, Proposed | Q10 |
| P5 | Durable audit-backed request records, with a defined canonical serialization and per-endpoint contracts | A54, Proposed | Q12 |
| P6 | Lock ranks, with ledger-row locks only after the tenant lock, and an explicit tenant write lock | A51, A58. Approved and implemented for the S2 paths (ranks R0b, R5, R7, R8, R9); R1–R4 and R10 ranks arrive with their slices | The helper with S1; the rest with the S2 approval (2026-12-07) |
| P7 | Refund, delivery, expense and settings services do not write payout rows | A57, A58 — Approved and enforced by a static guard in S2 | The S2 approval (2026-12-07) |
| P8 | The CSV profile, the convention stored on the job, double-fee detection across jobs and manual entries, the review hash, terminal states and the stored summary, the storage allowlist, and withdrawal rows held back. **Q7g is not a prerequisite of this design** | A56, Proposed | Q5 and the sample (withdrawal rows also Q7h) |
| P9 | Withdrawal endpoints, reversal of the whole chain, receipt-only and full replacement, a linear chain with historical-successor detection, and where the fee is copied | A55, Proposed | Q7d and Q13 |
| P10 | Reversal-blocking links beyond the approved D15 and D22 rules, including a settlement that blocks payout reversal, built in S5 | A53, Proposed | The S5 approval |
| P11 | Restart an evaluation when the settings version changes or a new batch appears; lock both batches on a reschedule; durable run records | A51, A58 — Approved and implemented in S2 | The S2 approval (2026-12-07) |
| P12 | Chunk sizes and the run-staleness interval, as named constants | A51, A58 — S2 constants approved (`EVALUATION_CHUNK_SIZE` 10, `MAX_EVALUATION_RESTARTS` 3, `EVALUATION_RUN_STALE_AFTER_MINUTES` 15); the values are measured before production | The first slice that uses each constant |
| P13 | The fixed slice order, with withdrawals (S10b) before the CSV import (S8) | STATUS.md next tasks. Proposed | Accepting the plan's sequence (process only) |
| P14 | An https front for browser QA | STATUS.md B14. Proposed | Q14 |
| P15 | A settings change sends the version it read, and the version is monotonic. A stale retry answers 409 and writes nothing | A57, Approved | Approved with S1 on 2026-11-29 |
