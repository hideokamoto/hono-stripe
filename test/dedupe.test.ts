import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { type D1DatabaseLike, d1EventStore } from '../src/dedupe'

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

  it('rejects a table name that is not a plain identifier', () => {
    const { d1 } = sqliteD1()
    expect(() => d1EventStore(d1, { table: 'stripe_events; DROP TABLE users' })).toThrow(
      /invalid d1EventStore table name/,
    )
  })
})
