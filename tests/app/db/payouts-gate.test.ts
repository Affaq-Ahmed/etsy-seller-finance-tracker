import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import type { AppContainer } from '@/server/container';
import { hasTestDatabase } from '../support/database';
import { createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';
import { makeOrder, openRaw } from '../support/phase2';
import { assertPhase3Invariants } from '../support/phase3-invariants';

describe.skipIf(!hasTestDatabase)('payouts schema gate (Phase 3 S2)', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let user: OnboardedUser;

  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    user = await registerAndOnboard(app, 'Payouts Gate Shop', 'payouts-gate');
  });

  afterAll(async () => {
    if (hasTestDatabase && raw && user) {
      await assertPhase3Invariants(raw, { tenantIds: [user.tenant.accountId] });
    }
    await raw?.end();
    await app?.close();
  });

  it('accepts delay 0 in payout_eligibility (eligibility_date = delivered_at), rejects < delivered_at, and has no lock trigger', async () => {
    const triggers = await raw`
      SELECT t.tgname AS name
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'payout_eligibility' AND NOT t.tgisinternal`;
    expect(triggers).toHaveLength(0);

    const order = await makeOrder(app, user, { netPayableAmount: '45.00' });
    const tenantId = user.tenant.accountId;

    await raw.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      await q`
        INSERT INTO payout_eligibility (account_id, order_id, delivered_at, eligibility_date, status, evaluated_at)
        VALUES (${tenantId}::uuid, ${order.order.id}::uuid, '2026-12-01T10:00:00Z'::timestamptz, '2026-12-01T10:00:00Z'::timestamptz, 'ELIGIBLE', clock_timestamp())`;
      await expect(q`
        INSERT INTO payout_eligibility (account_id, order_id, delivered_at, eligibility_date, status)
        VALUES (${tenantId}::uuid, ${order.order.id}::uuid, '2026-12-01T10:00:00Z'::timestamptz, '2026-12-01T10:00:00Z'::timestamptz, 'ELIGIBLE')`).rejects.toThrow(/payout_eligibility_order_uq|duplicate key/i);
      throw new Error('rollback');
    }).catch((err: Error) => {
      if (err.message !== 'rollback') throw err;
    });

    await expect(raw`
      INSERT INTO payout_eligibility (account_id, order_id, delivered_at, eligibility_date, status)
      VALUES (${tenantId}::uuid, ${order.order.id}::uuid, '2026-12-01T10:00:00Z'::timestamptz, '2026-12-01T09:59:59Z'::timestamptz, 'PENDING')`).rejects.toThrow(/eligibility_date_valid/i);
  });

  it('accepts a 0.0000 batch item in the schema CHECK and enforces batch total = items at COMMIT', async () => {
    const order = await makeOrder(app, user, { netPayableAmount: '25.00' });
    const tenantId = user.tenant.accountId;

    // Valid 0.0000 item in a 0.0000 batch passes the schema CHECK (Q4b excludes 0.00 items in the service).
    await raw.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [batch] = await q`
        INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
        VALUES (${tenantId}::uuid, '2026-12-14'::date, 'EXPECTED', '0.0000', 'USD')
        RETURNING id::text AS id`;
      await q`
        INSERT INTO payout_batch_items (account_id, payout_batch_id, order_id, expected_amount, currency)
        VALUES (${tenantId}::uuid, ${batch!.id}::uuid, ${order.order.id}::uuid, '0.0000', 'USD')`;
      await q`SET CONSTRAINTS ALL IMMEDIATE`;
      throw new Error('rollback');
    }).catch((err: Error) => {
      if (err.message !== 'rollback') throw err;
    });

    // Mismatched batch total fails the deferred constraint at COMMIT.
    await expect(raw.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [batch] = await q`
        INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
        VALUES (${tenantId}::uuid, '2026-12-21'::date, 'EXPECTED', '50.0000', 'USD')
        RETURNING id::text AS id`;
      await q`
        INSERT INTO payout_batch_items (account_id, payout_batch_id, order_id, expected_amount, currency)
        VALUES (${tenantId}::uuid, ${batch!.id}::uuid, ${order.order.id}::uuid, '25.0000', 'USD')`;
    })).rejects.toThrow(/Expected payout total must equal its item amounts/i);
  });

  it('enforces one active batch per (date, currency), frees the slot on CANCELLED, and refuses an order in two active batches', async () => {
    const order = await makeOrder(app, user, { netPayableAmount: '30.00' });
    const tenantId = user.tenant.accountId;

    // Duplicate active (date, currency) rejected.
    await expect(raw.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      await q`
        INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
        VALUES (${tenantId}::uuid, '2026-12-28'::date, 'EXPECTED', '0.0000', 'USD')`;
      await q`
        INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
        VALUES (${tenantId}::uuid, '2026-12-28'::date, 'EXPECTED', '0.0000', 'USD')`;
    })).rejects.toThrow(/payout_batches_schedule_uq|duplicate key/i);

    // CANCELLED frees the (date, currency) slot for a new EXPECTED batch.
    await raw.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [first] = await q`
        INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
        VALUES (${tenantId}::uuid, '2027-01-04'::date, 'EXPECTED', '0.0000', 'USD')
        RETURNING id::text AS id`;
      await q`UPDATE payout_batches SET status = 'CANCELLED', expected_total_amount = '0.0000' WHERE id = ${first!.id}::uuid`;
      await q`
        INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
        VALUES (${tenantId}::uuid, '2027-01-04'::date, 'EXPECTED', '0.0000', 'USD')`;
      await q`SET CONSTRAINTS ALL IMMEDIATE`;
      throw new Error('rollback');
    }).catch((err: Error) => {
      if (err.message !== 'rollback') throw err;
    });

    // An order in two active batches is refused by the deferred check.
    await expect(raw.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [b1] = await q`
        INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
        VALUES (${tenantId}::uuid, '2027-01-11'::date, 'EXPECTED', '30.0000', 'USD')
        RETURNING id::text AS id`;
      const [b2] = await q`
        INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
        VALUES (${tenantId}::uuid, '2027-01-18'::date, 'EXPECTED', '30.0000', 'USD')
        RETURNING id::text AS id`;
      await q`
        INSERT INTO payout_batch_items (account_id, payout_batch_id, order_id, expected_amount, currency)
        VALUES (${tenantId}::uuid, ${b1!.id}::uuid, ${order.order.id}::uuid, '30.0000', 'USD')`;
      await q`
        INSERT INTO payout_batch_items (account_id, payout_batch_id, order_id, expected_amount, currency)
        VALUES (${tenantId}::uuid, ${b2!.id}::uuid, ${order.order.id}::uuid, '30.0000', 'USD')`;
    })).rejects.toThrow(/An order cannot appear in multiple active payout batches/i);
  });
});
