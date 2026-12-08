# Architecture

**Last updated:** 2026-12-07

This is the baseline architecture document: system design, data and financial model, security, deployment, and the dated decision log. Product rules are in [PRODUCT.md](PRODUCT.md), workflow in [DEVELOPMENT.md](DEVELOPMENT.md), and progress in [STATUS.md](STATUS.md). The source-of-truth hierarchy is defined in [PRODUCT.md](PRODUCT.md#source-of-truth-hierarchy).

The owner's reference specifications are [System Architecture v1.1](System_Architecture.md) and [Database ERD v1.2](Database_ERD.md). This document consolidates them with what has been **implemented** and **decided** since. Each section states whether it is:

- **Implemented**: enforced in migrations 0000–0009 (all frozen) and verified, or built in application code and verified by tests.
- **Proposed**: designed, not approved, not implemented.
- **Open**: needs an owner decision.

---

## 1. System overview (System Architecture v1.1 §1–4)

- **Modular monolith.** A single Next.js App Router application contains the UI, authentication, API, domain services, financial engine, imports, reports and job orchestration. No microservices.
- **Stack:** Next.js 16.4.6, React 19.3.0, TypeScript, Tailwind CSS 4, shadcn/ui, React Hook Form, Zod, Recharts, PostgreSQL, Drizzle ORM, Better Auth. Cache Components are enabled in the Next.js config.
- **Domain modules** (System Architecture §4):
  1. Authentication
  2. Tenant/account management
  3. Orders
  4. Products
  5. Suppliers
  6. Supplier purchases
  7. Payout eligibility
  8. Payout batches
  9. Payoneer transactions
  10. Payoneer reconciliation
  11. Bank withdrawals
  12. Expenses
  13. Refunds
  14. Financial engine
  15. Expense allocation
  16. Reports
  17. Shipments
  18. Notifications
  19. Imports and exports
  20. Audit logging
  21. Background jobs

  Each module owns its services, schemas, repositories and validation. Business rules live in domain services, never directly in route handlers.
- **Background jobs** (System Architecture §7): a PostgreSQL-backed queue (`background_jobs`, tenant-owned). Phase 3 evaluates payout eligibility on demand (D21). The queue and the Cloudflare Cron Trigger arrive in Phase 4. Jobs are idempotent, short and chunked. External job services are not allowed.
  - **Implementation state (2026-12-07):** the database layer (0000–0009), authentication, tenant resolution, onboarding and the tenant-scoped data access layer (§5, §7.2, §8), plus **Phase 2a**: suppliers, products, orders, supplier purchases with atomic confirmation and reversal, and profit before expenses and refunds (§5.1). **Phase 2b Slice 1 (expenses)**: draft, confirmed, voided and reversed DIRECT and SHARED expenses with atomic idempotent confirmation (§5.2). **Phase 2b Slice 2 (customer refunds)**: refunds posted immediately as contra-revenue, reversed with a reason, an acknowledgement above the net payable, a duplicate review, mutual exclusion with cancellation, and profit after customer refunds (§5.3). **Phase 2b Slice 3 (supplier refunds)**: refunds posted immediately (debit Supplier Refunds Receivable, credit Supplier Costs), single-order purchases only, capped at the purchase total, derived refunded state, mutual exclusion with purchase reversal, and profit after supplier refunds (§5.4). Implemented and verified locally only (see STATUS.md). Slices 1, 2 and 3 are committed on `main`. The last recorded local remote-tracking comparison, which this documentation pass did not re-read, is that `origin/main` includes Slice 1 and that the Slice 2 and Slice 3 commits are local and not pushed. Nothing is deployed. **Phase 3 S0 (2026-11-29)** recorded the approved payout decisions and proposed designs. **Phase 3 S1 (payout settings)** and **Phase 3 S10a (D3 scale-integer rounding helpers, no production caller yet)** are implemented locally and uncommitted. **Phase 3 S2 (payout eligibility and expected batches, §5.5, 2026-12-07)** is implemented and verified locally, uncommitted, with zero ledger postings. Revenue-at-delivery posting (S3), Etsy payout recording/allocation (S4), deductions (S5), Payoneer transactions/reconciliation/import/settlements (S6–S9c), bank withdrawals (S10b), estimated FX (S11), payout overview (S12), refund adjustments, shipments, shared expense allocation and reports are not built.

## 2. Deployment and runtime (System Architecture v1.1 §3, §13–15)

Target: **Cloudflare Workers Free** via **OpenNext**, **Neon Free** PostgreSQL, the `workers.dev` domain, and zero mandatory cost. Findings were researched on 2026-11-24 and nothing has been deployed or measured.

| Fact | Status |
| --- | --- |
| Workers Free: 10 ms CPU per request and per cron run; 100,000 requests/day; 50 subrequests; 6 simultaneous outgoing connections; 128 MB memory; I/O wait does not count as CPU | Documented by Cloudflare |
| Worker size limit: Cloudflare's limits page says 64 MiB uncompressed, OpenNext's docs say 3 MiB compressed on Free | **Conflicting sources.** Measure with `wrangler deploy --dry-run` |
| `@opennextjs/cloudflare` supports all Next.js 16 versions; requires the Node.js runtime (no `edge`), `nodejs_compat` and Wrangler ≥ 3.99.0; Node `proxy.ts` support is experimental | Documented |
| Cloudflare guidance: authentication and SSR workloads typically use 10–20 ms CPU | Documented; the budget is tight |
| Cache Components under OpenNext | Untested |

### 2.1 Database connectivity (proposed)

Keep **postgres.js 3.4.9** (Hyperdrive requires > 3.4.5) and connect through **Cloudflare Hyperdrive**, which is included on Workers Free: 100,000 queries/day, about 20 origin connections, no egress charge. Point it at Neon's **direct, non-pooled** endpoint with a dedicated least-privilege role.

Connection rules:
- Create the client **per request** from the Hyperdrive binding, with `max: 5` and `fetch_types: false`. **Never** set `prepare: false`.
- Never create sockets in global scope.

The Neon serverless HTTP driver is **rejected**: it has no interactive transactions, which the posting, deferred-check and retry model requires.

Must be tested before adoption:
1. **Disable Hyperdrive query caching**, so cached balances or caps can never be served.
2. Transaction pooling means session state does not persist, so any tenant `set_config` must be transaction-local.
3. Re-run the concurrency suite through Hyperdrive.
4. Long-held transactions consume scarce origin connections.

### 2.2 Authentication compute (Accepted 2026-11-25, owner; not deployed)

Email/password hashing cannot run within Workers Free's 10 ms CPU limit (§8), so authentication is split (decision A19):

- The main application stays on Cloudflare Workers.
- `/api/auth/*` runs on **separate free Node.js compute**, using the same Better Auth code and database. The Worker proxies `/api/auth/*` to it, so the session cookie stays first-party on the application origin (`BETTER_AUTH_URL`).
- Session checks on the Worker are a database lookup plus an HMAC cookie check. They never hash a password.
- **No provider is selected or deployed.** At the deployment milestone, verify the provider's free-tier terms allow a commercial SaaS, and check reliability, cold starts and resource limits. The host needs about 32 MiB per concurrent hash (4 concurrent hashes peaked at about 150 MiB RSS locally).
- **Deployment is blocked** until the provider is validated. Further prerequisites:
  - Rate limiting needs a trusted client-IP header that clients cannot spoof (§8), and the auth service must accept traffic only from the Worker.
  - The Workers adapter must build the container per request (§5).
  - Hyperdrive and Neon behavior must be verified (§2.1).

### 2.3 Operating rules

- Never enable paid plans, overages or paid services (System Architecture §14).
- When a free quota runs out, report it and stop the affected writes safely.
- Provide manual export, backup and restore in user-controlled storage, and test restores before release (§15).

## 3. Data architecture (Implemented)

Defined by `src/db/schema.ts`, `src/db/auth-schema.ts`, `src/db/sql/*.sql` and `drizzle/0000–0009`.

**Runtime catalog (verified 2026-11-25 on PostgreSQL 18.6, fresh database, full chain):** 40 tables, 20 enums, 83 foreign keys, 137 indexes, 19 functions, 53 triggers, 10 recorded migrations. Migration 0009 (`0009_auth_rate_limit`) added only the auth-owned `rate_limit` table: `id` text PK, `key` text NOT NULL with unique index `rate_limit_key_uq`, `count` integer, and `last_request` bigint (epoch ms). This matches Better Auth 1.7.25's generated Drizzle model.

### 3.1 Tenancy

- **Tenant root:** `business_accounts`, one per owner, enforced by unique `business_accounts.owner_user_id` (`business_accounts_owner_uq`).
- **34 business tables carry a non-null `account_id`** with a direct, restrictive tenant-root FK. Child relationships use **composite FKs** that include `account_id`, and `currency` where money is involved, so cross-tenant or cross-currency links are rejected. Every composite target has an exact table-level UNIQUE key; these are emitted inline so that key-before-FK ordering is correct in the initial migration.
- The auth tables `user`, `session`, `account`, `verification` and `rate_limit` (0009) are not tenant-scoped. **In the auth `account` table, `account_id` is the external provider identity, not a tenant.**
- Deletion is **restrictive**, so business and financial history cannot cascade away. `audit_logs` actors are scoped to the account owner (V1).
- **Composite FKs prevent cross-tenant relationships on write. They do not authorize SELECT, UPDATE or DELETE.** Read isolation is an application responsibility (§7).

### 3.2 Values and identifiers

- **Money:** `NUMERIC(19,4)`. **FX:** `NUMERIC(19,8)`. Values are finite, carry sign checks, and complete fee amount/currency pairs.
- **Currency:** an uppercase three-letter format (not an ISO catalog). The withdrawal principal is fixed to USD and the receipt to PKR.
- Uniqueness covers:
  - one shop per owner
  - auth provider/account pairs
  - external payout and supplier references
  - allocation and reconciliation pairs
  - analytical scenario/order rows
  - financial source events
  - non-blank idempotency keys
- **Auth identity:** default text IDs. The Drizzle objects map to Better Auth models via `betterAuthSchema` (`user→users`, `session→sessions`, `account→authAccounts`, `verification→verifications`, `rateLimit→rateLimits`), with camelCase properties over snake_case columns and `usePlural: false`. Never map auth `account` to `business_accounts`.
- `exchange_rates` and `background_jobs` are **tenant-owned** (no global rows). Global scheduling dispatches per-tenant jobs. A shared reference-data model, if ever needed, must be separate from business records.

### 3.3 Naming differences from System Architecture v1.1 §5

| Older name | Implemented table |
| --- | --- |
| `users`, `sessions`, `accounts` (auth) | `user`, `session`, `account` |
| `accounts` (tenant) | `business_accounts` |
| `etsy_payout_items` | `etsy_payout_allocations` |
| `payout_reconciliations` | `payoneer_reconciliations` |

Added since then: `supplier_refunds`, `refund_adjustments`, `financial_posting_events`, `financial_posting_legs`, `shipments` and `shipment_events`.

## 4. Ledger and posting contract (Implemented)

The frozen migrations 0001 and 0005 and `src/db/sql/financial-*.sql` refer to `docs/Financial_Posting_Rules.md`. **That content now lives in this section.**

### 4.1 Invariants

- Every journal is tenant-owned and in one currency.
- Each line references a same-tenant, same-currency financial account, is finite and non-negative, and has exactly one non-zero side.
- Finalization requires at least two lines with equal non-zero debit and credit totals, validated by a deferred trigger at COMMIT.
- Finalized entries and lines are **immutable**, including legacy `REVERSED` rows. Status cannot be flipped.
- Source IDs resolve within the tenant, with source-specific currency rules.
- **Unsupported sources cannot post actual movements:** products, product default costs, expected payouts, allocations and reconciliation suggestions.
- **Canonical source types:** `order`, `supplier_purchase`, `supplier_refund`, `expense`, `refund`, `refund_adjustment`, `etsy_payout`, `payoneer_transaction`, `bank_withdrawal`, `adjustment`, `opening_balance`. Extending this list requires a reviewed migration.
- Source-event uniqueness plus a non-blank idempotency key prevents re-posting the same stored event. It **cannot** detect two manually entered rows for the same real-world fee or purchase. That needs provider external IDs and import duplicate review.

### 4.2 Financial account roles

`financial_accounts.account_role` makes accounting identity explicit, so the system never trusts editable names.

- **Asset roles:** `ETSY_RECEIVABLE`, `ETSY_PAYOUT_CLEARING`, `PAYONEER`, `BANK`, `TRANSFER_CLEARING`.
- `SUPPLIER_COST`, `DIRECT_EXPENSE` and `SHARED_EXPENSE` require EXPENSE accounts. `REVENUE` requires INCOME.
- `REFUND` may be an INCOME contra-revenue account or an EXPENSE account. Reports count a refund once in either representation. **Owner decision D5 = A (A34): the businesses use a contra-revenue INCOME account named *Etsy Refunds*; it is in the starter chart and created lazily for earlier businesses (A39, §5.3).**
- Legacy accounts are `UNCLASSIFIED`. Assign roles deliberately before standard postings; nothing is guessed or backfilled. A legacy account may receive its first role without changing its type or currency.
- **A used classified role cannot change.**

### 4.3 Standard source rules

Amounts are the source event's actual amount. A side may be split among accounts of the matching role. Standard entries cannot add compensating wash lines to the same account, or override these rules with a declaration.

| Source / event | Amount; currency | Debit | Credit |
| --- | --- | --- | --- |
| order / INITIAL | `net_payable_amount`; order currency | ETSY_RECEIVABLE | REVENUE |
| supplier_purchase / INITIAL | `total_amount`; purchase currency | SUPPLIER_COST | Asset or liability (payment/payable). The application credits **Supplier Payable** (A25) |
| supplier_refund / INITIAL | `refund_amount`; purchase/refund currency | Asset receiving the refund | SUPPLIER_COST (reduces cost) |
| expense / INITIAL | `amount`; expense currency | DIRECT_EXPENSE or SHARED_EXPENSE per `expense_type` | Asset or liability (payment/payable) |
| refund / INITIAL | `refund_amount`; refund/order currency | REFUND (contra-revenue or expense) | Asset or liability (refunded/owed) |
| etsy_payout / INITIAL | `actual_amount`; payout currency | ETSY_PAYOUT_CLEARING | ETSY_RECEIVABLE |
| payoneer_transaction DEPOSIT / INITIAL | `amount`; transaction currency | PAYONEER | ETSY_PAYOUT_CLEARING |
| payoneer_transaction WITHDRAWAL / INITIAL | `amount`; transaction currency | TRANSFER_CLEARING | PAYONEER |
| payoneer_transaction FEE / INITIAL | `amount`; transaction currency | SHARED_EXPENSE | PAYONEER |
| payoneer_transaction / FEE (embedded) | `fee_amount`; `fee_currency` | SHARED_EXPENSE | PAYONEER (fee currency) |
| bank_withdrawal / INITIAL | `actual_pkr_received`; PKR | BANK | TRANSFER_CLEARING (PKR) |

**Supplier purchases.** Confirmation requires a purchase date, item totals that match, and the unique finalized INITIAL posting committed **atomically** (enforced by a deferred check). Costs and items then freeze, and only forward refund-status changes are allowed. A zero-cost purchase needs matching items but no journal. Supplier refunds require a previously confirmed purchase. **The application (A41) debits Supplier Refunds Receivable (ASSET, `UNCLASSIFIED`, purchase currency) and credits SUPPLIER_COST.** It never writes PARTIALLY_REFUNDED or REFUNDED: those labels are derived from unreversed supplier refunds, and a stored refunded status is ignored. The database accepts any ASSET debit, so the application and its tests are the only guard that keeps PAYONEER, the bank, Etsy Receivable and clearing accounts off this posting. The receivable lookup requires `accountRole === 'UNCLASSIFIED'` and otherwise fails closed with 422 `LEDGER_ACCOUNT_UNAVAILABLE`, writing nothing, so an active ASSET named "Supplier Refunds Receivable" with role PAYONEER or BANK is refused. Reaching that state needs a database write outside the application (there is no account-creation API). Supplier Payable, Expenses Payable and Etsy Refunds Payable are still found by name, type and currency without a role check (§5.4). The cap, the single-order rule and the ban on reversing a purchase that still has unreversed supplier refunds are application rules (A42); the database does not enforce them.

**Expenses** must be `CONFIRMED` before posting. The application credits **Expenses Payable** (A36), never PAYONEER, Supplier Payable or any other asset. **Customer refunds** post the recorded refund amount, which is **the actual seller-side Etsy deduction after any fee credit** (never the net payable and never a gross value). The application debits **Etsy Refunds** (INCOME, `REFUND`) and credits **Etsy Refunds Payable** (LIABILITY, `UNCLASSIFIED`), never PAYONEER or Etsy Receivable (A39); the database accepts any ASSET or LIABILITY credit, so only the application and its tests guard this. No cumulative refund cap is imposed: above the order's net payable an audited **acknowledgement** is required instead (D6 = D, A39).

**Payouts, deposits and withdrawals.**
- Etsy payout and Payoneer deposit are distinct clearing events, and reconciliation never creates a second receipt.
- The USD principal stays on the Payoneer WITHDRAWAL; the PKR receipt is on `bank_withdrawals`.
- USD and PKR `TRANSFER_CLEARING` accounts are separate, and neither principal leg touches an expense account.
- **Actual PKR received is authoritative; `usd_amount × rate = actual_pkr_received` is not imposed.** FX gains and losses need their own explicit adjustment event.
- Bank fee fields are descriptive copies, not a posting source. Services must keep them consistent with the canonical Payoneer fee.

**Fees.** An embedded fee uses the transaction's FEE event in the fee currency. A standalone FEE transaction uses INITIAL and cannot also post an embedded fee. Imports must preserve principal/fee separation and declare net-statement conventions.

### 4.4 Declared instructions for ambiguous events (owner-approved)

`refund_adjustment`, Payoneer `ADJUSTMENT`/`OTHER`, `opening_balance` and generic `adjustment` cannot finalize without a `financial_posting_events` header and `financial_posting_legs`.

**Header:** tenant, source type/ID/event, a stable unique `event_key`, currency, `source_amount`, `amount_basis`, and an optional control account.
**Legs:** a tenant account, explicit currency, and exactly one non-zero debit or credit. Composite FKs enforce tenant and currency.

**Amount basis:**
- `TOTAL_DEBITS`: the sum of declared debits. `source_amount > 0`, and there is no control account.
- `NET_DEBIT` / `NET_CREDIT`: the net movement on the control account, which must appear in the legs. These support signed and compound journals.

Refund adjustments and Payoneer ADJUSTMENT/OTHER must match the signed source amount exactly. Opening balances measure the source account with a net basis; the caller supplies the offsets. Generic adjustments reference a different finalized same-currency journal, with an explicit correction-event name and amount basis.

**Matching.** The journal must match the declaration's source identity, currency, and `event_key` (used as the idempotency key), plus the **exact multiset** of legs. Event keys, source tuples and declaration references are unique per tenant. Instructions may be staged while in draft, but they become immutable once finalized, including adding or moving legs. A correction is a new event. **No accounting direction is inferred** from `adjustment_type`, descriptions, signs or `OTHER`.

### 4.5 Reversals (Implemented)

`SELECT reverse_journal_entry(tenant_id, original_entry_id, stable_event_key, reversal_timestamp)` runs inside the caller's transaction:
1. Lock the tenant and the original entry.
2. Create a draft with `source_event = REVERSAL` and `reversal_of_entry_id`.
3. Copy every line with debit and credit swapped.
4. Finalize.

The application must **commit before acknowledging success**.

- The original stays `FINALIZED` and immutable. The effective reversed state is derived from the finalized entry that references it. New `REVERSED` statuses are forbidden.
- A composite tenant/original/currency FK applies, and a unique index allows at most one reversal per original (including a draft).
- Self-reference, reversing a draft, reversing a reversal, and chains are rejected. Lines must be exact opposites, compared with `EXCEPT ALL`.
- A same-key retry returns the existing reversal. A different key fails.
- **A generic adjustment against an already reversed original is rejected**, including when the reversal is finalized later in the same transaction. A draft reversal alone does not block it.
- The function is **security-invoker**. Callers must pass the session-derived tenant.

### 4.6 Allocation, reconciliation and batch guards (Implemented)

Deferred, per-tenant checks:
- An expected batch total must equal the sum of its items.
- Etsy allocations cannot exceed either the actual payout or the expected item. Record an explicit adjustment first.
- Reconciliations must reference a **DEPOSIT**. Confirmed reconciliation totals cannot exceed the deposit or the payout. **Since 0008, only DEPOSIT transactions carry reconciliation capacity**, so signed ADJUSTMENT/OTHER amounts are unaffected.
- SUGGESTED and REVERSED reconciliations do not consume capacity.
- A bank withdrawal must match a USD WITHDRAWAL and its principal.
- Only confirmed SHARED expenses may be allocated, and allocations are capped per scenario (expense, period, method).
- An order may appear in only one active payout batch. Cancelled batches allow rebatching.

**Concurrency:**
- Aggregate writes serialize on the tenant row. A no-op tenant UPDATE makes repeatable-read transactions fail safely instead of validating stale sums.
- **Services must retry whole transactions on `40001` and `40P01`.** This model deliberately favors integrity over write throughput.
- Validators scan the tenant's related rows. Measure at realistic volume.

### 4.7 Shipments (Implemented)

- An order has zero or more shipments. Each shipment has an **append-only** event history.
- Restrictive tenant FKs and composite order/shipment FKs apply. Order deletion cannot erase shipments. Shipment deletion and event UPDATE/DELETE are rejected. Events carry no customer identity or address fields.
- A shipment is created as `PENDING`, and its initial PENDING event is appended automatically. Status changes **only** by appending events (`event_type`, `event_date`, optional description and location). A trigger validates the transition and updates `shipment_status`, `shipped_at` and `delivered_at` atomically. Direct status or timestamp writes are rejected.
- Carrier, tracking reference/URL, estimated delivery and notes are editable. Each edit appends a NOTE event plus an audit entry whose `before_data` and `after_data` include notes (explicit nulls on add or clear).

| Current | Allowed next |
| --- | --- |
| PENDING | SHIPPED, CANCELLED |
| SHIPPED | IN_TRANSIT, DELIVERED, EXCEPTION, RETURNED, CANCELLED |
| IN_TRANSIT | IN_TRANSIT, DELIVERED, EXCEPTION, RETURNED |
| EXCEPTION | IN_TRANSIT, DELIVERED, RETURNED, CANCELLED, EXCEPTION |
| DELIVERED | RETURNED |
| RETURNED / CANCELLED | Terminal; NOTE events still allowed |

- Status events cannot precede `shipment.created_at` or the last status event; events exactly at `created_at` are valid. Historical NOTE events may predate creation and never change state. Ties are ordered by the generated `event_sequence`. `delivered_at` cannot precede `shipped_at`.
- A terminal status is corrected with a **new shipment plus a NOTE**, never by rewriting history.
- **Shipment status is independent of `orders.status`, `orders.delivered_at`, payout eligibility and the ledger.**
- Indexes cover tenant/order, carrier/tracking, status/estimated delivery, and event sequence/date.

### 4.8 Data limitations (Implemented boundaries)

- **PII:** free text, JSON import payloads, URLs and audit copies cannot be guaranteed PII-free by the database. Ingestion must allowlist fields and redact before writing.
- **Pre-guard history:** existing finalized or malformed history is not rewritten. Review any legacy or imported history before deploying.
- **Service validation still required:** draft polymorphic source references, notification references and audit entity references. `updated_at` maintenance, audit-log creation and actor attribution are also service responsibilities.

## 5. Application layer (Implemented 2026-11-25)

| Path | Responsibility |
| --- | --- |
| `src/server/config/env.ts` | Zod validation of `NODE_ENV`, `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`. `ConfigError` lists variable **names** only. `getConfig()` is called only by the composition root. |
| `src/instrumentation.ts` | Startup validation: a Node server refuses to start with invalid configuration. It is skipped during `next build`, so builds need no runtime secrets. |
| `src/server/container.ts` | Composition root (plain factories, no DI library): `createContainer(config)` wires `createDb` and `createAuth`. On Node there is one container per process, kept on `globalThis`. **The Workers adapter must build it per request** (§2.1; deployment milestone). |
| `src/server/db/` | `createDb` (postgres.js, `max: 5`, prepared statements on), `runInTransaction` (bounded whole-transaction retry on `40001`/`40P01`, 3 attempts, resolves after COMMIT), and `getPostgresErrorCode`. |
| `src/server/dal/` | **The only code that queries tenant data.** `tenantScope(db, tenant)` adds `account_id = tenant.accountId` to every SELECT, UPDATE and DELETE, sets it on every INSERT, and throws `TenantScopeViolationError` if a caller supplies `accountId`, `account_id`, `tenantId` or `ownerUserId`. Modules: `business-accounts` (tenant root), `account-settings`, `financial-accounts`, `audit-logs`. |
| `src/server/auth/` | Better Auth configuration (§8), session and tenant resolution, and page guards (§7.2). |
| `src/server/http/` | `sessionRoute`/`tenantRoute` wrappers, the same-origin check, strict JSON bodies (16 KiB cap), generic error mapping and `Cache-Control: private, no-store`. |
| `src/server/onboarding/`, `src/server/business/`, `src/server/api/` | The onboarding service, the business summary, and thin route handlers. |

- **API style (decision A16):**
  - Better Auth's own handler (`/api/auth/*`), used through its browser client, keeps Better Auth's built-in Origin/CSRF checks and rate limits. Direct server-side `auth.api` calls would bypass them, so they are used only for `getSession`.
  - The app's own endpoints are versioned Route Handlers: `POST /api/v1/onboarding` and `GET /api/v1/business`.
  - **No Server Actions**, so Better Auth's `nextCookies()` plugin is not used.
- **Errors:**
  - `23505` → 409; `23503`, `23514` and `P0001` → 422; anything else → 500. All carry generic messages.
  - drizzle-orm 0.45's `DrizzleQueryError` embeds the **SQL and its parameters** in `message`, so error messages are never returned or logged. Only the error name and SQLSTATE are logged.
- **Static guards:** ESLint `@typescript-eslint/no-restricted-imports` allows the schema, `drizzle-orm`, `postgres` and value imports of the database client only in `src/db`, `src/server/{db,dal,auth}` and `src/server/container.ts`. `tests/app/unit/static-guards.test.ts` enforces the same rule plus the T16–T18 checks.
- **Financial writes:** each runs in one transaction with a deterministic event key (e.g. `supplier_purchase:<id>:INITIAL`) via `runInTransaction`, and is acknowledged only after COMMIT.

### 5.1 Orders and supplier purchases (Implemented 2026-11-26, Phase 2a)

No schema change: migrations 0000–0009 and their hashes are untouched, and `drizzle-kit generate` reports no changes.

| Path | Responsibility |
| --- | --- |
| `src/lib/money.ts` | Exact money: scale-4 `bigint` (the scale of NUMERIC(19,4)); inputs have at most 2 decimals; never rounds, never uses floating point. Limit 999,999,999,999.99 |
| `src/lib/dates.ts` | Calendar date ⇄ instant in the business timezone (Intl only, DST-safe) |
| `src/lib/validation.ts` | PII screening (email, phone), URL and identifier patterns, shared by forms and the server |
| `src/server/dal/{suppliers,products,orders,order-items,supplier-purchases,supplier-purchase-items,journal,order-profit}.ts` | Tenant-scoped data access. Joins and row locks use `scope.executor` with `tenantEq()` on every table, only inside the DAL |
| `src/server/{suppliers,products,orders,purchases}/service.ts` | Business rules, strict Zod input schemas, transactions and audit entries |
| `src/server/orders/{status,profit}.ts` | The status transition table and the profit view |
| `src/server/ledger/{accounts,posting}.ts` | Account resolution, the purchase posting and its reversal, deterministic event keys |
| `src/server/api/*.ts`, `src/app/api/v1/**/route.ts` | Thin handlers and routes, wrapped by `tenantRoute` with validated route parameters |
| `src/app/app/**`, `src/components/**` | Pages (list, detail, create) and accessible client forms that call the JSON API |

**API (all `private, no-store`, tenant from the session only, same-origin required for writes):**

| Method and path | Result |
| --- | --- |
| `GET`, `POST /api/v1/suppliers`; `GET`, `POST /api/v1/products` | List (`?limit=1..100&offset=`), create (201) |
| `GET`, `POST /api/v1/orders` | List with profit per order; create with items (201); duplicate Etsy ID is 409 naming `etsyOrderId` |
| `GET`, `PATCH /api/v1/orders/:orderId` | Detail (items, locked flags, purchases, profit, allowed next statuses); edit header and, while unlocked, items |
| `POST /api/v1/orders/:orderId/status` | One approved transition (A26); a repeat is a no-op |
| `GET`, `POST /api/v1/purchases`; `GET`, `PATCH /api/v1/purchases/:purchaseId` | List; create a DRAFT (posts nothing); detail (with `canConfirm` and `confirmBlockedReason`); edit a draft only. Create and edit reject a cancelled order's items: 422 `ORDER_CANCELLED` naming `lines.N.orderItemId` (A35) |
| `POST …/confirm`, `…/cancel`, `…/reverse` | Confirm (A25), cancel a draft, reverse with a required reason |

Errors are generic and name fields only. Unknown, malformed and other-tenant IDs all answer 404 `NOT_FOUND`; references to another tenant's product, supplier, order item or replaced purchase answer exactly like unknown ones (422).

**Confirmation algorithm (one transaction, whole-transaction retry on `40001`/`40P01`, resolves after COMMIT):**
1. Lock the purchase row `FOR UPDATE`. If it is already confirmed, return the existing posting (`alreadyConfirmed: true`) and write nothing.
2. Require status DRAFT, a purchase date, the business currency, at least one line, line currencies equal to the purchase currency, stored total equal to the exact sum of the lines, and a total above zero. Then lock the distinct orders of the lines in ID order (`FOR UPDATE`) **before any write**, and refuse with 409 `ORDER_CANCELLED` if any of them is cancelled (A35).
3. Resolve the single active `SUPPLIER_COST` account in the currency (none or several fails closed) and the Supplier Payable account.
4. Set CONFIRMED with `confirmed_at`; insert a DRAFT journal entry (key `supplier_purchase:<id>:INITIAL`, dated at the purchase date) with the two lines; finalize it.
5. Move each affected `NEW` order (already locked in step 2) to `SUPPLIER_ORDERED`, in ID order; write audit entries.
6. At COMMIT the database re-validates balance, the posting rules and that the confirmation and its journal commit together. Any failure rolls everything back.

**Reversal:** lock the purchase; require it to be confirmed; call `reverse_journal_entry` with the key `supplier_purchase:<id>:REVERSAL` (exact opposite lines; a retry returns the existing reversal); audit the reason. The original entry, the purchase row and its lines are never edited.

**Profit query** (`dal/order-profit.ts`): one tenant-constrained aggregate. Confirmed cost counts lines of purchases with status CONFIRMED, PARTIALLY_REFUNDED or REFUNDED that have **no finalized reversal**; draft lines are summed separately and never counted. Confirmed cost stays **gross**. Supplier refunds are not subtracted in this query: joining them onto purchase lines would fan out. They are added by the separate `supplierRefundSummaryByOrder` (§5.4). **Revenue** is the recorded net payable, or **zero for a CANCELLED order** (`orders/profit.ts`; the response keeps `netPayable` as recorded and adds `revenue` and `revenueExcluded`). Confirmed costs of a cancelled order keep counting, so it shows a loss; nothing is reversed automatically (A35). A supplier refund on that order reduces the loss. **Phase 2b Slice 1 extends this view with order expenses and renames the result `directProfitBeforeRefunds`; see §5.2. Slice 2 subtracts customer refunds (§5.3). Slice 3 adds supplier refunds (§5.4).**

**Known limits:**
- Purchases are created for one order at a time in the UI (the API accepts lines on several orders); order editing and draft-purchase editing have an API but no form yet; an order item referenced by any purchase line, including a cancelled draft, stays locked.
- "No new purchase on a cancelled order" and "no confirmation of a draft that covers one" are enforced by the **application** (A35), not by the database. A writer that bypasses the service (raw SQL) could still do it. Enforcing it in the database needs a trigger, which is a new migration and is not approved.
- There is **no application-level rate limiting on `/api/v1/*`**: Better Auth rate-limits only its own endpoints (T19). Rely on host-level limits at deployment, which are unverified.
- Creating a purchase checks its order items before inserting. If another request replaces those items in between, the foreign keys still prevent a dangling line and the loser receives a generic 422. There is no pre-check lock.
- Double submission of "create purchase" creates two drafts (the UI disables the button while pending); there is no natural key unless a supplier reference is given.

### 5.2 Expenses (Implemented 2026-11-26, Phase 2b Slice 1)

No schema change: migrations 0000-0009 and their hashes are untouched, and no migration 0010 exists. The frozen schema already provides `expenses`, `expense_categories`, the DIRECT/SHARED consistency check, the posted-source immutability trigger, the expense posting rule (§4.3) and the exact-opposite reversal function.

| Path | Responsibility |
| --- | --- |
| `src/lib/expenses.ts` | Client-safe category vocabulary: the six fixed types with their PRD §3.7 names, the reserved `PAYONEER_FEE` type and the form's label list |
| `src/server/dal/{expenses,expense-categories}.ts` | Tenant-scoped data access. Row lock, list/detail with the derived reversed flag and posting date, and the **separate** per-order expense aggregate. `journal.ts` gains the sibling `expenseIsReversedSql` (the purchase predicate is untouched) |
| `src/server/expenses/{categories,service}.ts` | The category allowlist and lazy `ensureExpenseCategory`; schemas, views and create, list, get, confirm, void and reverse |
| `src/server/ledger/{accounts,posting}.ts` | `resolveExpenseAccount`, the sibling `ensureExpensesPayableAccount`, the expense posting and its reversal, event-key constants |
| `src/server/api/expenses.ts`, `src/app/api/v1/expenses/**/route.ts` | Thin handlers and six routes |
| `src/app/app/expenses/**`, `src/components/expenses/*` | List, new and detail pages; form and action components; the order page lists its expenses |

**API (all `private, no-store`, tenant from the session only, same-origin required for writes; unknown, malformed and other-tenant IDs answer 404):**

| Method and path | Result |
| --- | --- |
| `GET`, `POST /api/v1/expenses` | List (`?limit&offset`, newest first); create a DRAFT (201, posts nothing) |
| `GET /api/v1/expenses/:expenseId` | `{expense, canConfirm, canVoid, canReverse}` |
| `POST .../confirm` | 200 `{...detail, alreadyConfirmed}` |
| `POST .../void` | 200; a repeat is a no-op |
| `POST .../reverse` `{reason}` | 200 `{...detail, alreadyReversed}`; the reason is trimmed, 1-500 characters and PII-screened |
| `GET /api/v1/orders/:orderId` | Gains `expenses: [{expenseId, categoryName, expenseDate, amount, effectiveStatus}]` and the new profit fields |

Create body: `expenseType` (`DIRECT` or `SHARED`), `orderId` (required for DIRECT, forbidden for SHARED), `categoryType` (one of the six fixed types), `amount` (string above zero, at most 2 decimals), `currency` (optional, the business currency), `expenseDate` (calendar date in the business timezone), `description`, `sourceReference` (optional). The tenant is never read from the body.

**Errors:** 400 `INVALID_REQUEST` naming fields. 422: `ORDER_NOT_FOUND` (an unknown, foreign or missing order, indistinguishable), `ORDER_NOT_ALLOWED` (service-level only: a shared expense must not carry an order; the API schema answers 400 first), `PAYONEER_FEE_NOT_ALLOWED`, `CATEGORY_NOT_USABLE`, `CURRENCY_NOT_SUPPORTED`, `CURRENCY_MISMATCH`, `EXPENSE_AMOUNT_REQUIRED`, `LEDGER_ACCOUNT_UNAVAILABLE`. 409: `EXPENSE_NOT_CONFIRMABLE`, `EXPENSE_NOT_VOIDABLE`, `EXPENSE_NOT_CONFIRMED`, `EXPENSE_HAS_NO_POSTING`, and `CONFLICT` on a key collision. There is no cancelled-order error for expenses (A38).

**Categories (A37).** `expense_categories.category_type` is free text in the frozen schema, so the vocabulary is enforced in the application like the marketplace (A32). Each business gets a category row **lazily**, by fixed type, inside `createExpense` after the order lock and before the expense insert: insert-if-absent on the `(account_id, name)` unique index, re-select by exact name, type and active flag, fail closed on a type mismatch, an inactive row or ambiguity, and write a CREATE audit entry (`expense_category`, with a reason). No category is seeded at onboarding and there is no category API or page. The reserved `PAYONEER_FEE` type answers 422 `PAYONEER_FEE_NOT_ALLOWED` at create; confirmation **re-reads** the stored category type against the six-type allowlist and fails closed with `CATEGORY_NOT_USABLE` (so a row retyped outside the application, or an unknown type, can never post). The decision uses only the type, never the editable name or the description.

**Expenses Payable (A36).** A LIABILITY account named `Expenses Payable` with the existing `UNCLASSIFIED` role in the business currency. It is found by exact name, type and currency among active accounts and created lazily, once and audited (`expenses_payable_backfill`), inside the first confirmation (insert-if-absent on the unique name/currency index, then re-select). A same-named account of another type, an inactive one or two matches fail closed with 422 `LEDGER_ACCOUNT_UNAVAILABLE`; accounts are never renamed or retyped. The debit account is the single active `DIRECT_EXPENSE` or `SHARED_EXPENSE` account in the currency (none or several fails closed). It is not part of the starter chart.

**Confirmation algorithm (one transaction, whole-transaction retry on `40001`/`40P01`, resolves after COMMIT):**
1. Lock the expense row `FOR UPDATE`. A missing one is 404. If it is already CONFIRMED (reversed or not), return the existing posting (`alreadyConfirmed: true`) and write nothing; any other non-DRAFT status is 409 `EXPENSE_NOT_CONFIRMABLE`.
2. Require an amount above zero, the business currency, and a usable category (re-read, six-type allowlist).
3. DIRECT only: lock the order (`FOR UPDATE`) **before any write** and check its currency. There is no status check: a cancelled order is valid (A38).
4. Resolve the expense account and ensure Expenses Payable.
5. `UPDATE` the expense to CONFIRMED, then insert the DRAFT journal entry (key `expense:<id>:INITIAL`, dated at `expense_date`, fixed description) with its two lines and finalize it. **The update must come before the finalize:** the posted-source guard ignores DRAFT journals, so a later update would be rejected. The confirmation date is derived from the INITIAL entry's `finalized_at` (the table has no `confirmed_at`).
6. Write the CONFIRM audit entry. At COMMIT the database re-validates balance, the posting rule (status CONFIRMED, role-correct debit, amount equal to the expense) and `validate_expenses`; any failure rolls back everything, including a lazily created account.

**Void:** only a DRAFT can be voided (a CONFIRMED expense answers 409 `EXPENSE_NOT_VOIDABLE`); nothing is posted; a repeat is a no-op. **Reversal:** lock the expense; require it to be CONFIRMED; call `reverse_journal_entry` with the key `expense:<id>:REVERSAL`; audit the reason. The stored status stays CONFIRMED and the effective state is REVERSED, derived from the ledger. A repeat returns `alreadyReversed`.

**Lock order (A35 extended, A38):** expense row, then the order row (`lockOrdersForUpdate`), then the first write. The first write is whichever comes first of: the lazy Expenses Payable insert (`a_lock_financial_accounts` takes the tenant lock), the expense status update or insert (`a_lock_expenses`), or the journal insert. The category insert (and any audit insert) also counts as a first write, although `expense_categories` and `audit_logs` have no lock trigger: their foreign key to `business_accounts` takes a `FOR KEY SHARE` lock on the tenant row, which conflicts with the `FOR UPDATE` tenant lock that every financial writer takes (measured: after an INSERT into `expense_categories` another connection's `SELECT ... FOR UPDATE NOWAIT` on the tenant row is refused with 55P03, and it succeeds again after rollback). A creation that inserted its category before locking the order would therefore hold a tenant key-share lock while waiting for the order row that an order cancellation holds while waiting for the tenant lock: a real deadlock, reproduced by mutation. So `confirmExpense` locks the order **before resolving and ensuring the accounts**, and `createExpense` (DIRECT) locks the order **before the category and expense inserts**. `voidExpense` and `reverseExpense` do not depend on the order. Fresh-tenant lock tests and a fresh-tenant confirm, create and cancel race guard the lazy paths: while the operation waits on a held order row (proven through `pg_blocking_pids`), the test asserts that the tenant lock is free and, through `pg_locks`, that the waiting backend holds no `RowExclusiveLock` on any table it would write (a row count from another connection cannot show that, because uncommitted rows are invisible to it). No path locks an order after a write, so no cycle exists with order cancellation, order edits or purchase confirmation.

**Profit (`dal/order-profit.ts` and `orders/profit.ts`). Slice 1 shape, superseded by Slice 2 (§5.3, A40): `directProfitBeforeRefunds` and `includesRefunds` were replaced by `directProfit` and four flags; the expense rules below still apply.** The Slice 1 view fields were `netPayable`, `revenue`, `revenueExcluded`, `confirmedSupplierCosts`, `draftSupplierCosts`, `confirmedDirectExpenses`, `draftDirectExpenses`, `directProfitBeforeRefunds` = `revenue - confirmedSupplierCosts - confirmedDirectExpenses`, `includesExpenses: true` and `includesRefunds: false`. The expense aggregate is a **separate** DAL query (never joined into `costSummaryByOrder`, so one order with several items, purchase lines and expenses cannot fan out), constrains every table with `tenantEq`, and counts an expense only when it is CONFIRMED **and** has a FINALIZED INITIAL `expense` journal entry **and** no finalized reversal. Drafts are summed separately and never counted. SHARED expenses are never included. A cancelled order's revenue is 0 and its DIRECT expenses still count.

**Known limits:**
- **Application-only rules.** The database does not pair a CONFIRMED expense with its journal, does not block VOIDED to CONFIRMED, does not validate `category_type`, and does not check that an expense's currency equals its order's. A writer that bypasses the service (raw SQL) could violate these. Enforcing them needs a migration, which is not approved.
- **Naming.** A fixed type is never chosen from a name or description, but nothing stops a user from typing "Payoneer fee" in a description; the Phase 3 duplicate review should flag manual expenses that look like Payoneer fees.
- **No draft editing** (void and re-enter), no custom categories, no allocation, no business-profit report.
- **No `order_id` index** on `expenses`: the per-order aggregate scans the tenant's DIRECT expenses. Measure before production.
- A reversed SHARED expense keeps status CONFIRMED, so the future allocation slice must exclude reversed expenses itself (use `expenseIsReversedSql`).
- Etsy Ads and other costs Etsy deducts from a payout: Phase 3 must settle Expenses Payable (D14) and never post the expense again.
- Double submission of "create expense" creates two drafts. The UI guard is React state only: a real double click made one draft, three synchronous programmatic clicks made three.
- Amounts with surrounding whitespace are trimmed by the shared `parseMoneyInput` and accepted.
- **`audit_logs` has no immutability trigger** in the frozen baseline schema: an UPDATE of audit rows is not refused (QA ran one in the disposable database). Pre-existing and outside this slice; closing it needs a forward migration, which is an owner decision.
- UX limits shared with the Phase 2a action panels: the confirm, void and reverse panels do not move focus or close on Escape, fields carry no `aria-invalid`, and the cancelled-order notice is on the order page and the new-expense form but not on a draft expense's own detail page. After a 409 conflict the open panel is closed and the page is refreshed to the real state; the error alert stays visible only while an action remains (for example Reverse after a void click on an expense confirmed elsewhere) and disappears when the refreshed state offers none. A confirm that loses to a void ends quietly on the VOIDED state with no message. Two reverses racing are not a conflict: the loser gets 200 `alreadyReversed`, so the reason it typed is silently discarded.
- The shared `Pager` (Phase 2a, used by five list pages) shows ranges such as "1000-29 of 29" and the list pages show their empty-state text when `?offset=` is beyond the total. Pre-existing, not changed here.

### 5.3 Customer refunds (Implemented 2026-11-28, Phase 2b Slice 2)

No schema change: migrations 0000-0009 and their hashes are untouched, and no migration 0010 exists. The frozen schema already provides the `refunds` table (amount above zero, currency equal to the order's through the composite FK, no status or `updated_at`), the posted-source immutability trigger, the refund posting rule (§4.3), the REFUND/INCOME role check and the exact-opposite reversal function. Decisions: A34 (D5 = A), A39 and A40.

| Path | Responsibility |
| --- | --- |
| `src/lib/refunds.ts` | Client-safe vocabulary: the three labels, the reversal-reason limit, the acknowledgement codes and request-field names, and the pure `exceedsNetPayable` check (shared by the form and the server) |
| `src/server/dal/refunds.ts` | Tenant-scoped data access: `insertRefund`, the row lock, detail and per-order list with the derived state, `findDuplicateRefund`, `earliestUnreversedRefundDate`. `journal.ts` gains the siblings `refundIsReversedSql` and `refundIsPostedSql`; `order-profit.ts` gains the **separate** `refundSummaryByOrder` |
| `src/server/ledger/{accounts,posting}.ts` | `ensureEtsyRefundsAccount` (by role), `ensureRefundsPayableAccount` (by exact name, type and currency), `postRefund`, the reversal and the event keys. The existing ensure and post functions are untouched |
| `src/server/refunds/service.ts`, `src/server/api/refunds.ts`, `src/app/api/v1/refunds/**/route.ts` | Schemas, create, get and reverse with their `...InTransaction` variants; thin handlers and three routes |
| `src/app/app/orders/[orderId]/refunds/new`, `src/app/app/refunds/[refundId]`, `src/components/refunds/*` | The record-refund page and form, the refund detail page and the reverse panel. There is **no list page and no navigation link**: refunds are reached from their order |
| `src/server/orders/{service,profit}.ts` | The order detail lists refunds, `canRecordRefund` and `cancelBlockedReason`, hides CANCELLED while unreversed refunds exist; `changeOrderStatus` and `updateOrderDetails` enforce the exclusion and the date rule; the profit view (A40) |

**API (all `private, no-store`, tenant from the session only, same-origin required for writes; unknown, malformed and other-tenant IDs answer 404):**

| Method and path | Result |
| --- | --- |
| `POST /api/v1/refunds` | 201 `{refund, canReverse, exceedsNetPayable}`; the refund is posted in the same transaction |
| `GET /api/v1/refunds/:refundId` | 200 `{refund, canReverse}` |
| `POST /api/v1/refunds/:refundId/reverse` `{reason}` | 200 `{refund, canReverse, alreadyReversed}`; the reason is trimmed, 1-500 characters and PII-screened |
| `GET /api/v1/orders/:orderId` | Gains `refunds[]`, `canRecordRefund`, `cancelBlockedReason` and the new profit fields |
| `POST /api/v1/orders/:orderId/status` | CANCELLED can answer 409 `ORDER_HAS_REFUNDS` |
| `PATCH /api/v1/orders/:orderId` | Can answer 422 `ORDER_DATE_AFTER_REFUND` |

There is no list endpoint. Create body: `orderId`, `refundType` (`FULL`, `PARTIAL` or `OTHER`; a label only), `refundAmount` (a string above zero, at most 2 decimals), `currency` (optional, the business currency), `refundDate` (a calendar date in the business timezone), `notes` (optional, PII-screened, never copied to the audit trail or the ledger), `acknowledgeExceedsNetPayable` and `acknowledgePossibleDuplicate` (optional booleans). The tenant is never read from the body.

**Errors:** 400 `INVALID_REQUEST` naming fields. 422: `ORDER_NOT_FOUND` (an unknown, foreign or missing order, indistinguishable), `ORDER_CANCELLED`, `CURRENCY_NOT_SUPPORTED`, `CURRENCY_MISMATCH`, `REFUND_AMOUNT_REQUIRED`, `REFUND_BEFORE_ORDER`, `ORDER_DATE_AFTER_REFUND`, `LEDGER_ACCOUNT_UNAVAILABLE`. 409: `POSSIBLE_DUPLICATE_REFUND`, `REFUND_EXCEEDS_NET_PAYABLE` (both carry the acknowledgement field names in `fields`, fixed messages without amounts; every missing acknowledgement is reported in one response, the duplicate first), `ORDER_HAS_REFUNDS`, `REFUND_HAS_NO_POSTING` and `CONFLICT` on a key collision.

**Create algorithm (one transaction, whole-transaction retry on `40001`/`40P01`, resolves after COMMIT; every 409 and every 422 except `LEDGER_ACCOUNT_UNAVAILABLE` is raised before the first write, and that one rolls back the lazily created accounts):**
1. Read the business context; check the currency and that the amount is above zero (reads only).
2. **Lock the order row (`lockOrdersForUpdate`), before any write.** A missing order is 422.
3. Refuse a CANCELLED order, a currency mismatch and a date before the order's date (all 422).
4. Read the order's unreversed refund total (`refundSummaryByOrder`) and look for a duplicate. Refuse an unacknowledged duplicate or excess with 409. Nothing has been written yet.
5. Ensure Etsy Refunds and Etsy Refunds Payable (the first writes for an earlier business).
6. Insert the refund, insert the DRAFT journal entry (key `refund:<id>:INITIAL`, dated at the refund date, fixed description) with its two lines, and finalize it. **The refund row is never updated.**
7. Write the CREATE audit entry. At COMMIT the database re-validates balance and the posting rule; any failure rolls back everything, including lazily created accounts.

**Audit (`entity_type 'refund'`; notes are never copied).** CREATE `after_data`: `orderId`, `refundType`, `refundAmount`, `currency`, `refundDate` (the calendar date), `journalEntryId`, `netPayable`, `unreversedRefundsBefore`, `cumulativeRefunds`, `exceedsNetPayable`, `acknowledgedExceedsNetPayable`, `possibleDuplicateOf` (the earlier refund's ID or null) and `acknowledgedPossibleDuplicate`. REVERSE: `before_data {journalEntryId}`, `after_data {reversalEntryId, reason}`, written only when a reversal was posted. Lazy accounts get `financial_account` CREATE rows with their reason. Refused operations write nothing.

**Reversal.** Lock the refund row (`FOR UPDATE`; no trigger fires), then the order row, then find the INITIAL posting (none is 409 `REFUND_HAS_NO_POSTING`), then call `reverse_journal_entry` with the key `refund:<id>:REVERSAL` (dated now) and audit it. A repeat returns `alreadyReversed` and writes nothing. The refund row and the original entry are never touched; a correction is a reversal plus a new refund.

**Lock order (A35 extended, A40):** refund row (reverse only), then the order row, then the first write. The first write is whichever comes first of: the lazy Etsy Refunds or Etsy Refunds Payable insert (`a_lock_financial_accounts` takes the tenant lock), the refund insert (`a_lock_refunds`), the journal insert, or any audit insert (its foreign key takes a `FOR KEY SHARE` lock on the tenant row, which conflicts with the tenant lock every financial writer takes; see §5.2). No path locks an order after a write. Nothing locks an order and then an existing refund (the commit-time validator locks only the transaction's own new refund). Cancellation, order edits and refund creation or reversal therefore serialize on the order row, which makes the cumulative acknowledgement, the duplicate review and the cancellation check exact rather than conservative. Lock tests prove "not written yet" with `pg_locks`, never with row counts from another connection: on an established tenant, a brand-new tenant and a legacy tenant (no REFUND account), for create, reverse and cancel, plus deterministic refund-first, cancel-first, reverse-first, duplicate-first and exceeds-first orderings and parallel races with the deadlock counter checked.

**Profit (`dal/order-profit.ts`, `orders/profit.ts`).** `refundSummaryByOrder` is a separate tenant-constrained query (never joined into the cost or expense aggregates) that counts a refund only when it has a FINALIZED INITIAL `refund` entry and no finalized reversal. Slice 3 adds `supplierRefunds` and sets `includesSupplierRefunds` (§5.4). UI label: "Direct profit so far", with "Refund adjustments and non-refundable fees are not included yet."

**Known limits:**
- **Application-only rules.** The database does not pair a refund with its journal (a raw row without one shows NOT_POSTED, is never counted and cannot be reversed), does not exclude a refund on a CANCELLED order or a cancellation with refunds, and accepts any ASSET or LIABILITY credit for a refund. A writer that bypasses the service (raw SQL) could violate these. The SQL audit checks the first two. Enforcing them needs a migration, which is not approved.
- **The acknowledgement is a boolean**, not bound to the figures the user saw. The UI clears it whenever the amount or date changes and shows the net payable, the recorded total and the new total beside it; the audit entry stores the figures the server computed.
- **Duplicate heuristic.** Only the same order, amount and refund date match; a retry with a different date is not caught. Two refunds that are really separate need the acknowledgement. A reversed refund never matches.
- **Net payable edited below the refunds** is not blocked and needs no acknowledgement (default pending owner objection); the order shows the `refundsExceedNetPayable` notice.
- **An inactive REFUND account with a name other than "Etsy Refunds" is skipped** and a new active Etsy Refunds is created and audited (A34: find by role, else create); only an inactive account named "Etsy Refunds" blocks the insert and fails closed.
- **Negative profit is shown with an ASCII hyphen** while deduction rows use the Unicode minus (pre-existing display shared with the other order figures; not changed).
- **Future refund dates are allowed, and a reversal is dated when it is posted**, so a reversal can precede its original in date order.
- **Return postage and other costs caused by a refund** are order expenses; entering both the refund and such an expense for the same cost double counts it. The form says so; nothing detects it.
- **Customer refunds and supplier refunds are separate events** (Slice 3, D13, A41): a customer refund never reduces a supplier cost, and the two are never netted. Supplier refunds are implemented in §5.4.
- **Phase 3 (D15).** Etsy Refunds Payable stays open until a payout or Etsy balance deduction settles it, and until orders post (D8) the ledger holds contra-revenue without revenue. Reports must use `refundIsReversedSql` together with `refundIsPostedSql`.
- **`audit_logs` has no immutability trigger** (pre-existing, see §5.2), and the double-submit guard in the UI is React state only; the duplicate review is the server-side defence.
- **UX limits shared with the other action panels:** the reverse panel does not move focus or close on Escape, and fields carry no `aria-invalid`. No list page or navigation link exists for refunds. UI behaviour was not browser-tested (see STATUS.md).

### 5.4 Supplier refunds (Implemented 2026-11-29, Phase 2b Slice 3)

No schema change: migrations 0000–0009 and their hashes are untouched, and no migration 0010 exists. The frozen schema already provides `supplier_refunds` (amount above zero, currency equal to the purchase through the composite FK, no status and no `updated_at`, unique reference per purchase with NULLS DISTINCT), the posted-source immutability trigger, the supplier-refund posting rule (§4.3) and the exact-opposite reversal function. Decisions: A41 and A42. D13 is resolved. D16 (settlement of Supplier Refunds Receivable) is open and proposed.

**Paths.** `POST /api/v1/supplier-refunds`, `GET /api/v1/supplier-refunds/:supplierRefundId`, `POST …/reverse`. No list route and no navigation link. Purchase list and detail return `supplierRefunded` and a derived `effectiveStatus`. Purchase detail also returns `refundableAmount`, `supplierRefunds`, `canRecordSupplierRefund`, `supplierRefundBlockedReason` and `reverseBlockedReason`. Order list and detail return `profit.supplierRefunds`. The orders list does not gain a column; the profit figure and the copy change. Pages: record (`/app/purchases/[purchaseId]/refunds/new`) and detail (`/app/supplier-refunds/[supplierRefundId]`).

**Errors.** 400 `INVALID_REQUEST` (forged tenant keys included). 404 for an unknown or another tenant's refund, identical bodies. A foreign `purchaseId` is 422 `PURCHASE_NOT_FOUND`, identical to an unknown purchase. 422 `SUPPLIER_REFUND_AMOUNT_REQUIRED`, `CURRENCY_NOT_SUPPORTED`, `CURRENCY_MISMATCH`, `PURCHASE_NOT_CONFIRMED` (422 here; the same code is 409 on purchase reversal), `PURCHASE_REVERSED`, `PURCHASE_COVERS_SEVERAL_ORDERS`, `SUPPLIER_REFUND_BEFORE_PURCHASE`, `SUPPLIER_REFUNDS_EXCEED_PURCHASE`, `LEDGER_ACCOUNT_UNAVAILABLE`. 409 `DUPLICATE_SUPPLIER_REFUND_REFERENCE`, `POSSIBLE_DUPLICATE_SUPPLIER_REFUND`, `SUPPLIER_REFUND_HAS_NO_POSTING`, `PURCHASE_HAS_SUPPLIER_REFUNDS`. Messages are fixed and carry no amounts. Every 409 and every 422 except `LEDGER_ACCOUNT_UNAVAILABLE` is raised before the first write; that one rolls back the receivable insert.

**Create (`createSupplierRefund`).** One transaction. Resolve currency and require a positive amount. Lock the purchase. Refuse unless it is confirmed, has a finalized INITIAL posting, is not reversed, matches the purchase currency, and covers exactly one order. Lock that order (a cancelled order is valid). Refuse a refund date before the purchase's calendar date in the business timezone. Refuse a repeated reference (any row, reversed or not) and a total that would pass the purchase total. Refuse an unacknowledged same-amount, same-date duplicate among posted, unreversed refunds. Resolve Supplier Costs (read), then ensure Supplier Refunds Receivable in the **purchase currency** (the first possible write). Insert the refund, post it (the row is never updated), and write the CREATE audit. The 23505 on `supplier_refund_reference_uq` is mapped to the same 409 outside the transaction; the pre-check is what a concurrent duplicate hits.

**Reverse (`reverseSupplierRefund`).** Lock the refund row, then the purchase, then the purchase's order rows, then reverse. A missing or non-finalized posting is 409 `SUPPLIER_REFUND_HAS_NO_POSTING`. A repeat returns `alreadyReversed` and writes no audit. Allowed whatever the order or purchase state is.

**Purchase reversal.** After the purchase lock, `PURCHASE_NOT_CONFIRMED`, and `PURCHASE_HAS_NO_POSTING`: if a finalized reversal already exists, return `alreadyReversed`. Then, if the unreversed supplier-refund total is above zero, 409 `PURCHASE_HAS_SUPPLIER_REFUNDS` and write nothing. Then reverse and audit. The purchase row is not updated.

**Audit (`entity_type 'supplier_refund'`; notes and the supplier reference are never copied).** CREATE `after_data`: `purchaseId`, `orderId`, `refundAmount`, `currency`, `refundDate` (the calendar date), `journalEntryId`, `purchaseTotal`, `unreversedRefundsBefore`, `cumulativeRefunds`, `possibleDuplicateOf`, `acknowledgedPossibleDuplicate`. REVERSE: `before_data {journalEntryId}`, `after_data {reversalEntryId, reason}`, written only when a reversal was posted. The receivable's audit reason is `supplier_refunds_receivable_backfill`. Refused operations write nothing.

**Lock order (A35 extended, A42):** supplier refund row (reverse only) → purchase row → order row → first write. Every INSERT or UPDATE is a write, including the lazy receivable and its audit row. Nothing locks an order and then a purchase, and nothing locks a purchase and then an existing supplier refund (the cap and the duplicate checks only read; the deferred validator locks only the new row). The order is acyclic: {supplier refund, customer refund, expense} < purchase < order < tenant. Lock tests prove "not written yet" with `pg_locks` on an established tenant and a fresh tenant (the legacy-tenant variant does not apply: the receivable is lazy for every business). Counts are asserted only after COMMIT or ROLLBACK.

**Profit.** `supplierRefundSummaryByOrder` groups purchase lines by purchase, keeps a purchase only when `count(DISTINCT order_id) = 1`, then sums posted, unreversed refunds for the requested orders. That shape does not fan out when a purchase has several lines on one order, and a raw multi-order refund is counted on no order. It does not read the purchase status. `confirmedSupplierCosts` stays gross. `directProfit = revenue − customerRefunds − confirmedSupplierCosts + supplierRefunds − confirmedDirectExpenses`. `includesSupplierRefunds` is true.

**Known limits:**
- **Name-based payable lookups do not check the role.** Supplier Payable, Expenses Payable and Etsy Refunds Payable are still found by name, type and currency only, so an active account with that name and type and another role would be used. Supplier Refunds Receivable now requires `accountRole === 'UNCLASSIFIED'` and otherwise fails closed with 422 `LEDGER_ACCOUNT_UNAVAILABLE` and writes nothing (QA-S3-01, fixed in the follow-up round; tested for PAYONEER and BANK). Reaching any of these states needs a database write outside the application.
- **Application-only rules.** The database does not cap a refund, does not require a single order, does not refuse a refund of a reversed purchase, and accepts any ASSET debit. A writer that bypasses the service (raw SQL) could violate these. Enforcing them needs a migration, which is not approved.
- **The acknowledgement is a boolean**, not bound to the figures the user saw. The UI clears it when the amount, the date or the reference changes. Two refunds with different references still need it when the amount and date match.
- **A reversed refund keeps its reference occupied.** A correction needs a blank or new reference.
- **Future refund dates are allowed, and a reversal is dated when it is posted**, so a reversal can precede its original in date order.
- **Multi-order purchases cannot take a supplier refund** until an owner approves per-line allocation (that would be a migration).
- **D16 is approved and not implemented.** The receipt is an OTHER Payoneer transaction: debit Payoneer, credit Supplier Refunds Receivable, never a DEPOSIT and never a credit to Supplier Costs (A47). Caps and links are proposed (A53), not approved.
- **`audit_logs` has no immutability trigger** (pre-existing). The double-submit guard is React state only.
- **Skipped nits, still open.** The supplier-refund profit aggregate groups every purchase of the tenant before it filters to the requested orders (N4). A confirmed zero-total purchase, which has no journal, answers `PURCHASE_NOT_CONFIRMED` (N5). The supplier-refund Back control stays enabled while a reversal is pending (N6).
- **UX limits shared with the other action panels:** the reverse panel does not move focus or close on Escape, and fields carry no `aria-invalid`. UI behaviour was not browser-tested (see STATUS.md).

### 5.5 Payout eligibility and expected batches (Implemented 2026-12-07, Phase 3 S2)

**Zero ledger postings.** S2 computes payout eligibility and builds or reschedules expected payout batches on demand (D21) without posting to `journal_entries` or `journal_lines`. Order delivery, refund, purchase, expense and settings services do not write `payout_eligibility`, `payout_batches` or `payout_batch_items` (P7, enforced by static guard).

**Schedule and Missing badge (`src/lib/payouts.ts`, `src/server/payouts/schedule.ts`).**
- `computePayoutSchedule(deliveredAt, delayDays, payoutWeekday, timeZone)` converts `deliveredAt` to a local calendar date in `business_accounts.timezone`, adds `delayDays` (`0..365`), and advances to the first matching `payoutWeekday` **on or after** `eligibilityDate` (D18, D20). Both the evaluator and the SQL/service freeze-freshness check (`verifyLockedPayoutItemSchedule`, `payoutItemScheduleMatchesSql`, P2 / RF-7) share this exact computation.
- `eligibilityInstantForOrder` clamps the stored `eligibility_date` instant to `>= delivered_at` so non-midnight deliveries with `delayDays = 0` satisfy `payout_eligibility_dates_chk` while preserving the local calendar date.
- `isBatchMissing` flags an `EXPECTED` batch with zero allocations as **Missing** only when `today > addCalendarDays(expectedPayoutDate, 7)` in the business timezone — day 7 is still inside the grace period and day 8 is Missing (D18).

**Zero-net and zero-expected exclusions (Q4a, Q4b).**
- Delivered orders with `net_payable_amount = 0.00` create **no** `payout_eligibility` row and **no** `payout_batch_items` row; the evaluator records a single idempotent audit entry (`entity_type = 'payout_eligibility'`, `entity_id = order.id`, `action = 'PAYOUT_EXCLUDED_ZERO_NET'`).
- Expected item amount is `max(0, net_payable_amount − unreversed posted customer refunds)` (D19). Unfrozen orders with `expected_amount = 0.00` stay `ELIGIBLE` (or `ON_HOLD`) in `payout_eligibility` with no batch item (or have an unfrozen item deleted); if refund reversals make `expected_amount > 0` again while no freeze evidence exists, a subsequent evaluation restores the batch item.

**Freeze detection (P1, Q9; `src/server/payouts/freeze.ts`).**
- An item is frozen if **any** of three tenant-scoped evidence sources exists: (a) an `audit_logs` row with `(entity_type = 'payout_batch_item', action = 'FREEZE', entity_id = item.id)`, (b) any `etsy_payout_allocations` row for `item.id` (queried via tenant-scoped SQL in `src/server/dal/payout-batches.ts` so `etsyPayoutAllocations` remains unexposed until S4), or (c) any finalized unreversed settlement `journal_entries` row carrying `:I:<itemId>` in `source_event_key`.
- Freeze evidence **fails closed**: duplicate markers, a malformed marker payload, or allocation/settlement evidence without a valid marker return `{ frozen: true, markerValid: false }`, blocking evaluator mutation and `ON_HOLD` placement.

**Lock order, chunked evaluation and restart protocol (P6, P11, P12; `src/server/payouts/service.ts`).**
- Evaluator chunk transaction (`EVALUATION_CHUNK_SIZE = 10`, `MAX_EVALUATION_RESTARTS = 3`, `EVALUATION_RUN_STALE_AFTER_MINUTES = 15`):
  1. `R0b`: `lockPayoutSettingsForShare` (`account_settings FOR SHARE` in `setting_key` order) — concurrent `PATCH /api/v1/settings/payouts` (`R0a FOR UPDATE`) serializes cleanly against active chunks without blocking concurrent readers.
  2. `R5`: `lockOrdersForUpdate` + `lockPayoutEligibilityForUpdate` in ascending `order.id` order.
  3. `R7`: pre-collect existing source batches and candidate destination batches (`insertPayoutBatchIfAbsent`, `ON CONFLICT DO NOTHING` before taking R7 locks if a target date has no batch yet, or detect post-R9 and restart), then `lockPayoutBatchesForUpdate` ordered by `(expected_payout_date ASC, id ASC)`.
  4. `R8`: `lockPayoutBatchItemsForUpdate` ordered by `id ASC`.
  5. `R9`: `lockTenantForWrite` (`business_accounts FOR UPDATE`).
  6. Post-R9 verification: re-read the payout-settings version and destination batches; if settings changed or a newly needed destination batch was not in the locked R7 set, roll back and restart the chunk cleanly from R0b so R7 is never acquired after R9.
- Rescheduling an unfrozen item to a different batch updates `payout_batch_id` and `expected_amount` **in place** (`updatePayoutBatchItem`), preserving `payout_batch_items.id` across reschedules (including past-dated unfrozen batches per Q7b). Emptied `EXPECTED` batches with zero allocations transition to `CANCELLED` with `expected_total_amount = '0.0000'` (satisfying deferred `validate_financial_allocations()`), and a cancelled batch with zero allocations reopens to `EXPECTED` if items move back to its date.
- Run lifecycle audit markers (`entity_type = 'payout_evaluation_run'`): `RUN_STARTED` (committed before chunk 0), `RUN_PROGRESS` (inside each intermediate chunk transaction), `RUN_COMPLETED` (inside the final chunk transaction), and `RUN_INCOMPLETE` (committed after an exhausted/aborted chunk rolls back, followed by `EvaluationIncompleteError` / HTTP 409 `EVALUATION_INCOMPLETE` and the `/app/payouts` banner `"Evaluation incomplete: run again"`).

**Manual hold and release (Q7f, P15-style version token).**
- `POST /api/v1/payouts/orders/[orderId]/hold` and `/release` require `{ version, reason }`, screen `reason` for PII, and compare `payout_eligibility.evaluated_at` in SQL (`to_char(evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`; stale token → 409 `PAYOUT_HOLD_VERSION_CONFLICT`). Updates advance `evaluated_at` monotonically (`GREATEST(clock_timestamp(), evaluated_at + 1 microsecond)`).
- Lock order: `R5` (order + eligibility `FOR UPDATE`) → `R7` (current batch `FOR UPDATE`, hold only) → `R8` (batch items `FOR UPDATE`) → `R9` (`lockTenantForWrite`).
- Placing an already-frozen item `ON_HOLD` returns 409 `PAYOUT_ITEM_FROZEN` (Q7f) and writes nothing. Placing an unfrozen item `ON_HOLD` deletes its expected batch item, recomputes the batch total (cancelling the batch if empty), sets `ON_HOLD` with `hold_reason`, and writes an audit row. Releasing moves `ON_HOLD` to `ELIGIBLE` (if `now >= eligibility_date`) or `PENDING` with `hold_reason = null`; the next evaluation places an eligible released order into its expected batch.

**Accepted frozen-schema limits (owner-accepted 2026-12-07 as architectural technical debt):** U1, U2 and U5 (§10).

## 6. Imports, exports and notifications (System Architecture v1.1 §9–10)

- **Payoneer imports are CSV only in V1 (D27),** parsed in the browser and sent in chunks. Excel import of Payoneer statements is deferred. The product and order import wording is unchanged until Q7g is answered; Q7g is not a prerequisite of the Payoneer import. Upload → parse/validate → preview → duplicate detection → invalid-row report → confirm → record results. Use provider external IDs for duplicate detection. Imports must declare principal/fee and net-statement conventions and filter PII. The storage allowlist, the fixed profile and the convention stored on the job are **Proposed (Phase 3 P8, A56), pending the import slice's own review.** The withdrawal total-debit reading is pending Q7h.
- **Exports:** CSV and Excel.
- **Notifications:** in-app by default. Email (e.g. Brevo Free) only after verifying its terms, and the application must keep working without it.

## 7. Security model

### 7.1 Implemented (database)

- Composite tenant/currency FKs, restrictive deletes, immutability triggers, deferred integrity checks and security-invoker functions.
- **Runtime-role requirement (not yet configured):** the application role must not own tables and must not have `TRUNCATE`, trigger-disabling or trigger-creation privileges.
- **Read authorization is enforced by the application** (the tenant-scoped data access layer, §5 and §7.2). It is not enforced in the database: there is no RLS yet.

### 7.2 Authentication and tenant isolation (Implemented 2026-11-25)

**Non-negotiable rule.** Tenant identity comes **only** from the authenticated server-side session. Tenant IDs from bodies, query strings, route params, headers, non-session cookies or client state are never trusted.

**Tenant context**
- `src/server/auth/session.ts` holds the request-agnostic logic:
  - `resolveSession(deps, headers)` reads the Better Auth session through `auth.api.getSession`.
  - `resolveTenant(deps, headers)` resolves `session.user.id → business_accounts.owner_user_id` and returns `unauthenticated`, `not_onboarded`, or `ok` with `{ userId, sessionId, accountId: TenantId }`.
- `TenantId` is a branded type created **only** in `session.ts`, either by `resolveTenant` or by `tenantForOwnedBusiness`, which first checks that the session user owns the business. The static guards enforce this.
- Page guards (`src/server/auth/page-guards.ts`): `requireSession()`, `requireTenant()` and `requireOnboardingSession()`, memoized per request with React `cache()`.
- Route wrappers (`src/server/http/routes.ts`): `sessionRoute()` and `tenantRoute()`.

| Situation | Page | API |
| --- | --- | --- |
| No session; invalid, tampered, expired or revoked session | Redirect to `/sign-in` | 401 `UNAUTHENTICATED`. A stale session cookie is cleared (`Max-Age=0`). Pages cannot clear cookies; the stale cookie is rejected on every request and replaced at the next sign-in |
| Signed in but no business yet | Redirect to `/onboarding` | 409 `ONBOARDING_REQUIRED` |
| Signed in with a business | Tenant context | Tenant context |

**Onboarding (decision A22).** `POST /api/v1/onboarding` (`sessionRoute`) takes `{ "shopName": string }`: trimmed, 1–160 characters, strict schema. One transaction (`runInTransaction`) creates:
1. `business_accounts`, via `INSERT … ON CONFLICT (owner_user_id) DO NOTHING`. A retry, a race or a second attempt returns the existing business unchanged (200, `created: false`). A new business returns 201. A concurrent request waits on the unique index and then sees the committed business. There is no tenant switching.
2. `account_settings` with documented keys: **`payout_eligibility_delay_days` = 14** and **`payout_weekday` = `"MONDAY"`** (JSONB values; configurable per business, PRODUCT.md §5 rule 15).
3. The starter chart of `financial_accounts`, with explicit roles. `TRANSFER_CLEARING` exists in USD (the Payoneer withdrawal principal) and PKR, `BANK` is PKR, and `ETSY_RECEIVABLE`, `ETSY_PAYOUT_CLEARING`, `PAYONEER`, `SUPPLIER_COST`, `DIRECT_EXPENSE`, `SHARED_EXPENSE` and `REVENUE` use the business base currency (USD by default). **`Etsy Refunds`**, the contra-revenue INCOME account with the `REFUND` role (D5 = A, A34), joined the starter chart with the customer-refund slice (Phase 2b Slice 2, A39); the chart therefore has 12 accounts, and a business onboarded earlier gets it lazily inside its first refund (§5.3). The earlier wording "no REFUND account yet" (A22) is superseded. There are no undocumented PKR expense accounts.
4. `audit_logs` entries (`CREATE`, actor = owner, `before_data` null) for the business, both settings and every account. The existing `audit_logs_owner_tenant_fk` makes the database reject any other actor.

Onboarding posts no journal entries. Any failure rolls the whole transaction back.

**Isolation rules**
- An ID belonging to another tenant returns the same **not-found** result as a non-existent ID (the DAL returns `null`; the API returns 404 `NOT_FOUND`).
- Inserts take `account_id` from the context only. Updates cannot change `account_id`.
- Zod input schemas are strict and never contain `accountId`, `account_id`, `tenantId` or `ownerUserId`. An unknown key returns 400 naming the field, never its value.
- State-changing app API requests must carry `Origin` equal to `BETTER_AUTH_URL`. If `Sec-Fetch-Site` is sent, it must be `same-origin`.
- Static guards:
  - Only the DAL, auth, db and container modules import the database.
  - Every route handler uses `sessionRoute`/`tenantRoute` or is annotated `// public:`; every page calls a page guard or is annotated `// public:`.
  - The T16 meta-test lists all 34 tenant tables. The **exposed tables** must have a DAL module and cross-tenant tests, and the others must be imported by no application code. Exposed: `account_settings`, `financial_accounts`, `audit_logs` (M2) and `suppliers`, `products`, `orders`, `order_items`, `supplier_purchases`, `supplier_purchase_items`, `journal_entries`, `journal_lines` (Phase 2a; cross-tenant tests in `phase2-isolation`). **Phase 2b Slice 1 exposes `expense_categories` and `expenses`** (cross-tenant tests in `expenses-isolation`), **Slice 2 exposes `refunds`** (cross-tenant tests in `refunds-isolation`), **Slice 3 exposes `supplier_refunds`** (cross-tenant tests in `supplier-refunds-isolation`), and **Phase 3 S2 exposes `payout_eligibility`, `payout_batches` and `payout_batch_items`** (cross-tenant tests in `payouts-isolation`), so the counts are now **18 exposed and 16 not exposed**; `etsy_payouts`, `etsy_payout_allocations`, `expense_allocations` and `refund_adjustments` stay unexposed. The starter chart stays at 12 accounts: Supplier Refunds Receivable is lazy-only.
  - `scope.executor` may be used only inside `src/server/dal/`, and every DAL file that uses it must constrain tables to the session tenant (A33).

**Sessions (owner-confirmed 2026-11-25)**
- Database sessions: `expiresIn` 7 days, `updateAge` 1 day. **The cookie cache is disabled**, so sign-out and revocation take effect on the next request.
- Cookies are `HttpOnly` and `SameSite=Lax` with `Path=/`. `Secure` and the `__Secure-` prefix are used exactly when `BETTER_AUTH_URL` is https, which configuration requires in production.
- Sign-out deletes the session. `revokeSessionsOnPasswordReset` is configured; password reset itself is deferred (PRODUCT.md D2).

**Account enumeration (decision A20)**
- Sign-up uses `autoSignIn: false`. A duplicate sign-up returns the same 200 response shape as a new account (a synthetic user and `token: null`), runs a dummy hash to even out timing, sets no cookie and leaves the existing account untouched. Users then sign in.
- Sign-in returns the same 401 for an unknown email and for a wrong password, and Better Auth runs a dummy hash for unknown emails.
- Better Auth's logger is set to `warn` with a message-only sink, so duplicate attempts never log the email address.
- **Remaining limitation (accepted):** someone can still test whether an email is registered through the sign-in flow, for example by signing up with a password of their choice and then trying to sign in. Rate limiting slows this down. Full mitigation requires email verification, which is deferred with PRODUCT.md D2.

**Next.js 16 specifics**
- There is no `proxy.ts`. Every protected page and route handler calls its guard itself; layouts are not a security boundary.
- Cache Components:
  - Session reads happen inside `<Suspense>`, so `/app` and `/onboarding` build as partial prerenders.
  - Guards and route wrappers read `headers()`/`request.headers` **before** anything else, so nothing session-dependent is prerendered at build time.
  - There are **no cache directives** (`'use cache'` in any form) in `src`.
  - Every app and auth API response is `Cache-Control: private, no-store`.

**Defense in depth (later; separate approval and forward migration).** A least-privilege runtime role, then optional RLS with **transaction-local** `set_config('app.account_id', …, true)`. The transaction-local form is required under Hyperdrive.

**Security tests (status 2026-11-26; all against the disposable PostgreSQL 18.6 database).** T1–T5 and T7 also run for every Phase 2a endpoint and table in `db/phase2-isolation`: reads, writes and state changes across tenants answer like a missing record and change nothing; references to another tenant's records are rejected like unknown IDs; forged tenant fields are refused on every write endpoint; unauthenticated (401), not-onboarded (409) and foreign-origin (403) requests are checked on all 16 routes.

| # | Case | Status | Where (`tests/app/`) |
| --- | --- | --- | --- |
| T1 | Cross-tenant SELECT | Pass | `db/tenant-isolation` |
| T2 | Cross-tenant UPDATE | Pass | `db/tenant-isolation` |
| T3 | Cross-tenant DELETE | Pass | `db/tenant-isolation` |
| T4 | Cross-tenant INSERT (forged tenant keys; child row referencing another tenant's parent → `23503`) | Pass | `db/tenant-isolation` |
| T5 | Forged tenant IDs in body, query, headers and cookies | Pass | `db/tenant-isolation`, `unit/onboarding-rules` |
| T6 | Second business / tenant switching | Pass | `db/onboarding` |
| T7 | Unauthenticated routes and pages | Pass | `db/api-routes`, `unit/page-guards` |
| T8 | Invalid or tampered sessions (signature altered at five positions, truncated, extended, empty; token without signature) | Pass | `db/auth-flows`, `db/api-routes` |
| T9 | Expired session | Pass | `db/auth-flows`, `db/api-routes` |
| T10 | Logout replay | Pass | `db/auth-flows`, `db/api-routes` |
| T11 | Reset revokes sessions | **Deferred**: reset is out of scope until PRODUCT.md D2. The option is configured and asserted in `unit/auth-config` | — |
| T12 | Concurrent onboarding (parallel requests, plus an observed lock wait with COMMIT and ROLLBACK) | Pass | `db/onboarding` |
| T13 | Signed in but not onboarded | Pass | `db/onboarding`, `db/api-routes`, `unit/page-guards` |
| T14 | CSRF and Origin (Better Auth and app API) | Pass | `db/origin-csrf`, `unit/http` |
| T15 | Account enumeration | Pass, with the documented limitation | `db/auth-flows` |
| T16 | Coverage meta-test | Pass | `unit/static-guards` |
| T17 | Static guards | Pass | `unit/static-guards`, ESLint |
| T18 | Cache safety | Pass | `unit/static-guards`, `db/api-routes` |
| T19 | Rate limiting (database storage, per IP and path, concurrent burst, window reset) | Pass | `db/rate-limit` |

## 8. Authentication (Implemented 2026-11-25)

**Pinned versions (owner-approved; decision A21).** All were rechecked against the GitHub advisory database and the npm registry on 2026-11-25 before installation: none is deprecated and no advisory affects any of them.

| Package | Version | Notes |
| --- | --- | --- |
| `better-auth`, `@better-auth/drizzle-adapter` | 1.7.25 | Newest patch that had been public for at least 7 days. Above every published fix (GHSA-965c-763c-88jm, GHSA-r4xp-prcw-77qf, GHSA-44jh-23m7-hpcf: all fixed in 1.7.7) |
| `drizzle-orm` | 0.45.4 | The previous 0.44.7 was affected by GHSA-gpj5-g38j-94v9 (high; SQL injection via identifiers; fixed 0.45.2) |
| `drizzle-kit` | 0.31.11 | The no-drift gate passed (DEVELOPMENT.md §7) |
| `postgres` | 3.4.9 | Unchanged; now exact. The 4.x line exists but was not evaluated |
| `zod` | 4.6.7 | Now a direct dependency (config and input validation) |
| `vitest` / `vite` (dev) | 4.1.12 / 7.3.8 | Vite 7 brings its own esbuild 0.28; vite 8 left an invalid optional esbuild peer |
| `overrides` (owner-approved) | `@better-auth/core` 1.7.25, `better-call` 1.4.5, `vite` → `$vite` | Without the first two, npm resolved an unapproved core 1.7.28 / `better-call` 1.4.6 as a *second* copy: two transaction contexts and two `APIError` classes. `$vite` makes vitest's own dependency use the root vite 7.3.8 pin |

- **Correction (2026-11-25):** GHSA-9hm7-xhfp-cx58, cited in the 2026-11-24 research, does not exist in the GitHub advisory database.
- **Rejected:** drizzle 1.0 RC (pre-release, breaking postgres-js codec changes).
- **Known audit findings (pre-existing, not fixable within the pinned set):** 4 moderate, all from GHSA-67mh-4wv8-2f99 in esbuild 0.18.20 nested under drizzle-kit's `@esbuild-kit` loader. They affect only esbuild's dev server, which this project never runs. The committed baseline lockfile has the same versions, and npm's only "fix" is a downgrade to drizzle-kit 0.18.1. GHSA-gv7w-rqvm-qjhr was withdrawn (it was filed against the wrong package).

**Configuration (`src/server/auth/auth.ts`)**
- `drizzleAdapter(db, { provider: 'pg', schema: betterAuthSchema, usePlural: false, transaction: true })`, with default text IDs. Joins are off via `advanced.database.joins: false`; in 1.7.25 the option lives there, not under `experimental`.
- `emailAndPassword`: enabled, 12–128 characters, `autoSignIn: false`, `requireEmailVerification: false` (D2), `revokeSessionsOnPasswordReset: true`. **Default hasher** (no custom `password` option).
- `baseURL` and `trustedOrigins` are set to `BETTER_AUTH_URL`.
- **`advanced.disableOriginCheck: false` and `disableCSRFCheck: false` are set explicitly.** Better Auth 1.7.25 skips its origin check whenever `NODE_ENV=test` unless this is set (`skipOriginCheck = isTest()`), so the tests would otherwise run against a weaker configuration than production.
- `useSecureCookies` is true exactly when `BETTER_AUTH_URL` is https.
- Telemetry is explicitly off (it defaults to off).
- Logger: `level: 'warn'`, plus a sink that writes the message only and reduces attached errors to their name. Better Auth's default sink would print errors whose messages contain SQL parameters.
- **No plugins.** In particular, no `nextCookies()`, because there are no Server Actions (A16). No magic-link, OAuth, SSO, admin or organization plugins in V1.
- The route handler `src/app/api/auth/[...all]/route.ts` calls `auth.handler` and marks responses no-store.

**Rate limiting (decision A18; migration 0009)**
- `rateLimit: { enabled: true, storage: 'database' }` applies in every environment; Better Auth's default is production only.
- The window and limits are **Better Auth's defaults, unchanged**: 100 requests per 10 s overall, and 3 per 10 s on `/sign-in*` and `/sign-up*`, per client IP and path.
- Storage uses atomic conditional increments on the unique `key`. A concurrent burst of 12 requests let through exactly 3 (T19).
- **Deployment prerequisite:**
  - Better Auth trusts a single-value `x-forwarded-for` by default (`advanced.ipAddress.ipAddressHeaders`). Anyone who can reach the auth service directly can spoof that header, and with no IP header at all every request shares one bucket (outside dev and test).
  - Before deployment, configure the trusted header the Worker proxy sets (for example `cf-connecting-ip`), and accept auth traffic only from the Worker.

**Schema**
- `tests/fixtures/better-auth-1.7.25.json` is generated from the installed `getAuthTables({ rateLimit: { storage: 'database' } })`.
- The `user`, `session`, `account` and `verification` fields are **identical to the earlier 1.6.3 manifest**; only `rateLimit` was added (0009). The offline test checks the pinned version against this manifest.
- The adapter also includes a runtime schema check (`findDrizzleSchemaProblems`).
- **Better Auth issue #12837 is confirmed in 1.7.25:** sign-up hashes the password inside the adapter transaction (`runWithTransaction`), holding a database connection for roughly 45 ms. That is acceptable locally; it must be counted in the auth host's connection budget at deployment.

**Password hashing (gate resolved by decision A19)**
- **Verified from source** (`@better-auth/utils@0.5.1`): scrypt with N=16384, r=16, p=1 and a 64-byte key (`maxmem` 64 MiB), which is **32 MiB per hash**.
- Under the `node` and `workerd` export conditions it uses native `node:crypto` scrypt; pure-JS `@noble/hashes` is only a fallback. The earlier "seconds of CPU" concern was about the pure-JS path.
- Stored format: `<16-byte hex salt>:<64-byte hex key>` (asserted in `db/auth-flows`).
- **Benchmark (2026-11-25, installed hasher, Node 26.10.0, Apple M4, 30 runs):**
  - `hashPassword`: CPU p50 43.8 ms, p95 44.4 ms.
  - `verifyPassword`: CPU p50 43.9 ms, p95 45.6 ms.
  - Peak RSS 54 MiB for one hash at a time; 4 concurrent hashes took 59.7 ms wall and 218.8 ms total CPU, with 150.5 MiB RSS.
- That is about 4.4× the Workers Free 10 ms limit on a faster core than Cloudflare's, so the work factor was kept and authentication moves to separate Node compute (§2.2). **Not measured on Workers itself.** That measurement is no longer needed, because auth does not run there.

## 9. Architecture decision log

| ID | Date | Decision | Status |
| --- | --- | --- | --- |
| A1 | 2026-11-23 | Modular monolith on Next.js; Workers Free + OpenNext; Neon Free; Drizzle; Better Auth; PostgreSQL job queue + one cron trigger; zero cost (System Architecture v1.1 §17) | Accepted (owner) |
| A2 | 2026-11-24 | `business_accounts` is the tenant root; one shop per owner; 34 tenant tables with non-null `account_id`; restrictive deletes; composite tenant/currency FKs with inline UNIQUE targets | Implemented (0000) |
| A3 | 2026-11-24 | Exact decimals (19,4) and FX (19,8); three-letter currency format; USD and PKR never mixed in one journal | Implemented |
| A4 | 2026-11-24 | Tenant-owned `exchange_rates` and `background_jobs` (owner requirement over the global rows in ERD v1.1) | Implemented |
| A5 | 2026-11-24 | Double-entry ledger: deferred balance validation, immutability, source-event uniqueness, canonical source types, atomic supplier confirmation | Implemented (0000–0001) |
| A6 | 2026-11-24 | Explicit financial account roles | Implemented (0004) |
| A7 | 2026-11-24 | Declared instructions for ambiguous events (owner-approved); standard source leg rules; atomic `reverse_journal_entry` | Implemented (0002–0003, 0005) |
| A8 | 2026-11-24 | Manual shipments with append-only, event-projected state, independent of order delivery and payouts | Implemented (0002, 0006) |
| A9 | 2026-11-24 | Shipment creation-date floor; adjustments rejected against reversed originals; complete notes audit | Implemented (0007) |
| A10 | 2026-11-24 | Tenant-row serialization for aggregate checks; services retry `40001`/`40P01` | Implemented / service requirement |
| A11 | 2026-11-24 | Reconciliation capacity applies only to DEPOSIT transactions (defect fix) | Implemented (0008) |
| A12 | 2026-11-24 | **Migrations 0000–0008 frozen**: forward-only, SHA-256 manifest, never `drizzle-kit push` | Accepted; extended to 0000–0009 by A24 |
| A13 | 2026-11-24 | `drizzle.config.ts` loads environment via `@next/env` (Next.js precedence, `.env.local`); generation works offline without a URL | Implemented |
| A14 | 2026-11-24 | Database tests run only against a disposable, loopback-only Docker database through `scripts/local-db.cjs`; never `DATABASE_URL`, Neon or production | Implemented |
| P1 | 2026-11-24 | Better Auth 1.7.x + drizzle-orm 0.45.4 + drizzle-kit 0.31.11 (§8) | Superseded by A21 |
| P2 | 2026-11-24 | postgres.js via Hyperdrive, caching disabled, direct Neon endpoint (§2.1) | Proposed; verification deferred (A23) |
| P3 | 2026-11-24 | Session-derived tenant context, DAL, onboarding, session policy, test matrix (§7.2) | Implemented (A22) |
| A15 | 2026-11-25 | Vitest 4.1.12 for application tests (`tests/app/`). The existing `node:test` database suites stay. Playwright is deferred to the frontend phase (resolves C1) | Accepted (owner); implemented |
| A16 | 2026-11-25 | Better Auth's own handler plus browser client for sign-up, sign-in and sign-out; versioned Route Handlers `POST /api/v1/onboarding` and `GET /api/v1/business`; no Server Actions, so no `nextCookies()` (resolves C2) | Accepted (owner); implemented |
| A17 | 2026-11-25 | Configuration: Zod-validated environment, startup validation in `instrumentation.ts` (skipped at build), plain factories and a composition root, no DI library (resolves C4) | Accepted (owner); implemented |
| A18 | 2026-11-25 | Database-backed Better Auth rate limiting through forward migration **0009** (`rate_limit`), enabled in all environments, with Better Auth's default limits (resolves C5) | Accepted (owner); implemented |
| A19 | 2026-11-25 | Email/password with Better Auth's default scrypt (work factor unchanged). `/api/auth/*` runs on separate free Node compute behind the Worker proxy; the main app stays on Workers. No provider selected; deployment blocked until one is validated (§2.2; resolves C3 and PRODUCT D1) | Accepted (owner); code implemented, not deployed |
| A20 | 2026-11-25 | Enumeration resistance: `autoSignIn: false`, a generic duplicate sign-up response, no cookie at sign-up, users sent to sign-in, logger at `warn`. The sign-in-flow limitation is documented and accepted until email verification (D2) | Accepted (owner); implemented |
| A21 | 2026-11-25 | Exact pins: better-auth and drizzle-adapter 1.7.25, drizzle-orm 0.45.4, drizzle-kit 0.31.11, postgres 3.4.9, zod 4.6.7, vitest 4.1.12, vite 7.3.8; `overrides` for `@better-auth/core` 1.7.25, `better-call` 1.4.5 and `vite` → `$vite` (all owner-approved; `$vite` confirmed 2026-11-25). Installed with `--ignore-scripts --userconfig /dev/null` | Accepted (owner); implemented |
| A22 | 2026-11-25 | Separate idempotent onboarding transaction: settings `payout_eligibility_delay_days`/`payout_weekday`; explicit-role starter chart without REFUND (D5) and without undocumented PKR expense accounts; audit entries using the existing `audit_logs` schema. **The "without REFUND" part is superseded by A34 and A39: Etsy Refunds joined the chart with Slice 2** | Accepted (owner); implemented; partly superseded |
| A23 | 2026-11-25 | Hyperdrive and Neon checks deferred to the deployment milestone. Only the disposable local database is used; Hyperdrive and Neon behavior is **unverified** | Accepted (owner) |
| A24 | 2026-11-25 | **Migration 0009 frozen.** Its SQL and snapshot SHA-256 values are in `tests/baseline-migrations.json` (20 entries, 0000–0009). It is never edited, reordered or regenerated; later changes are forward-only from 0010 | Accepted (owner) |
| A25 | 2026-11-26 | **Supplier Payable.** Confirming a purchase debits `SUPPLIER_COST` and credits a USD (base currency) LIABILITY account named *Supplier Payable* with the existing `UNCLASSIFIED` role. No new role exists, so the account is found by exact name, type and currency; accounts are never renamed or retyped by the application. It is part of the starter chart, and a business onboarded earlier gets it created, once and audited, inside its first confirmation. **PAYONEER is not credited**, so a later Payoneer import cannot double-count the payment. `SUPPLIER_COST` is never posted again. **The settlement legs are approved (D7, A47): debit Supplier Payable, credit Payoneer. That posting is not implemented.** The earlier "credit the paying asset" wording is not the approved leg | Accepted (owner); implemented; settlement approved, not built |
| A26 | 2026-11-26 | Order status changes: NEW → SUPPLIER_ORDERED → SHIPPED → IN_TRANSIT → DELIVERED, one step at a time; CANCELLED from any status before DELIVERED; DELIVERED requires a delivery date not before the order date; a repeated request is a no-op; DELIVERED and CANCELLED are terminal for status (cancelled orders cannot be edited). Confirming a purchase moves NEW to SUPPLIER_ORDERED. Payout and refund statuses cannot be set. **Narrowed by A40 (Slice 2): an order with unreversed customer refunds cannot be cancelled (409 `ORDER_HAS_REFUNDS`), and a cancelled order cannot be refunded** | Accepted (owner); implemented; narrowed by A40 |
| A27 | 2026-11-26 | Orders are not posted to the ledger in Phase 2a. Profit is computed from order and purchase records. **D8 is now approved (A43): revenue posts at delivery confirmation. That posting is not implemented, so orders stay unposted until that slice is built** | Accepted (owner); implemented for Phase 2a; D8 approved, not built |
| A28 | 2026-11-26 | Corrections: reversal with a required, PII-screened reason through `reverse_journal_entry`; derived REVERSED state; replacement purchases note `Replaces purchase <id>.`, must use a blank or new reference, and supplier-reference uniqueness is not relaxed | Accepted (owner); implemented |
| A29 | 2026-11-26 | Calendar dates are stored as the instant of local midnight in `business_accounts.timezone` and displayed by converting back, so the date never shifts. Intl only, no dependency. If local midnight does not exist (DST gap) the first valid instant of the date is used. A purchase's journal `transaction_date` equals its purchase date | Accepted (owner); implemented |
| A30 | 2026-11-26 | Money for purchases and orders: scale-4 `bigint` helpers, at most 2 input decimals, line total = quantity × unit cost exactly (guaranteed by construction in the service, not by a database constraint), uneven totals split into lines, shipping, tax and discounts allocated by the user, a purchase needs a total above zero to confirm, amounts at most 999,999,999,999.99. Amounts travel as strings, never JSON numbers. **D3 is approved for Phase 3 FX and reporting (A49). This no-rounding rule remains the purchase and order interim until Q7c** | Accepted (owner); implemented |
| A31 | 2026-11-26 | PII screening of free text (email and phone patterns), URL validation, strict schemas, and generic errors that name fields only. Limitations: postal addresses and names are not detectable; long digit runs in notes can be flagged by mistake, so reference numbers belong in their own fields | Accepted (owner); implemented |
| A32 | 2026-11-26 | Phase 2a scope: no order item price; business currency only (no FX); minimal product catalog (name, SKU, optional default supplier, informational default cost) with snapshots on items; marketplace validated in the application (EBAY, AMAZON, ALIEXPRESS, CUSTOM; no CHECK); no hard deletes; items lock once a purchase line references them; purchase quantity may exceed ordered quantity with a warning; no migration 0010 | Accepted (owner); implemented |
| A33 | 2026-11-26 | Data-layer rule: joins, ordering, locks and aggregates use `scope.executor` and constrain **every** table with `tenantEq()` or the session tenant, only inside `src/server/dal/**`. Static guards enforce both; mutation testing confirmed the isolation tests fail when the predicate is removed | Implemented |
| A34 | 2026-11-26 | **D5 = A: refunds are contra-revenue.** The `REFUND` account is an INCOME account named *Etsy Refunds* in the business base currency. The starter-chart addition (new businesses) and its **lazy creation inside the transaction of an existing business's first refund** (find by role, else create and audit) arrive with the customer-refund slice (Phase 2b). Nothing changes now and no migration is needed, because an INCOME account with role `REFUND` is already valid (§4.2). A used ledger account's type cannot change, so this is final once the first refund posts | Decided; **implemented in Phase 2b Slice 2 (A39)** |
| A35 | 2026-11-26 | **D9: cancelled orders.** A cancelled order counts **zero** Etsy revenue; confirmed, unreversed supplier costs keep counting and nothing is reversed automatically. New purchases (and edits that add a cancelled order's items) are rejected with 422 `ORDER_CANCELLED`; a draft that already covers a cancelled order cannot be confirmed (409); re-confirming an already confirmed purchase stays a 200 no-op. The rule lives in the service, so every caller is covered, and is **application-level** (the database has no such constraint; see Known limits). **Lock-order rule: purchase row → order rows (`ORDER BY id FOR UPDATE`, DAL `lockOrdersForUpdate`) → first write** (the first write takes the tenant lock through the posting triggers). An order is never locked after a write: the first version took order locks after the first write and deadlocked against a concurrent cancellation (1 in 60 rounds measured), which a deterministic lock test now guards | Implemented |
| A36 | 2026-11-26 | **Expenses Payable (D10 resolved).** Confirming an expense debits `DIRECT_EXPENSE` or `SHARED_EXPENSE` and credits **Expenses Payable**, a LIABILITY account with the existing `UNCLASSIFIED` role in the business currency, found by exact name, type and currency (no new role). Pattern of A25: the obligation to pay stays open and Phase 3 settles an Etsy Ads deduction with the approved D14 legs (A47: debit Expenses Payable, credit Etsy Receivable, never post the expense again). That posting is not implemented. A Payoneer expense payment uses a template (D26) and is also not implemented. **PAYONEER, Supplier Payable and any other asset are never credited.** **Default applied, pending owner objection:** the account is created lazily and audited inside the first confirmation and is **not** added to the starter chart (no onboarding change). Void posts nothing; a confirmed expense is immutable and corrected by a reversal with a required, PII-screened reason (key `expense:<id>:REVERSAL`, derived REVERSED state, stored status stays CONFIRMED). Shared expense allocation stays out of scope | Owner (D10, void and reversal); lazy-only is a default pending objection; implemented |
| A37 | 2026-11-26 | **Manual Payoneer-fee expenses are blocked.** `PAYONEER_FEE` is a reserved category type that no manual expense may use (422 `PAYONEER_FEE_NOT_ALLOWED` at create; confirmation re-reads the type against the six-type allowlist and fails closed with `CATEGORY_NOT_USABLE`). The decision never uses names or descriptions. **Defaults applied, pending owner objection:** `description` is optional on create (a deviation from the reviewed plan, which listed it without `?`; a blank one is stored as null); only the six fixed PRD §3.7 types exist; custom categories (and any category API or page) are deferred; a category row is created lazily by fixed type inside `createExpense` and audited; no draft editing; the amount must be above zero; business currency only | Owner (the block); the rest are defaults pending objection; implemented |
| A38 | 2026-11-26 | **Expenses on cancelled orders stay valid and count.** A DIRECT expense can be created, or a draft confirmed, on a CANCELLED order, and it counts toward profit (the order's revenue is 0, so it shows a loss); nothing is reversed automatically. This deliberately differs from D9 for purchases (A35). Profit becomes `directProfitBeforeRefunds` = revenue − confirmed supplier costs − confirmed direct expenses (draft expenses shown separately, SHARED never included, refunds not yet). The expense aggregate is a separate tenant-constrained query and counts only CONFIRMED expenses with a finalized INITIAL journal and no finalized reversal. **Lock order extended: expense row → order row → first write** (A35); the order lock still precedes the first write, which a deterministic lock test and a confirm-versus-cancel race guard. **The `directProfitBeforeRefunds` naming is superseded by A40** | Owner (cancelled-order rule); implemented; naming superseded by A40 |
| A39 | 2026-11-28 | **Customer refunds: accounts, posting, acknowledgement, duplicates, derived state, reversal and dates (Phase 2b Slice 2; D5 = A, D6 = D, D11 resolved).** Recording a refund debits **Etsy Refunds** (INCOME, role `REFUND`, base currency; in the starter chart of new businesses, and created lazily and audited, reason `etsy_refunds_backfill`, inside the first refund of an earlier one) and credits **Etsy Refunds Payable** (LIABILITY, `UNCLASSIFIED`, exact name, type and currency; lazy, audited, `etsy_refunds_payable_backfill`; not in the chart), for the amount the owner defined as **the actual seller-side Etsy deduction after any fee credit**. The refund posts immediately (no draft) with the keys `refund:<id>:INITIAL` and `refund:<id>:REVERSAL`; PAYONEER and Etsy Receivable are never credited. Etsy Refunds is resolved by role and fails closed (422 `LEDGER_ACCOUNT_UNAVAILABLE`) when none exists after the insert, when several do, or when the REFUND account is not INCOME; roles are never assigned to existing accounts. **No cap; an acknowledgement above the net payable** (409 `REFUND_EXCEEDS_NET_PAYABLE`, strictly greater, the new refund included, recorded in the audit entry). **Duplicate review** (default pending objection): same order, amount and refund date as a posted, unreversed refund answers 409 `POSSIBLE_DUPLICATE_REFUND` unless acknowledged; every missing acknowledgement is reported at once. FULL, PARTIAL and OTHER are labels only; refund state is derived from the ledger (RECORDED, REVERSED, NOT_POSTED) and the order statuses REFUNDED and PARTIALLY_REFUNDED are never written. A recorded refund is immutable and is corrected by an exact reversal with a required PII-screened reason. Dates: not before the order date (422 `REFUND_BEFORE_ORDER`), future dates allowed, and the order date cannot move after an unreversed refund (422 `ORDER_DATE_AFTER_REFUND`). Editing the net payable below the refunds needs no acknowledgement (default pending objection; the profit view flags it). Phase 3 settlement is D15. No migration | Owner (D5, D6, D11); the duplicate review and the net-payable edit are defaults pending objection; implemented |
| A40 | 2026-11-28 | **Customer refunds: mutual exclusion with cancellation, lock order and the profit shape.** A refund on a CANCELLED order answers 422 `ORDER_CANCELLED`; cancelling an order with unreversed refunds answers 409 `ORDER_HAS_REFUNDS` (the check runs after the order lock, the no-op check, the transition check and the delivery-date checks, so the existing error codes keep their precedence); once every refund is reversed the cancellation works. The rule is **application-level**. **Lock order: refund row (reverse only) → order row (`lockOrdersForUpdate`) → first write**, where every INSERT or UPDATE counts as a write (the lazy accounts and their audit rows, the refund insert, the journal, the audit insert): creates, reversals, cancellations and order edits of one order serialize on the order row, so each statement after the lock sees the committed refunds and the cumulative check is exact. A refund row is inserted and then posted, never updated (the posted-source trigger would refuse an update). **Profit:** `directProfitBeforeRefunds` and `includesRefunds` are replaced by `directProfit` = revenue − unreversed customer refunds − confirmed supplier costs − confirmed direct expenses, with `customerRefunds`, `refundsExceedNetPayable` and the flags `includesExpenses: true`, `includesCustomerRefunds: true`, `includesSupplierRefunds: false`, `includesRefundAdjustments: false`; the name stays stable and only the flags change in later slices. The refund aggregate is a separate tenant-constrained query, so it cannot fan out against purchase lines or expenses | Owner (mutual exclusion); the naming is a default pending objection; implemented |

| A41 | 2026-11-29 | **Supplier refunds: accounts, posting, single order, cap, derived state, reference and dates (D13).** Debit **Supplier Refunds Receivable** (ASSET, `UNCLASSIFIED`, the purchase currency, lazy, not in the starter chart) and credit **Supplier Costs**. Only a purchase that covers exactly one order can be refunded. Cumulative unreversed refunds may not exceed the purchase total; an equal total is allowed. PARTIALLY_REFUNDED and REFUNDED are derived and never written. Refunds post immediately and are corrected only by a reversal with a required reason. **Defaults pending owner objection:** an optional reference is an exact duplicate key on the purchase, and a posted unreversed refund with the same amount and date needs an acknowledgement; the refund date may not precede the purchase date (calendar dates in the business timezone), a future date is allowed, and there is no order-date rule. The D16 legs are approved in A47 and are not implemented | Owner (D13 a–d); defaults pending objection; implemented |
| A42 | 2026-11-29 | **Supplier refunds: exclusion with purchase reversal, lock order and the profit shape.** A purchase cannot be reversed while unreversed supplier refunds exist (409 `PURCHASE_HAS_SUPPLIER_REFUNDS`); the already-reversed check runs first, so a repeat stays a no-op. This extends A35's lock order and limits when an A28 purchase reversal is available. **Lock order: supplier refund row (reverse only) → purchase row → order row → first write**, where every INSERT or UPDATE counts as a write (the lazy receivable and its audit row included). The order {supplier refund, customer refund, expense} < purchase < order < tenant is acyclic. **Profit:** `confirmedSupplierCosts` stays gross; `supplierRefunds` is added once from `supplierRefundSummaryByOrder` (purchases kept only when they cover exactly one order, so a multi-order refund is counted nowhere and several lines do not fan out); `directProfit = revenue − customerRefunds − confirmedSupplierCosts + supplierRefunds − confirmedDirectExpenses`; `includesSupplierRefunds` is true. A supplier refund on a cancelled order is valid and reduces the loss. Customer refunds and supplier refunds are never netted | Owner (exclusion and the cap); implemented |
| A43 | 2026-11-29 | **D8, revenue at delivery.** The order INITIAL journal (debit Etsy Receivable, credit Revenue) posts in the same transaction as delivery confirmation and is dated at the order date. A delivered order cannot have its Etsy Order ID, order date or net payable edited. This narrows A26 for those three facts once the posting is built. Historical orders are posted idempotently. **Q4a answered 2026-12-07:** zero-net delivered orders must not generate an INITIAL financial posting, payout eligibility row, or payout batch item (audit entry only; payout exclusion implemented in S2, A58). The correction path is open (Q3). Whether the posting may be built while that path is deferred is open (Q11). Which other fields stay editable is open (Q7e). Posting not implemented (S3). Migration 0010 is not approved | Approved (owner); posting not implemented |
| A44 | 2026-11-29 | **D17.** Payout status and the order's payout status are derived. A batch row stores only EXPECTED or CANCELLED. Expected/cancelled batch lifecycle and derived expected/missing/hold status implemented in S2 (A58); actual payout derivation arrives in S4 | Approved (owner); S2 portion implemented |
| A45 | 2026-11-29 | **D18–D21.** Eligibility uses calendar days in the business timezone, on or after delivery plus the configured delay. ON_HOLD is set by hand (409 on frozen items per Q7f, 2026-12-07). A payout missing after a fixed 7-day grace is reported as missing (day 8, not day 7). The expected amount (D19) is max(0, net payable minus unreversed customer refunds), recomputed until frozen; zero-net orders and zero-expected unfrozen items are excluded (Q4a, Q4b, 2026-12-07), and refund reversals restore positive unfrozen items. The delay is an integer from 0 to 365 and any weekday is allowed (D20); a change affects future eligibility and unfrozen batches including past-dated batches (Q7b, 2026-12-07). Phase 3 runs evaluation on demand (D21). The queue, cron and notifications are Phase 4. P1 and P2 were approved and implemented for S2 on 2026-12-07 (A52, A58) | Approved (owner); S2 implemented |
| A46 | 2026-11-29 | **D22–D24.** An allocation update or delete is audited (D22). A payout reversal is refused while allocations or reconciliations exist. Re-confirming a reconciliation sets a new `confirmed_at` and writes an audit entry (D23). A shortfall or an overpayment is not posted automatically (D24). Not implemented. Further reversal-blocking links are proposed (A53, Phase 3 P10) | Approved (owner); not implemented |
| A47 | 2026-11-29 | **Approved settlement legs (D7, D14, D15, D16).** D7: debit Supplier Payable, credit Payoneer, never post supplier cost again. D14: an Etsy Ads deduction debits Expenses Payable and credits Etsy Receivable; the expense is never posted again; a Payoneer expense payment uses the D26 template. D15: debit Etsy Refunds Payable, credit Etsy Receivable; a settled refund cannot be directly reversed. D16: an OTHER Payoneer transaction debits Payoneer and credits Supplier Refunds Receivable, is never a DEPOSIT, and never credits Supplier Costs. None of these postings is implemented. Caps, same-order links and link storage are proposed (A53), pending Q8 and Q10, and are not approved by this row | Approved (owner); not implemented |
| A48 | 2026-11-29 | **D25, D26, D27 and D28.** D25: principal before fees; fees are separate; an import declares net or gross; a standalone FEE row stays standalone. For a deposit, a net credit is principal minus fee. The withdrawal reading (a total debit is principal plus fee) is Q7h and is not approved. D26: the templates are supplier payment, expense payment, supplier-refund receipt, and opening balance against Opening Balance Equity. That equity account does not exist; creating it is Q2. D27: Payoneer import is CSV only, browser-parsed and chunked; Excel is deferred. Q7g asks only whether product and order imports are also CSV-only, and it is not a prerequisite of the Payoneer import. D28: an external ID or reference is the exact duplicate key, including after reversal; without one, the same type, amount and date needs an audited acknowledgement. The import profile, job convention and allowlist are proposed (A56). Not implemented | Approved (owner); not implemented |
| A49 | 2026-11-29 | **D3, D4 and D29.** D3: Phase 3 FX and reporting round half-even, 2 decimals for display and PKR and 8 for rates, with scale-integer arithmetic and no floating point. Purchase and order arithmetic stays on A30 until Q7c. D4: principal rate is PKR divided by the USD principal; effective rate is PKR divided by the USD principal plus the fee. D29: the rate is entered from the statement, an implied rate is stored separately, transfer clearing stays open, a PKR fee is descriptive, estimates are manual, and there is no FX API. Copying the fee onto the bank receipt is proposed (A55, Phase 3 P9), pending Q7d. Not implemented | Approved (owner); not implemented |
| A50 | 2026-11-29 | **D30.** Phase 3 provides a read-only payout overview. Profit definitions, reports, exports and dashboard profit metrics are Phase 5. No FX gain or loss is posted in Phase 3. Not implemented | Approved (owner); not implemented |
| A51 | 2026-11-29 | **Phase 3 P6, P11 and P12 approved for S2 on 2026-12-07.** `lockTenantForWrite` (R9) was approved and implemented in S1. On 2026-12-07 the owner approved P6 (`R0b FOR SHARE → R5 → R7 (expected_payout_date, id) → R8 → R9` lock ranks and post-R9 rollback-restart when settings change or an unlocked destination batch is required), P11 (named chunk/restart constants `EVALUATION_CHUNK_SIZE = 10`, `MAX_EVALUATION_RESTARTS = 3`, `EVALUATION_RUN_STALE_AFTER_MINUTES = 15`), and P12 (audit-backed evaluation run lifecycle `RUN_STARTED` / `RUN_PROGRESS` / `RUN_COMPLETED` / `RUN_INCOMPLETE` and `/app/payouts` incomplete banner) for S2 as defined in Plan Revision 7 (§5.5, A58). Later slices' ranks stay subject to their own slice approvals. | Approved and implemented for S1/S2 (2026-12-07) |
| A52 | 2026-11-29 | **Phase 3 P1 and P2 approved on 2026-12-07 (Q9).** An audit row (`entity_type = 'payout_batch_item'`, `action = 'FREEZE'`) is the freeze marker and stores the refund basis. Freeze detection (`src/server/payouts/freeze.ts`) checks the marker, `etsy_payout_allocations`, and `:I:<itemId>` finalized settlement journals, and fails closed on duplicate, malformed, or missing markers. Shared schedule freshness (`computePayoutSchedule` + `payoutItemScheduleMatchesSql`, P2) is implemented in S2 and ready for S4 allocation freeze writes. **Q9-i** (whether a deduction may freeze an item before its first allocation) remains open on the S5 gate. On 2026-12-07 the owner explicitly accepted U1, U2 and U5 as architectural technical debt (§10). | Approved (owner, 2026-12-07); S2 freeze detection & freshness helper implemented; S4 freeze write pending S4 approval |
| A53 | 2026-11-29 | **Proposed — not approved. Phase 3 P3, P4 and P10, pending Q10.** Obligation caps across channels, a combined item cap taken under one item lock, and same-order link rules. Links live in structured keys plus a mirrored audit row. P10 adds reversal-blocking links beyond the approved D15 and D22 rules, including a settlement that blocks payout reversal. The Revision 5 review says S4's written gate (Q9 and Q12 only) does not say whether S4 depends on Q10 and P10, or whether the deduction slice must install and test the new payout-reversal guards before deductions are enabled. Revision 7 makes that choice in the plan: S5 builds the combined capacity check and the payout-reversal guard before its deduction endpoints; S4 does not need Q10. Plan Revision 7 (final, 2026-11-29) resolves the review findings on this design (plan §20); the design stays Proposed — not approved until the approval named in PRODUCT.md §9 ("Approved with"). | Proposed — not approved |
| A54 | 2026-11-29 | **Proposed — not approved. Phase 3 P5, pending Q12.** A client `requestId` is stored as a durable audit-backed request record. The canonical hash covers route targets and every persisted field. The record is looked up before the target-existence check. Inserts tolerate a conflict. Uniqueness is the application tenant lock, not a database constraint (U3). An answer to Q12 must accept that limit, including deletion of the audit row (U2) | Proposed — not approved |
| A55 | 2026-11-29 | **Proposed — not approved. Phase 3 P9, pending Q7d and Q13.** Withdrawal endpoints, reversal of the whole chain, replacement of a receipt, and the rules for a successor. The fee copy onto the bank receipt is part of this proposal. An answer to Q13 must accept that successor links live in audit data and are not unique in the database (U2, U3). The Revision 5 review found two correction paths in this proposal that can leave the ledger wrong: a predecessor with any historical successor can still be replaced, and a reversed withdrawal can still receive a first PKR receipt. Plan Revision 7 (final, 2026-11-29) resolves the review findings on this design (plan §20); the design stays Proposed — not approved until the approval named in PRODUCT.md §9 ("Approved with"). | Proposed — not approved |
| A56 | 2026-11-29 | **Proposed — not approved. Phase 3 P8, pending Q5, Q7h and the anonymized Payoneer sample.** The CSV profile, the convention stored on the import job, double-fee detection, the storage allowlist, and holding withdrawal rows until withdrawals exist. **Q7g is not a prerequisite.** Q7g only asks whether a future product or order import is also CSV-only. The Revision 5 review also found the confirm command replayable against a later row set, and the fee tie rule limited to one file. Plan Revision 7 (final, 2026-11-29) resolves the review findings on this design (plan §20); the design stays Proposed — not approved until the approval named in PRODUCT.md §9 ("Approved with"). | Proposed — not approved |
| A57 | 2026-11-29 | **Phase 3 P15 approved with S1; Phase 3 P7 approved with S2 (2026-12-07).** Refund, delivery, expense and settings services do not write payout rows (P7; enforced by static guard in `tests/app/unit/static-guards.test.ts`). A payout-settings change sends the version it read (`max(updated_at)` formatted in SQL with six fractional digits and compared in SQL). An applied change sets `updated_at` to `GREATEST(clock_timestamp(), previous maximum + 1 microsecond)` after the setting rows are locked (`R0a FOR UPDATE`) and before the audit. The same values are a no-op with no audit. A stale token with different values answers 409 `SETTINGS_VERSION_CONFLICT` and writes nothing. Lock order for the settings update is the two setting rows, then `lockTenantForWrite`. | P15 approved and implemented (S1); P7 approved and implemented (S2, 2026-12-07) |
| A58 | 2026-12-07 | **Phase 3 S2: payout eligibility and expected batches (Q4a, Q4b, Q7b, Q7f, Q9; P1, P2, P6, P7, P11, P12; U1, U2, U5 accepted).** On-demand chunked evaluator (`POST /api/v1/payouts/evaluate`), expected batch list and detail (`GET /api/v1/payouts/batches`, `GET /api/v1/payouts/batches/[batchId]`), versioned manual hold and release (`POST /api/v1/payouts/orders/[orderId]/hold`, `/release`), `/app/payouts` and `/app/payouts/[batchId]` pages, and the Expected payout panel on `/app/orders/[orderId]`. Exposes `payout_eligibility`, `payout_batches` and `payout_batch_items` through tenant-scoped DAL modules (`18` exposed, `16` unexposed). In-place rescheduling preserves `payout_batch_items.id`; zero-net orders log `PAYOUT_EXCLUDED_ZERO_NET` once and create no payout rows; zero-expected unfrozen items are excluded and restored when refund reversals make expected positive; frozen items reject `ON_HOLD` with 409 `PAYOUT_ITEM_FROZEN` and never move on settings changes; Missing badge activates on day 8 after `expected_payout_date`. Zero ledger postings; no schema or migration change. | Approved (owner); implemented and verified locally |

## 10. Open conflicts and decisions (do not resolve without the owner)

| ID | Conflict or decision | Status |
| --- | --- | --- |
| C1 | Test framework (System Architecture §2/§12 vs `node:test`) | **Resolved** 2026-11-25 by A15 |
| C2 | API style (versioned Route Handlers vs Server Actions) | **Resolved** 2026-11-25 by A16 |
| C3 | Password hashing on Workers Free | **Resolved** 2026-11-25 by A19 (hosting split); provider validation pending |
| C4 | Configuration module / dependency injection | **Resolved** 2026-11-25 by A17 |
| C5 | Rate-limit storage | **Resolved** 2026-11-25 by A18 |
| C6 | Worker bundle size limit (sources conflict) | Open; measure with `wrangler deploy --dry-run` at deployment |
| C7 | Auth Node host: commercial-use terms, reliability, cold starts, memory (≥ ~32 MiB per concurrent hash) and the trusted client-IP header | Open; deployment milestone (§2.2) |
| C-2 | Browser QA against `next start` requires an https origin, and a browser talking to plain HTTP would be refused. Phase 3 plan conflict. The three options are Q14. None is chosen | Open (Q14). Proposed front: Phase 3 P14, recorded in STATUS.md B14, not approved |
| C-3 | The approved D25 deposit wording (a net credit is principal minus fee) does not by itself say how a withdrawal total debit is split. Phase 3 plan conflict. The withdrawal reading is Q7h and is not approved | Open (Q7h) |

**Frozen-schema limits (recorded from the Phase 3 plan; U1, U2 and U5 explicitly accepted by owner on 2026-12-07 as architectural technical debt).** Migrations 0000–0009 stay frozen. Migration 0010 is not approved. These limits are why Q9, Q12 and Q13 cannot be answered by assuming the database will enforce them:

| # | Limit | Why the frozen schema cannot close it |
| --- | --- | --- |
| U1 | Removing a freeze marker and every allocation and linked settlement out of band | Nothing else records the freeze, so the item looks unfrozen (**accepted 2026-12-07 as architectural technical debt**) |
| U2 | Tampering with or deleting audit-backed state (freeze markers, request records, successor links, mirrored settlement links) | `audit_logs` has no immutability trigger (**accepted 2026-12-07 as architectural technical debt**) |
| U3 | Uniqueness of request records and withdrawal successors | No unique constraint. The proposal relies on application locks |
| U4 | Settlement links stored inside key strings | No link columns |
| U5 | The refund basis of an item frozen without a marker | It cannot be reconstructed (**accepted 2026-12-07 as architectural technical debt**) |

The pre-existing expense-category lock upgrade is outside Phase 3. Phase 3 does not claim application-wide deadlock safety.

## 11. Redirects for removed documents

These files were consolidated into the baseline documents on 2026-11-25. Older references remain in frozen SQL and in the owner reference documents.

| Old reference | Now in |
| --- | --- |
| `docs/Financial_Posting_Rules.md` (cited in migrations 0001/0005 and `src/db/sql/financial-*.sql`; System Architecture §"Database hardening implementation note"; ERD §18) | §4 |
| `docs/Shipment_Tracking.md` (System Architecture note; ERD §18) | §4.7 |
| `docs/Better_Auth_Compatibility.md`, `Better_Auth_Compatibility_Review.md` (ERD §3; System Architecture note) | §3.2, §8 |
| `tests/fixtures/better-auth-1.6.3.json` (removed 2026-11-25; its four core models are identical in the replacement) | `tests/fixtures/better-auth-1.7.25.json`, §8 |
| `docs/Cloudflare_Compatibility_Review.md` | §2, §8 |
| `docs/Authentication_and_Tenant_Security_Plan.md` | §5, §7.2 |
| `docs/Database_Schema_Audit.md`, `Financial_Hardening_Review.md`, `Integrity_Followup_Review.md` | §3, §4, §9 |
| `docs/Database_Integration_Test_Report.md`, `Database_Phase_Handoff.md`, `Application_Development_Handoff.md` | [STATUS.md](STATUS.md) |
| `tests/README.md` (ERD §18) | [DEVELOPMENT.md](DEVELOPMENT.md) §4–5 |
