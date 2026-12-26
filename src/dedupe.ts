/**
 * Deduplication of Stripe webhook deliveries.
 *
 * Stripe retries webhook delivery until it receives a 2xx response — for up to
 * ~3 days — and may also deliver the same event to multiple endpoints. Any
 * handler with side effects (billing state, emails, provisioning) should treat
 * delivery as at-least-once and ignore repeats of the same `event.id`.
 *
 * A {@link StripeEventStore} atomically claims an event id before the handler
 * runs, so concurrent deliveries of the same event cannot both execute it. The
 * claim is released if the handler throws or returns a non-2xx response, so a
 * failed delivery is retried normally. A {@link StripeEventLeaseStore} also
 * tells an event in progress from a processed one, so an event whose delivery
 * crashed, or could not be released, is still retried.
 */

/**
 * Storage backend for processed Stripe event ids.
 *
 * `claim` MUST be atomic: of any number of concurrent callers claiming the same
 * id, exactly one gets `true` (a conditional insert, `SET NX`, a Durable
 * Object, a unique-key `INSERT`, …). Eventually consistent stores such as
 * Workers KV cannot provide this and are NOT suitable.
 *
 * Both methods must reject when they fail. A `claim` error propagates as a 500
 * so Stripe retries the delivery (fail-closed); a store that silently drops it
 * would double-process events, which is the worse failure mode for payments. A
 * `release` error is retried twice, then logged with the event id.
 */
export interface StripeEventStore {
  /**
   * Atomically claim `eventId`. Resolves `true` if this caller acquired it,
   * `false` if it is already claimed (in flight or processed).
   * `ttlSeconds` is a hint for stores that support expiry.
   */
  claim(eventId: string, ttlSeconds: number): Promise<boolean>
  /**
   * Release a claim after the handler failed, so Stripe's retry can run it
   * again. Called again if it rejects, so releasing twice must be harmless.
   */
  release(eventId: string): Promise<void>
}

/** What {@link StripeEventLeaseStore.start} found. */
export type StripeEventStart = 'started' | 'processing' | 'done'

/**
 * A {@link StripeEventStore} that tells an event in progress from a processed
 * one. `stripeWebhook` uses these three methods instead of `claim` and
 * `release` when a store has them, as {@link d1EventStore} and
 * {@link memoryEventStore} do.
 *
 * A delivery holds the event for a short lease. If it crashes, or the store
 * fails while it gives up, the lease runs out and a later retry from Stripe
 * runs the handler: until then retries are refused, not acknowledged.
 *
 * All methods must reject when they fail.
 */
export interface StripeEventLeaseStore extends StripeEventStore {
  /**
   * Atomically start processing `eventId`, unless it is processed (`'done'`) or
   * another delivery's lease is live (`'processing'`). Of any number of
   * concurrent callers, exactly one gets `'started'`.
   */
  start(eventId: string, leaseSeconds: number): Promise<StripeEventStart>
  /**
   * Record `eventId` as processed for `ttlSeconds`. Called again if it rejects,
   * so completing twice must be harmless.
   */
  complete(eventId: string, ttlSeconds: number): Promise<void>
  /**
   * End the lease after the handler failed. Not called once the lease has
   * expired, nor again if it rejects: by then another delivery may hold it.
   */
  abandon(eventId: string): Promise<void>
}

// Event ids never contain a colon, so this cannot collide with another event.
const processingKey = (eventId: string): string => `${eventId}:processing`

export interface MemoryEventStoreOptions {
  /** Store capacity. Oldest entries are evicted when exceeded. Default: 1000. */
  maxEntries?: number
}

/**
 * In-memory event store — for development and single-isolate workloads.
 *
 * Atomic within one isolate/process only (claim is synchronous). Not suitable
 * for production on Workers (no cross-isolate coordination): use
 * {@link d1EventStore}, or implement {@link StripeEventStore} on another store
 * with atomic conditional writes, such as a Durable Object.
 */
export const memoryEventStore = (options: MemoryEventStoreOptions = {}): StripeEventLeaseStore => {
  const maxEntries = options.maxEntries ?? 1000
  // Map value = expiry epoch ms; insertion order lets us evict the oldest first.
  const seen = new Map<string, number>()
  const isLive = (key: string): boolean => (seen.get(key) ?? 0) > Date.now()
  const put = (key: string, ttlSeconds: number): void => {
    seen.delete(key)
    seen.set(key, Date.now() + ttlSeconds * 1000)
    if (seen.size > maxEntries) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
  }
  return {
    claim: async (eventId, ttlSeconds) => {
      if (isLive(eventId)) return false
      put(eventId, ttlSeconds)
      return true
    },
    release: async (eventId) => {
      seen.delete(eventId)
    },
    start: async (eventId, leaseSeconds) => {
      if (isLive(eventId)) return 'done'
      if (isLive(processingKey(eventId))) return 'processing'
      put(processingKey(eventId), leaseSeconds)
      return 'started'
    },
    complete: async (eventId, ttlSeconds) => {
      seen.delete(processingKey(eventId))
      put(eventId, ttlSeconds)
    },
    abandon: async (eventId) => {
      seen.delete(processingKey(eventId))
    },
  }
}

