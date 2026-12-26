import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type D1DatabaseLike, d1EventStore, memoryEventStore } from '../src/dedupe'

const SCHEMA = 'CREATE TABLE stripe_events (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)'
const TTL = 60

// D1 is SQLite, so the store's SQL runs for real against an in-memory database
// behind a D1-shaped adapter.
const sqliteD1 = (schema = SCHEMA) => {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(schema)
  const d1: D1DatabaseLike = {
    prepare: (sql) => ({
      bind: (...values) => ({
        run: async () => {
          const { changes } = sqlite.prepare(sql).run(...(values as SQLInputValue[]))
          return { meta: { changes: Number(changes) } }
        },
      }),
    }),
  }
  return { sqlite, d1 }
}

describe('memoryEventStore', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('holds a claim for ttlSeconds, then lets one new claim take over', async () => {
    const store = memoryEventStore()
    expect(await store.claim('evt_1', TTL)).toBe(true)

    vi.advanceTimersByTime(TTL * 1000 - 1)
    expect(await store.claim('evt_1', TTL)).toBe(false)

    vi.advanceTimersByTime(1)
    expect(await store.claim('evt_1', TTL)).toBe(true)
    expect(await store.claim('evt_1', TTL)).toBe(false)
  })

  it('evicts only the oldest id once maxEntries is exceeded', async () => {
    const store = memoryEventStore({ maxEntries: 2 })
    await store.claim('evt_1', TTL)
    await store.claim('evt_2', TTL)
    expect(await store.claim('evt_1', TTL)).toBe(false)

    await store.claim('evt_3', TTL)

    expect(await store.claim('evt_2', TTL)).toBe(false)
    expect(await store.claim('evt_3', TTL)).toBe(false)
    expect(await store.claim('evt_1', TTL)).toBe(true)
  })

  it('counts an id claimed again after expiry as the newest', async () => {
    const store = memoryEventStore({ maxEntries: 2 })
    await store.claim('evt_1', 1)
    await store.claim('evt_2', TTL)
    vi.advanceTimersByTime(1000)
    await store.claim('evt_1', TTL)

    await store.claim('evt_3', TTL)

    expect(await store.claim('evt_1', TTL)).toBe(false)
    expect(await store.claim('evt_2', TTL)).toBe(true)
  })

  it('keeps 1000 ids by default', async () => {
    const store = memoryEventStore()
    for (let i = 1; i <= 1000; i++) await store.claim(`evt_${i}`, TTL)
    expect(await store.claim('evt_1', TTL)).toBe(false)

    await store.claim('evt_1001', TTL)

    expect(await store.claim('evt_2', TTL)).toBe(false)
    expect(await store.claim('evt_1', TTL)).toBe(true)
  })
})

describe('d1EventStore', () => {
  it('lets only the first claim of an event id win', async () => {
    const store = d1EventStore(sqliteD1().d1)
    expect(await store.claim('evt_1', TTL)).toBe(true)
    expect(await store.claim('evt_1', TTL)).toBe(false)
    expect(await store.claim('evt_2', TTL)).toBe(true)
  })

  it('makes a released id claimable again', async () => {
    const store = d1EventStore(sqliteD1().d1)
    await store.claim('evt_1', TTL)
    await store.release('evt_1')
    expect(await store.claim('evt_1', TTL)).toBe(true)
    expect(await store.claim('evt_1', TTL)).toBe(false)
  })

  it('takes over an expired claim', async () => {
    const { sqlite, d1 } = sqliteD1()
    const store = d1EventStore(d1)
    await store.claim('evt_1', TTL)
    sqlite.exec('UPDATE stripe_events SET expires_at = unixepoch() - 1')

    expect(await store.claim('evt_1', TTL)).toBe(true)
    expect(await store.claim('evt_1', TTL)).toBe(false)
  })

  it('stores prefixed ids in the configured table', async () => {
    const { sqlite, d1 } = sqliteD1(
      'CREATE TABLE webhook_claims (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)',
    )
    const store = d1EventStore(d1, { table: 'webhook_claims', keyPrefix: 'acct_1:' })
    await store.claim('evt_1', TTL)
    expect(sqlite.prepare('SELECT id FROM webhook_claims').all()).toEqual([{ id: 'acct_1:evt_1' }])
  })

  it('stores ids as stripe:evt:<id> by default, expiring ttlSeconds from now', async () => {
    const { sqlite, d1 } = sqliteD1()
    await d1EventStore(d1).claim('evt_1', TTL)
    const row = sqlite
      .prepare('SELECT id, expires_at - unixepoch() AS remaining FROM stripe_events')
      .get() as { id: string; remaining: number }
    expect(row.id).toBe('stripe:evt:evt_1')
    // The clock can tick between the two statements.
    expect(row.remaining).toBeLessThanOrEqual(TTL)
    expect(row.remaining).toBeGreaterThanOrEqual(TTL - 2)
  })

  it('surfaces database errors from claim and release', async () => {
    const { sqlite, d1 } = sqliteD1()
    const store = d1EventStore(d1)
    sqlite.exec('DROP TABLE stripe_events')
    await expect(store.claim('evt_1', TTL)).rejects.toThrow(/no such table/)
    await expect(store.release('evt_1')).rejects.toThrow(/no such table/)
  })

  it('rejects a table name that is not a plain identifier', () => {
    const { d1 } = sqliteD1()
    expect(() => d1EventStore(d1, { table: 'stripe_events; DROP TABLE users' })).toThrow(
      /invalid d1EventStore table name/,
    )
  })

  it.each(['users; stripe_events', '1events', ''])('rejects the table name "%s"', (table) => {
    const { d1 } = sqliteD1()
    expect(() => d1EventStore(d1, { table })).toThrow(/invalid d1EventStore table name/)
  })
})

