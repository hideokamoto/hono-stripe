import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { BILLING_SCHEMA_SQLITE } from '../src/billing/schema'
import { memoryBillingStore } from '../src/billing/store/memory'
import { sqlBillingStore } from '../src/billing/store/sql'
import type { BillingStore, BillingSubscriptionRow } from '../src/billing/types'

/**
 * The BillingStore contract — run against every adapter. The guard semantics
 * (written / stale / tie, force) are what the verified sync algorithm builds
 * on; an adapter that gets these wrong breaks the convergence proof.
 */
const describeBillingStoreContract = (name: string, makeStore: () => BillingStore) => {
  const row = (over: Partial<BillingSubscriptionRow> = {}): BillingSubscriptionRow => ({
    id: 'sub_1',
    userId: 'u1',
    stripeCustomerId: 'cus_1',
    status: 'active',
    priceIds: ['price_pro'],
    quantity: 1,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    canceledAt: null,
    trialEnd: null,
    endedAt: null,
    lastEventCreated: 10,
    raw: null,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  })
  const customer = {
    userId: 'u1',
    stripeCustomerId: 'cus_1',
    raw: null,
    createdAt: 0,
    updatedAt: 0,
  }

  describe(`BillingStore contract — ${name}`, () => {
    it('writes new rows and reports written/stale/tie per the event guard', async () => {
      const store = makeStore()
      expect(await store.upsertSubscription(row())).toBe('written')
      expect(await store.upsertSubscription(row({ lastEventCreated: 9 }))).toBe('stale')
      expect(await store.upsertSubscription(row({ lastEventCreated: 10 }))).toBe('tie')
      expect(await store.upsertSubscription(row({ lastEventCreated: 11 }))).toBe('written')
      expect((await store.getSubscriptionsByUserId('u1'))[0]?.lastEventCreated).toBe(11)
    })

    it('never lets an older event regress the row (the proven guard)', async () => {
      const store = makeStore()
      await store.upsertSubscription(row({ lastEventCreated: 10, status: 'trialing' }))
      await store.upsertSubscription(row({ lastEventCreated: 9, status: 'canceled' }))
      expect((await store.getSubscriptionsByUserId('u1'))[0]?.status).toBe('trialing')
    })

    it('ifRevision writes only when the row is unchanged since it was read', async () => {
      const store = makeStore()
      await store.upsertSubscription(row({ lastEventCreated: 10 }))
      const ifRevision = (await store.getSubscription('sub_1'))?.revision
      expect(ifRevision).toBeTypeOf('number')
      const canceled = row({ lastEventCreated: 10, status: 'canceled' })
      expect(await store.upsertSubscription(canceled, { ifRevision })).toBe('written')
      expect((await store.getSubscription('sub_1'))?.status).toBe('canceled')
      // The same revision again: the row moved on, so the response is refused.
      expect(await store.upsertSubscription(row({ lastEventCreated: 10 }), { ifRevision })).toBe(
        'conflict',
      )
      expect((await store.getSubscription('sub_1'))?.status).toBe('canceled')
    })

    it('ifRevision null inserts only when no row exists', async () => {
      const store = makeStore()
      expect(await store.upsertSubscription(row(), { ifRevision: null })).toBe('written')
      expect(
        await store.upsertSubscription(row({ status: 'canceled' }), { ifRevision: null }),
      ).toBe('conflict')
      expect((await store.getSubscription('sub_1'))?.status).toBe('active')
      expect(await store.getSubscription('sub_missing')).toBeNull()
    })

    it('a numeric ifRevision never creates a row', async () => {
      const store = makeStore()
      expect(await store.upsertSubscription(row(), { ifRevision: 1 })).toBe('conflict')
      expect(await store.getSubscription('sub_1')).toBeNull()
    })

    it('relinkCustomer invalidates a revision read before the owner changed', async () => {
      const store = makeStore()
      await store.upsertCustomer(customer)
      await store.upsertSubscription(row())
      const ifRevision = (await store.getSubscription('sub_1'))?.revision
      await store.relinkCustomer('cus_1', 'u2')
      expect(await store.upsertSubscription(row(), { ifRevision })).toBe('conflict')
      expect((await store.getSubscription('sub_1'))?.userId).toBe('u2')
    })

    it('upsertCustomer replaces the customer a user had before', async () => {
      const store = makeStore()
      await store.upsertCustomer(customer)
      await store.upsertCustomer({ ...customer, stripeCustomerId: 'cus_new' })
      expect((await store.getCustomerByUserId('u1'))?.stripeCustomerId).toBe('cus_new')
      expect(await store.getCustomerByStripeId('cus_1')).toBeNull()
    })

    it('upsertCustomer keeps the owner of an already stored customer', async () => {
      const store = makeStore()
      await store.upsertCustomer(customer)
      await store.upsertCustomer({ ...customer, userId: 'u2', stripeCustomerId: 'cus_2' })
      await store.upsertCustomer({ ...customer, userId: 'u2', raw: { v: 2 } })
      expect((await store.getCustomerByStripeId('cus_1'))?.userId).toBe('u1')
      expect((await store.getCustomerByStripeId('cus_1'))?.raw).toEqual({ v: 2 })
      expect((await store.getCustomerByUserId('u2'))?.stripeCustomerId).toBe('cus_2')
    })

    it('relinkCustomer with an unknown customer changes nothing', async () => {
      const store = makeStore()
      await store.upsertCustomer(customer)
      await store.relinkCustomer('cus_missing', 'u1')
      expect((await store.getCustomerByUserId('u1'))?.stripeCustomerId).toBe('cus_1')
    })

    it('relinkCustomer leaves the subscriptions of an unlinked customer alone', async () => {
      const store = makeStore()
      await store.upsertCustomer(customer)
      await store.upsertSubscription(row())
      await store.upsertCustomer({ ...customer, stripeCustomerId: 'cus_new' })
      await store.relinkCustomer('cus_1', 'u2')
      expect((await store.getSubscription('sub_1'))?.userId).toBe('u1')
    })

    it('customer upsert + lookup by both keys', async () => {
      const store = makeStore()
      await store.upsertCustomer(customer)
      expect((await store.getCustomerByUserId('u1'))?.stripeCustomerId).toBe('cus_1')
      expect((await store.getCustomerByStripeId('cus_1'))?.userId).toBe('u1')
    })

    it('relinkCustomer cascades userId to owned subscription rows', async () => {
      const store = makeStore()
      await store.upsertCustomer(customer)
      await store.upsertSubscription(row())
      await store.relinkCustomer('cus_1', 'u2')
      expect(await store.getSubscriptionsByUserId('u1')).toHaveLength(0)
      const relinked = await store.getSubscriptionsByUserId('u2')
      expect(relinked).toHaveLength(1)
      expect(relinked[0]?.userId).toBe('u2')
      expect((await store.getCustomerByStripeId('cus_1'))?.userId).toBe('u2')
    })

    it('relinkCustomer displaces a customer row already owned by the target user', async () => {
      const store = makeStore()
      await store.upsertCustomer(customer) // u1 -> cus_1
      await store.upsertCustomer({ ...customer, userId: 'u2', stripeCustomerId: 'cus_2' })
      await store.upsertSubscription(row({ stripeCustomerId: 'cus_2', userId: 'u2' }))
      // cus_2 re-owners to u1 — u1's previous row (cus_1) must be displaced
      // cleanly, with no stale stripe->user index entry left behind.
      await store.relinkCustomer('cus_2', 'u1')
      expect((await store.getCustomerByUserId('u1'))?.stripeCustomerId).toBe('cus_2')
      expect(await store.getCustomerByStripeId('cus_1')).toBeNull()
      expect((await store.getCustomerByStripeId('cus_2'))?.userId).toBe('u1')
      expect(await store.getSubscriptionsByUserId('u2')).toHaveLength(0)
      expect((await store.getSubscriptionsByUserId('u1'))[0]?.stripeCustomerId).toBe('cus_2')
    })

    it('ifRevision writes never regress lastEventCreated below the stored row', async () => {
      const store = makeStore()
      await store.upsertSubscription(row({ lastEventCreated: 200 }))
      const ifRevision = (await store.getSubscription('sub_1'))?.revision
      await store.upsertSubscription(row({ lastEventCreated: 100, status: 'canceled' }), {
        ifRevision,
      })
      const sub = await store.getSubscription('sub_1')
      expect(sub?.status).toBe('canceled')
      expect(sub?.lastEventCreated).toBe(200)
    })
  })
}