/**
 * The slice of Cloudflare's `D1Database` that {@link d1EventStore} calls.
 * Structural, so hono-stripe needs no `@cloudflare/workers-types` dependency.
 */
export interface D1DatabaseLike {
  prepare(query: string): {
    bind(...values: unknown[]): {
      run(): Promise<{ meta: { changes: number } }>
    }
  }
}

export interface D1EventStoreOptions {
  /** Table holding claimed event ids. Default: `stripe_events`. */
  table?: string
  /** Prefix for stored ids. Default: `stripe:evt:`. */
  keyPrefix?: string
}

const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Event store on Cloudflare D1. `start` and `claim` are single upsert
 * statements, which SQLite runs atomically: they insert the id, or take over a
 * row whose `expires_at` has passed, and leave a live row untouched. An event in
 * progress has a row of its own, `<id>:processing`.
 *
 * Create the table once (e.g. in a D1 migration):
 *
 * ```sql
 * CREATE TABLE IF NOT EXISTS stripe_events (
 *   id TEXT PRIMARY KEY,
 *   expires_at INTEGER NOT NULL
 * );
 * ```
 *
 * @throws {Error} if `table` is not a plain SQL identifier (it is interpolated
 * into the SQL).
 *
 * @example
 * ```ts
 * stripeWebhook<AppEnv>({
 *   dedupe: (c) => d1EventStore(c.env.DB),
 *   on: { ... },
 * })
 * ```
 */
export const d1EventStore = (
  db: D1DatabaseLike,
  options: D1EventStoreOptions = {},
): StripeEventLeaseStore => {
  const table = options.table ?? 'stripe_events'
  if (!SQL_IDENTIFIER.test(table)) {
    throw new Error(
      `hono-stripe: invalid d1EventStore table name "${table}". Use letters, digits and underscores only.`,
    )
  }
  const keyPrefix = options.keyPrefix ?? 'stripe:evt:'
  const insert = `INSERT INTO ${table} (id, expires_at)`
  const upsert = 'ON CONFLICT(id) DO UPDATE SET expires_at = excluded.expires_at'
  // Takes an id that is absent or expired, unless the event is done.
  const takeSql = `${insert} SELECT ?, unixepoch() + ? WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND expires_at > unixepoch()) ${upsert} WHERE ${table}.expires_at <= unixepoch()`
  // Changes nothing; the number of matched rows says whether the event is done.
  const isDoneSql = `UPDATE ${table} SET expires_at = expires_at WHERE id = ? AND expires_at > unixepoch()`
  // Records the event and expires its lease in one statement.
  const completeSql = `${insert} VALUES (?, unixepoch() + ?), (?, 0) ${upsert}`
  const deleteSql = `DELETE FROM ${table} WHERE id = ?`

  /** Runs one statement and tells whether it matched any row. */
  const run = async (sql: string, ...values: unknown[]): Promise<boolean> => {
    const res = await db
      .prepare(sql)
      .bind(...values)
      .run()
    return res.meta.changes > 0
  }
  const doneId = (eventId: string): string => keyPrefix + eventId
  const leaseId = (eventId: string): string => keyPrefix + processingKey(eventId)

  return {
    claim: (eventId, ttlSeconds) => run(takeSql, doneId(eventId), ttlSeconds, doneId(eventId)),
    release: async (eventId) => {
      await run(deleteSql, doneId(eventId))
    },
    start: async (eventId, leaseSeconds) => {
      // unixepoch() drops the fraction of the current second. One more second keeps
      // the lease from ending before `leaseSeconds` have passed.
      if (await run(takeSql, leaseId(eventId), leaseSeconds + 1, doneId(eventId))) return 'started'
      return (await run(isDoneSql, doneId(eventId))) ? 'done' : 'processing'
    },
    complete: async (eventId, ttlSeconds) => {
      await run(completeSql, doneId(eventId), ttlSeconds, leaseId(eventId))
    },
    abandon: async (eventId) => {
      await run(deleteSql, leaseId(eventId))
    },
  }
}