describe.each([
  ['memoryEventStore', () => memoryEventStore()],
  ['d1EventStore', () => d1EventStore(sqliteD1().d1)],
])('leases of %s', (_name, createStore) => {
  it('lets one delivery start an event until it is abandoned', async () => {
    const store = createStore()
    expect(await store.start('evt_1', TTL)).toBe('started')
    expect(await store.start('evt_1', TTL)).toBe('processing')
    expect(await store.start('evt_2', TTL)).toBe('started')

    await store.abandon('evt_1')
    expect(await store.start('evt_1', TTL)).toBe('started')
    expect(await store.start('evt_2', TTL)).toBe('processing')
  })

  it('reports a completed event as done, also after a late abandon', async () => {
    const store = createStore()
    await store.start('evt_1', TTL)
    await store.complete('evt_1', TTL)
    await store.complete('evt_1', TTL)
    await store.abandon('evt_1')

    expect(await store.start('evt_1', TTL)).toBe('done')
    expect(await store.claim('evt_1', TTL)).toBe(false)
  })

  it('takes over an expired lease', async () => {
    const store = createStore()
    await store.start('evt_1', -1)
    expect(await store.start('evt_1', TTL)).toBe('started')
    expect(await store.start('evt_1', TTL)).toBe('processing')
  })

  it('starts an event again once its record expires, even within the lease', async () => {
    const store = createStore()
    await store.start('evt_1', TTL)
    await store.complete('evt_1', 0)
    expect(await store.start('evt_1', TTL)).toBe('started')
  })

  it('treats an event claimed by an earlier release as done', async () => {
    const store = createStore()
    await store.claim('evt_1', TTL)
    expect(await store.start('evt_1', TTL)).toBe('done')
  })
})

describe('leases in D1', () => {
  it('holds a lease for at least leaseSeconds, although D1 counts whole seconds', async () => {
    const { sqlite, d1 } = sqliteD1()
    const startedAt = Date.now()
    await d1EventStore(d1).start('evt_1', 10)

    const row = sqlite.prepare('SELECT expires_at FROM stripe_events').get()
    expect(Number(row?.expires_at) * 1000).toBeGreaterThanOrEqual(startedAt + 10_000)
    expect(Number(row?.expires_at) * 1000).toBeLessThanOrEqual(Date.now() + 11_000)
  })

  it('keeps the record for ttlSeconds and leaves the lease row to be pruned', async () => {
    const { sqlite, d1 } = sqliteD1()
    const store = d1EventStore(d1)
    const rows = () =>
      sqlite
        .prepare('SELECT id, expires_at - unixepoch() AS remaining FROM stripe_events ORDER BY id')
        .all() as { id: string; remaining: number }[]

    await store.start('evt_1', 30)
    expect(rows()).toMatchObject([{ id: 'stripe:evt:evt_1:processing' }])
    expect(rows()[0]?.remaining).toBeGreaterThanOrEqual(29)
    expect(rows()[0]?.remaining).toBeLessThanOrEqual(31)

    await store.complete('evt_1', TTL)
    sqlite.exec('DELETE FROM stripe_events WHERE expires_at <= unixepoch()')
    expect(rows()).toMatchObject([{ id: 'stripe:evt:evt_1' }])
    expect(rows()[0]?.remaining).toBeGreaterThanOrEqual(TTL - 2)
    expect(rows()[0]?.remaining).toBeLessThanOrEqual(TTL)
  })

  it('surfaces database errors', async () => {
    const { sqlite, d1 } = sqliteD1()
    const store = d1EventStore(d1)
    sqlite.exec('DROP TABLE stripe_events')
    await expect(store.start('evt_1', TTL)).rejects.toThrow(/no such table/)
    await expect(store.complete('evt_1', TTL)).rejects.toThrow(/no such table/)
    await expect(store.abandon('evt_1')).rejects.toThrow(/no such table/)
  })
})