describeBillingStoreContract('memory', () => memoryBillingStore())

const sqliteStore = (): BillingStore => {
  const db = new Database(':memory:')
  db.exec(BILLING_SCHEMA_SQLITE)
  const execute = async (
    sql: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> => {
    const stmt = db.prepare(sql)
    const bound = params.map((p) =>
      typeof p === 'boolean'
        ? Number(p)
        : Array.isArray(p) || (p !== null && typeof p === 'object')
          ? JSON.stringify(p)
          : p,
    )
    if (/returning/i.test(sql) || /^\s*select/i.test(sql)) {
      return stmt.all(...(bound as never[])) as Record<string, unknown>[]
    }
    stmt.run(...(bound as never[]))
    return []
  }
  return sqlBillingStore(execute)
}

describeBillingStoreContract('sql (sqlite)', sqliteStore)

describe('sql store — pg-shaped rows (int8 arrives as string)', () => {
  // node-pg deserializes BIGINT as string. Simulate a driver that hands us
  // string-typed numerics — the adapter must normalize or the event guard
  // and tie classification silently break ('10' === 10 is false).
  const pgStringStore = (): BillingStore => {
    const db = new Database(':memory:')
    db.exec(BILLING_SCHEMA_SQLITE)
    const execute = async (
      sql: string,
      params: unknown[] = [],
    ): Promise<Record<string, unknown>[]> => {
      const stmt = db.prepare(sql)
      const bound = params.map((p) =>
        typeof p === 'boolean'
          ? Number(p)
          : Array.isArray(p) || (p !== null && typeof p === 'object')
            ? JSON.stringify(p)
            : p,
      )
      const rows =
        /returning/i.test(sql) || /^\s*select/i.test(sql)
          ? (stmt.all(...(bound as never[])) as Record<string, unknown>[])
          : (stmt.run(...(bound as never[])), [] as Record<string, unknown>[])
      return rows.map((r) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? String(v) : v]),
        ),
      )
    }
    return sqlBillingStore(execute)
  }

  const row = (over: Partial<BillingSubscriptionRow> = {}): BillingSubscriptionRow => ({
    id: 'sub_1',
    userId: 'u1',
    stripeCustomerId: 'cus_1',
    status: 'active',
    priceIds: ['price_pro'],
    quantity: 1,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    canceledAt: null,
    trialEnd: null,
    endedAt: null,
    lastEventCreated: 10,
    raw: null,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  })

  it('classifies same-second writes as tie (not stale) with string-typed last_event_created', async () => {
    const store = pgStringStore()
    expect(await store.upsertSubscription(row())).toBe('written')
    expect(await store.upsertSubscription(row())).toBe('tie')
    expect(await store.upsertSubscription(row({ lastEventCreated: 9 }))).toBe('stale')
    expect(await store.upsertSubscription(row({ lastEventCreated: 11 }))).toBe('written')
    // Reads normalize back to numbers too.
    expect((await store.getSubscriptionsByUserId('u1'))[0]?.lastEventCreated).toBe(11)
  })

  it('interleaved relinks of one customer leave a single owner', async () => {
    const db = new Database(':memory:')
    db.exec(BILLING_SCHEMA_SQLITE)
    let beforeCascade: (() => Promise<void>) | undefined
    const store = sqlBillingStore(async (sql, params = []) => {
      if (sql.includes('UPDATE stripe_subscriptions')) {
        const other = beforeCascade
        beforeCascade = undefined
        await other?.()
      }
      const bound = params.map((p) => (typeof p === 'boolean' ? Number(p) : p)) as never[]
      const stmt = db.prepare(sql)
      if (stmt.reader) return stmt.all(...bound) as Record<string, unknown>[]
      stmt.run(...bound)
      return []
    })
    await store.upsertCustomer({
      userId: 'u1',
      stripeCustomerId: 'cus_1',
      raw: null,
      createdAt: 0,
      updatedAt: 0,
    })
    await store.upsertSubscription(row())
    // Relink to u3 runs completely between u2's customer update and cascade.
    beforeCascade = () => store.relinkCustomer('cus_1', 'u3')
    await store.relinkCustomer('cus_1', 'u2')
    expect((await store.getCustomerByStripeId('cus_1'))?.userId).toBe('u3')
    expect((await store.getSubscription('sub_1'))?.userId).toBe('u3')
  })
})
