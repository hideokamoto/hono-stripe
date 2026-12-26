import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type Stripe from 'stripe'
import { describe, expect, it, vi } from 'vitest'
import { BILLING_SCHEMA_SQLITE } from '../src/billing/schema'
import { memoryBillingStore } from '../src/billing/store/memory'
import { sqlBillingStore } from '../src/billing/store/sql'
import { billingSyncHandlers, mapSubscription } from '../src/billing/sync'
import type { BillingStore, BillingSubscriptionRow } from '../src/billing/types'

/**
 * Spec-vector replay tests.
 *
 * Every fixture in test/fixtures/sync/ is an action schedule extracted from a
 * Quint MBT trace of spec/quint/billing_sync_2ev.qnt — the schedules include
 * the exact interleavings that produce counterexamples for the losing write
 * policies. The implementation encodes the verified policy
 * (fetch + lastEventCreated guard + refetch-on-tie, atomic store), so EVERY
 * atomic schedule must converge to the final truth.
 *
 * Regenerate with:
 *   quint run spec/quint/billing_sync_2ev.qnt --mbt \
 *     --out-itf=/tmp/traces/m_{#}.itf.json --n-traces=10000 --max-steps=12
 *   node spec/tools/itf2vector.mjs /tmp/traces test/fixtures/sync
 */

interface Vector {
  name: string
  policy: string
  storeAtomic: boolean
  snapshots: Record<string, number>
  events: string[]
  final: { truth: number; mirrorVersion: number; mirrorCreated: number; quiescent: boolean }
}

const vectors: Vector[] = readdirSync(join(__dirname, 'fixtures/sync'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(__dirname, 'fixtures/sync', f), 'utf8')))

/** A Stripe.Subscription carrying a hidden truth marker in testVersion. */
const makeSub = (version: number) =>
  ({
    id: 'sub_1',
    object: 'subscription',
    customer: 'cus_1',
    status: 'active',
    metadata: { user_id: 'u1' },
    items: {
      object: 'list',
      data: [
        {
          id: 'si_1',
          price: { id: 'price_pro' },
          quantity: 1,
          current_period_end: 1_700_000_000 + version,
        },
      ],
    },
    cancel_at_period_end: false,
    canceled_at: null,
    trial_end: null,
    ended_at: null,
    testVersion: version,
  }) as unknown as Stripe.Subscription

const makeEvent = <E extends Stripe.Event>(seq: number): E =>
  ({
    id: `evt_${seq}`,
    type: 'customer.subscription.updated',
    created: 1, // both events share the same second — the tie case
    data: { object: { id: 'sub_1' } },
  }) as unknown as E

const getMirror = async (store: BillingStore): Promise<BillingSubscriptionRow | null> => {
  const subs = await store.getSubscriptionsByUserId('u1')
  return subs[0] ?? null
}

const versionOf = (row: BillingSubscriptionRow | null): number =>
  (row?.raw as { testVersion?: number } | null | undefined)?.testVersion ?? -1

/**
 * Replay one schedule against the real sync engine.
 *
 * Model mapping:
 * - `emit`        → Stripe-side truth advances (next retrieve sees new data)
 * - `deliverN`    → start the real handler; its retrieve is deferred,
 *                   capturing a snapshot of truth at deliver time (the model's
 *                   snapshot-at-handler-start semantics)
 * - `finishN`     → resolve handler N's retrieve; its write lands now
 * - refetches (tie) resolve immediately with the CURRENT truth — the
 *   model's `truthNow` at commit time.
 */
