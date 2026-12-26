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
 * failed delivery is retried normally.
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
export const memoryEventStore = (options: MemoryEventStoreOptions = {}): StripeEventStore => {
  const maxEntries = options.maxEntries ?? 1000
  // Map value = expiry epoch ms; insertion order lets us evict the oldest first.
  const seen = new Map<string, number>()
  return {
    claim: async (eventId, ttlSeconds) => {
      const expiry = seen.get(eventId)
      if (expiry !== undefined && expiry > Date.now()) return false
      seen.delete(eventId)
      seen.set(eventId, Date.now() + ttlSeconds * 1000)
      if (seen.size > maxEntries) {
        const oldest = seen.keys().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }
      return true
    },
    release: async (eventId) => {
      seen.delete(eventId)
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
 * Event store on Cloudflare D1. `claim` is a single upsert statement, which
 * SQLite runs atomically: it inserts the id, or takes over a row whose
 * `expires_at` has passed, and leaves a live row untouched.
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
): StripeEventStore => {
  const table = options.table ?? 'stripe_events'
  if (!SQL_IDENTIFIER.test(table)) {
    throw new Error(
      `hono-stripe: invalid d1EventStore table name "${table}". Use letters, digits and underscores only.`,
    )
  }
  const keyPrefix = options.keyPrefix ?? 'stripe:evt:'
  const claimSql = `INSERT INTO ${table} (id, expires_at) VALUES (?, unixepoch() + ?) ON CONFLICT(id) DO UPDATE SET expires_at = excluded.expires_at WHERE ${table}.expires_at <= unixepoch()`
  const releaseSql = `DELETE FROM ${table} WHERE id = ?`
  return {
    claim: async (eventId, ttlSeconds) => {
      const res = await db
        .prepare(claimSql)
        .bind(keyPrefix + eventId, ttlSeconds)
        .run()
      return res.meta.changes > 0
    },
    release: async (eventId) => {
      await db
        .prepare(releaseSql)
        .bind(keyPrefix + eventId)
        .run()
    },
  }
}