const replayAtomic = async (vector: Vector, store: BillingStore) => {
  let truth = 0
  const handlers = billingSyncHandlers({ store })

  // deliverQueue: seqs whose initial retrieve is outstanding.
  const deliverQueue: number[] = []
  const deferredByEvent = new Map<
    number,
    { captured: number; resolve: (s: Stripe.Subscription) => void }
  >()
  const retrieve = vi.fn((_id: string) => {
    const seq = deliverQueue[0]
    if (seq !== undefined) {
      deliverQueue.shift()
      const captured = truth
      return new Promise<Stripe.Subscription>((resolve) => {
        deferredByEvent.set(seq, { captured, resolve })
      })
    }
    return Promise.resolve(makeSub(truth))
  })
  const stripe = { subscriptions: { retrieve } } as unknown as Stripe
  const c = { get: (k: string) => (k === 'stripe' ? stripe : undefined) } as never

  const handlerPromises = new Map<number, Promise<unknown>>()
  const mirrorLog: Array<{ step: string; version: number; truth: number }> = []

  for (const action of vector.events) {
    if (action === 'emit') {
      truth += 1
      continue
    }
    const deliver = action.match(/^deliver(\d)$/)
    if (deliver) {
      const seq = Number(deliver[1])
      deliverQueue.push(seq)
      const handler = handlers['customer.subscription.updated']
      if (!handler) throw new Error('missing subscription.updated handler')
      handlerPromises.set(
        seq,
        Promise.resolve(handler(makeEvent<Stripe.CustomerSubscriptionUpdatedEvent>(seq), c)),
      )
      continue
    }
    const finish = action.match(/^finish(\d)$/)
    if (finish) {
      const seq = Number(finish[1])
      const d = deferredByEvent.get(seq)
      if (!d) throw new Error(`${vector.name}: finish${seq} before deliver`)
      d.resolve(makeSub(d.captured))
      await handlerPromises.get(seq)
      mirrorLog.push({ step: action, version: versionOf(await getMirror(store)), truth })
      continue
    }
    // KV-phase actions are replayed by the kv store test, not here.
    if (/^(begin|commit)\d$/.test(action))
      throw new Error(`${vector.name}: KV action in atomic replay`)
    throw new Error(`${vector.name}: unknown action ${action}`)
  }
  await Promise.all(handlerPromises.values())
  return { store, mirrorLog, retrieve }
}

const makeSqliteStore = (): BillingStore => {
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

describe('sync vectors (spec/quint/billing_sync_2ev.qnt)', () => {
  const atomic = vectors.filter((v) => v.storeAtomic)
  it('has coverage', () => expect(atomic.length).toBeGreaterThanOrEqual(5))

  const backends = [
    ['memory', () => memoryBillingStore()],
    ['sqlite', makeSqliteStore],
  ] as const

  for (const [name, makeStore] of backends) {
    describe(`on ${name}`, () => {
      for (const vector of atomic) {
        it(`${vector.name} [${vector.policy} trace] converges at quiescence`, async () => {
          const { store, mirrorLog } = await replayAtomic(vector, makeStore())
          // Every schedule must converge: verified invariant transplanted to code.
          expect(versionOf(await getMirror(store)), vector.events.join(' ')).toBe(2)
          // neverAhead: at no step is the mirror beyond Stripe's truth at that step.
          for (const s of mirrorLog) expect(s.version, s.step).toBeLessThanOrEqual(s.truth)
        })
      }
    })
  }
})

describe('tie refetch (spec/quint/billing_refetch.qnt)', () => {
  for (const [name, makeStore] of [
    ['memory', () => memoryBillingStore()],
    ['sqlite', makeSqliteStore],
  ] as const) {
    it(`a slow refetch never overwrites a newer row — ${name}`, async () => {
      const store = makeStore()
      await store.upsertSubscription(mapSubscription(makeSub(1), 'u1', 1))
      let truth = 2
      let releaseSlow = () => {}
      let markSlowStarted = () => {}
      const slowStarted = new Promise<void>((resolve) => {
        markSlowStarted = resolve
      })
      let calls = 0
      const retrieve = vi.fn(() => {
        const sub = makeSub(truth)
        calls += 1
        if (calls !== 2) return Promise.resolve(sub)
        markSlowStarted()
        return new Promise<Stripe.Subscription>((resolve) => {
          releaseSlow = () => resolve(sub)
        })
      })
      const stripe = { subscriptions: { retrieve } } as unknown as Stripe
      const c = { get: () => stripe } as never
      const handler = billingSyncHandlers({ store })['customer.subscription.updated']
      const tied = handler?.(makeEvent<Stripe.CustomerSubscriptionUpdatedEvent>(1), c)
      await slowStarted
      truth = 3
      await handler?.({ ...makeEvent<Stripe.CustomerSubscriptionUpdatedEvent>(2), created: 2 }, c)
      releaseSlow()
      await tied
      const row = await store.getSubscription('sub_1')
      expect(versionOf(row)).toBe(3)
      expect(row?.lastEventCreated).toBe(2)
    })
  }

  it('gives up with an error (so Stripe redelivers) when the row never settles', async () => {
    const store = memoryBillingStore()
    await store.upsertSubscription(mapSubscription(makeSub(1), 'u1', 1))
    const stripe = {
      subscriptions: {
        retrieve: vi.fn(async () => {
          const revision = (await store.getSubscription('sub_1'))?.revision
          await store.upsertSubscription(mapSubscription(makeSub(1), 'u1', 1), {
            ifRevision: revision,
          })
          return makeSub(1)
        }),
      },
    } as unknown as Stripe
    const handler = billingSyncHandlers({ store })['customer.subscription.updated']
    await expect(
      handler?.(makeEvent<Stripe.CustomerSubscriptionUpdatedEvent>(1), {
        get: () => stripe,
      } as never),
    ).rejects.toThrow('kept changing')
  })
})

describe('sync engine — userId rules (spec/alloy/billing_link.als)', () => {
  it('does not write a subscription whose userId is unresolvable', async () => {
    const store = memoryBillingStore()
    const warn = vi.fn()
    const handlers = billingSyncHandlers({ store, warn })
    const sub = { ...makeSub(1), metadata: {} }
    const stripe = {
      subscriptions: { retrieve: vi.fn().mockResolvedValue(sub) },
      customers: {
        retrieve: vi.fn().mockResolvedValue({ id: 'cus_1', deleted: false, metadata: {} }),
      },
    } as unknown as Stripe
    const c = { get: () => stripe } as never
    await handlers['customer.subscription.created']?.(
      makeEvent<Stripe.CustomerSubscriptionCreatedEvent>(1),
      c,
    )
    expect(await store.getSubscriptionsByUserId('u1')).toHaveLength(0)
    expect(warn).toHaveBeenCalled()
  })

  it('userId resolution order: client_reference_id > session.metadata > subscription.metadata > customer.metadata', async () => {
    const store = memoryBillingStore()
    const handlers = billingSyncHandlers({ store })
    const stripe = {
      subscriptions: { retrieve: vi.fn().mockResolvedValue(makeSub(1)) },
      customers: {
        retrieve: vi
          .fn()
          .mockResolvedValue({ id: 'cus_1', deleted: false, metadata: { user_id: 'u_meta' } }),
      },
    } as unknown as Stripe
    const c = { get: () => stripe } as never
    const session = {
      id: 'cs_1',
      mode: 'subscription',
      client_reference_id: 'u_ref',
      metadata: { user_id: 'u_session' },
      customer: 'cus_1',
      subscription: { id: 'sub_1', metadata: { user_id: 'u_sub' } },
    }
    const event = {
      id: 'evt_c',
      type: 'checkout.session.completed',
      created: 5,
      data: { object: session },
    } as unknown as Stripe.CheckoutSessionCompletedEvent
    await handlers['checkout.session.completed']?.(event, c)
    expect((await store.getCustomerByUserId('u_ref'))?.stripeCustomerId).toBe('cus_1')
    // The subscription's own metadata says u1 — the resolved owner still wins,
    // now and on later subscription events.
    expect((await store.getSubscription('sub_1'))?.userId).toBe('u_ref')
    await handlers['customer.subscription.updated']?.(
      { ...makeEvent<Stripe.CustomerSubscriptionUpdatedEvent>(9), created: 9 },
      c,
    )
    expect((await store.getSubscription('sub_1'))?.userId).toBe('u_ref')
  })

  it('checkout re-owns a subscription row that arrived first, and repairs a partial relink', async () => {
    const store = memoryBillingStore()
    const handlers = billingSyncHandlers({ store })
    const stripe = {
      subscriptions: { retrieve: vi.fn().mockResolvedValue(makeSub(1)) },
    } as unknown as Stripe
    const c = { get: () => stripe } as never
    await handlers['customer.subscription.created']?.(
      { ...makeEvent<Stripe.CustomerSubscriptionCreatedEvent>(1), created: 7 },
      c,
    )
    expect((await store.getSubscription('sub_1'))?.userId).toBe('u1')
    const event = {
      id: 'evt_c',
      type: 'checkout.session.completed',
      created: 5, // older than the stored row: the sync itself is stale
      data: {
        object: {
          id: 'cs_1',
          mode: 'subscription',
          client_reference_id: 'u_ref',
          customer: 'cus_1',
          subscription: 'sub_1',
        },
      },
    } as unknown as Stripe.CheckoutSessionCompletedEvent
    const cascade = store.relinkCustomer
    store.relinkCustomer = vi.fn().mockRejectedValueOnce(new Error('db down'))
    await expect(handlers['checkout.session.completed']?.(event, c)).rejects.toThrow('db down')
    store.relinkCustomer = cascade
    await handlers['checkout.session.completed']?.(event, c) // Stripe's retry
    expect((await store.getSubscription('sub_1'))?.userId).toBe('u_ref')
  })

  it('re-owns a new row when the customer is relinked during the sync', async () => {
    const store = memoryBillingStore()
    const now = { raw: null, createdAt: 0, updatedAt: 0 }
    await store.upsertCustomer({ userId: 'u1', stripeCustomerId: 'cus_1', ...now })
    const upsert = store.upsertSubscription
    store.upsertSubscription = vi.fn(upsert).mockImplementationOnce(async (row, options) => {
      // Lands after the owner was read and before the first insert.
      await store.relinkCustomer('cus_1', 'u2')
      return upsert(row, options)
    })
    const stripe = {
      subscriptions: { retrieve: vi.fn().mockResolvedValue(makeSub(1)) },
    } as unknown as Stripe
    await billingSyncHandlers({ store })['customer.subscription.created']?.(
      makeEvent<Stripe.CustomerSubscriptionCreatedEvent>(1),
      { get: () => stripe } as never,
    )
    expect((await store.getSubscription('sub_1'))?.userId).toBe('u2')
  })

  it('keeps the stored owner over subscription metadata once the customer is unlinked', async () => {
    const store = memoryBillingStore()
    await store.upsertSubscription(mapSubscription(makeSub(1), 'u_ref', 1))
    const stripe = {
      subscriptions: { retrieve: vi.fn().mockResolvedValue(makeSub(2)) },
    } as unknown as Stripe
    await billingSyncHandlers({ store })['customer.subscription.updated']?.(
      { ...makeEvent<Stripe.CustomerSubscriptionUpdatedEvent>(2), created: 2 },
      { get: () => stripe } as never,
    )
    expect(await store.getSubscription('sub_1')).toMatchObject({
      userId: 'u_ref',
      lastEventCreated: 2,
    })
  })

  it('fetches the remaining items of a subscription with more than one page', async () => {
    const store = memoryBillingStore()
    const sub = makeSub(1)
    const items = ['price_a', 'price_pro'].map((id) => ({ id: `si_${id}`, price: { id } }))
    const list = vi.fn(() => ({ autoPagingToArray: async () => items }))
    const stripe = {
      subscriptions: {
        retrieve: vi.fn().mockResolvedValue({
          ...sub,
          items: { ...sub.items, data: items.slice(0, 1), has_more: true },
        }),
      },
      subscriptionItems: { list },
    } as unknown as Stripe
    await billingSyncHandlers({ store })['customer.subscription.created']?.(
      makeEvent<Stripe.CustomerSubscriptionCreatedEvent>(1),
      { get: () => stripe } as never,
    )
    expect(list).toHaveBeenCalledWith({ subscription: 'sub_1', limit: 100 })
    expect((await store.getSubscription('sub_1'))?.priceIds).toEqual(['price_a', 'price_pro'])
  })

  it('keeps syncing a subscription whose customer was displaced', async () => {
    const store = memoryBillingStore()
    const handlers = billingSyncHandlers({ store })
    await store.upsertSubscription(
      mapSubscription({ ...makeSub(1), metadata: {} } as Stripe.Subscription, 'u1', 1),
    )
    const stripe = {
      subscriptions: {
        retrieve: vi.fn().mockResolvedValue({ ...makeSub(2), metadata: {}, status: 'canceled' }),
      },
    } as unknown as Stripe
    await handlers['customer.subscription.deleted']?.(
      { ...makeEvent<Stripe.CustomerSubscriptionDeletedEvent>(2), created: 2 },
      { get: () => stripe } as never,
    )
    expect(await store.getSubscription('sub_1')).toMatchObject({ userId: 'u1', status: 'canceled' })
  })

  it('resolves userId from subscription.metadata when the session carries only a subscription id', async () => {
    // Real webhook payloads are not expanded — session.subscription is a
    // bare id, so the spec's third tier needs an API read to be reachable.
    const store = memoryBillingStore()
    const handlers = billingSyncHandlers({ store })
    const sub = { ...makeSub(1), metadata: { user_id: 'u_sub' } }
    const stripe = {
      subscriptions: { retrieve: vi.fn().mockResolvedValue(sub) },
      customers: {
        retrieve: vi.fn().mockResolvedValue({ id: 'cus_1', deleted: false, metadata: {} }),
      },
    } as unknown as Stripe
    const c = { get: () => stripe } as never
    const session = {
      id: 'cs_1',
      mode: 'subscription',
      client_reference_id: null,
      metadata: {},
      customer: 'cus_1',
      subscription: 'sub_1', // string, not expanded — the production shape
    }
    const event = {
      id: 'evt_s',
      type: 'checkout.session.completed',
      created: 5,
      data: { object: session },
    } as unknown as Stripe.CheckoutSessionCompletedEvent
    await handlers['checkout.session.completed']?.(event, c)
    expect(stripe.subscriptions.retrieve).toHaveBeenCalled()
    expect((await store.getCustomerByUserId('u_sub'))?.stripeCustomerId).toBe('cus_1')
  })

  it('resolves userId from customer.metadata via the store last', async () => {
    const store = memoryBillingStore()
    const handlers = billingSyncHandlers({ store })
    const stripe = {
      subscriptions: { retrieve: vi.fn().mockResolvedValue({ ...makeSub(1), metadata: {} }) },
      customers: {
        retrieve: vi
          .fn()
          .mockResolvedValue({ id: 'cus_1', deleted: false, metadata: { user_id: 'u_cus' } }),
      },
    } as unknown as Stripe
    const c = { get: () => stripe } as never
    const session = {
      id: 'cs_1',
      mode: 'subscription',
      client_reference_id: null,
      metadata: {},
      customer: 'cus_1',
      subscription: 'sub_1',
    }
    const event = {
      id: 'evt_cu',
      type: 'checkout.session.completed',
      created: 5,
      data: { object: session },
    } as unknown as Stripe.CheckoutSessionCompletedEvent
    await handlers['checkout.session.completed']?.(event, c)
    expect((await store.getCustomerByUserId('u_cus'))?.stripeCustomerId).toBe('cus_1')
  })

  it('mapSubscription sums quantities across items', async () => {
    const multiItem = {
      ...makeSub(1),
      items: {
        object: 'list',
        data: [
          { id: 'si_1', price: { id: 'price_a' }, quantity: 2, current_period_end: 1_700_000_000 },
          { id: 'si_2', price: { id: 'price_b' }, quantity: 5, current_period_end: 1_700_000_001 },
        ],
      },
    } as unknown as Stripe.Subscription
    expect(mapSubscription(multiItem, 'u1', 0).quantity).toBe(7)
    expect(mapSubscription(multiItem, 'u1', 0).priceIds).toEqual(['price_a', 'price_b'])
  })
})
