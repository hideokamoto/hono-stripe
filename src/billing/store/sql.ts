import type {
  BillingCustomerRow,
  BillingStore,
  BillingSubscriptionRow,
  SubscriptionWriteResult,
  UpsertSubscriptionOptions,
} from '../types'

/**
 * Minimal database handle: executes SQL and returns result rows as objects.
 * Covers D1 (`env.DB.prepare().bind().all()`), better-sqlite3, postgres.js,
 * pg.Pool, libsql — wrap whatever driver you already use.
 */
export type SqlExecutor = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>

export type SqlDialect = 'sqlite' | 'pg'

export interface SqlBillingStoreOptions {
  dialect?: SqlDialect
  /** Table name overrides if you prefix billing tables. */
  tables?: { customers?: string; subscriptions?: string }
}

const nowSeconds = () => Math.floor(Date.now() / 1000)

/**
 * SQL-backed BillingStore — the correctness-complete adapter. The ordering
 * guard runs inside the database as
 * `INSERT ... ON CONFLICT DO UPDATE ... WHERE excluded.last_event_created >
 * stored.last_event_created`, so the check-and-write is atomic. This is the
 * store the sync protocol is proven to converge under
 * (spec/quint/billing_sync_2ev.qnt).
 */
export const sqlBillingStore = (
  execute: SqlExecutor,
  options: SqlBillingStoreOptions = {},
): BillingStore => {
  const dialect = options.dialect ?? 'sqlite'
  const ph = (i: number) => (dialect === 'pg' ? `$${i + 1}` : '?')
  const params = (n: number) => Array.from({ length: n }, (_, i) => ph(i)).join(', ')
  const customersTable = options.tables?.customers ?? 'stripe_customers'
  const subscriptionsTable = options.tables?.subscriptions ?? 'stripe_subscriptions'

  const SUB_COLS = [
    'id',
    'user_id',
    'stripe_customer_id',
    'status',
    'price_ids',
    'quantity',
    'current_period_end',
    'cancel_at_period_end',
    'canceled_at',
    'trial_end',
    'ended_at',
    'last_event_created',
    'raw',
    'created_at',
    'updated_at',
  ] as const

  const subParams = (r: BillingSubscriptionRow): unknown[] => [
    r.id,
    r.userId,
    r.stripeCustomerId,
    r.status,
    JSON.stringify(r.priceIds),
    r.quantity,
    r.currentPeriodEnd,
    dialect === 'pg' ? r.cancelAtPeriodEnd : r.cancelAtPeriodEnd ? 1 : 0,
    r.canceledAt,
    r.trialEnd,
    r.endedAt,
    r.lastEventCreated,
    toJson(r.raw),
    r.createdAt,
    r.updatedAt,
  ]

  // node-pg deserializes BIGINT/int8 as string — normalize every numeric
  // column or the event guard and tie classification compare '10' === 10.
  const num = (v: unknown): number | null => (v == null ? null : Number(v))

  const fromJson = (v: unknown): unknown => (typeof v === 'string' ? JSON.parse(v) : (v ?? null))
  const toJson = (v: unknown): string | null => (v == null ? null : JSON.stringify(v))

  const select = (table: string, column: string, value: string) =>
    execute(`SELECT * FROM ${table} WHERE ${column} = ${ph(0)}`, [value])

  const toSubRow = (r: Record<string, unknown>): BillingSubscriptionRow => ({
    id: r.id as string,
    userId: r.user_id as string,
    stripeCustomerId: r.stripe_customer_id as string,
    status: r.status as string,
    priceIds: fromJson(r.price_ids) as string[],
    quantity: num(r.quantity),
    currentPeriodEnd: num(r.current_period_end),
    cancelAtPeriodEnd: Boolean(r.cancel_at_period_end),
    canceledAt: num(r.canceled_at),
    trialEnd: num(r.trial_end),
    endedAt: num(r.ended_at),
    lastEventCreated: Number(r.last_event_created),
    revision: Number(r.revision),
    raw: fromJson(r.raw),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  })

  const toCustomerRow = (r: Record<string, unknown>): BillingCustomerRow => ({
    userId: r.user_id as string,
    stripeCustomerId: r.stripe_customer_id as string,
    raw: fromJson(r.raw),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  })

  const upsertSubscription = async (
    row: BillingSubscriptionRow,
    options?: UpsertSubscriptionOptions,
  ): Promise<SubscriptionWriteResult> => {
    const ifRevision = options?.ifRevision
    // last_event_created always takes the max so an `ifRevision` write for
    // an older event cannot regress the guard. Scalar max differs by
    // dialect: sqlite MAX(a,b), pg GREATEST(a,b).
    const maxFn = dialect === 'pg' ? 'GREATEST' : 'MAX'
    const setClauses = SUB_COLS.filter((c) => c !== 'id' && c !== 'created_at')
      .map((c) =>
        c === 'last_event_created'
          ? `${c} = ${maxFn}(${subscriptionsTable}.${c}, excluded.${c})`
          : `${c} = excluded.${c}`,
      )
      .concat(`revision = ${subscriptionsTable}.revision + 1`)
      .join(', ')
    // A numeric revision expects a row; the INSERT below would create one.
    // Rows are never deleted, so one found here still exists at the write.
    if (ifRevision != null && !(await select(subscriptionsTable, 'id', row.id)).length) {
      return 'conflict'
    }
    const values = subParams(row)
    let guard = `excluded.last_event_created > ${subscriptionsTable}.last_event_created`
    if (ifRevision !== undefined) {
      // A null revision expects no row, and equals none that exists.
      guard = `${subscriptionsTable}.revision = ${ph(values.length)}`
      values.push(ifRevision)
    }
    const written = await execute(
      `INSERT INTO ${subscriptionsTable} (${SUB_COLS.join(', ')})
       VALUES (${params(SUB_COLS.length)})
       ON CONFLICT (id) DO UPDATE SET ${setClauses} WHERE ${guard}
       RETURNING id`,
      values,
    )
    if (written.length > 0) return 'written'
    if (ifRevision !== undefined) return 'conflict'
    // Guard skipped the write — classify stale vs same-second tie.
    const [stored] = await select(subscriptionsTable, 'id', row.id)
    return stored && Number(stored.last_event_created) === row.lastEventCreated ? 'tie' : 'stale'
  }

  // user_id is the PRIMARY KEY (1:1 user↔customer): drop the row the user
  // already owns for another customer, or the write that follows violates it.
  // `when` limits that to calls whose write will really move the user.
  const displaceCustomerOf = (userId: string, stripeCustomerId: string, when: string) =>
    execute(
      `DELETE FROM ${customersTable}
       WHERE user_id = ${ph(0)} AND stripe_customer_id <> ${ph(1)}
       AND ${when} (SELECT 1 FROM ${customersTable} WHERE stripe_customer_id = ${ph(2)})`,
      [userId, stripeCustomerId, stripeCustomerId],
    )

  return {
    upsertCustomer: async (row) => {
      await displaceCustomerOf(row.userId, row.stripeCustomerId, 'NOT EXISTS')
      await execute(
        `INSERT INTO ${customersTable} (user_id, stripe_customer_id, raw, created_at, updated_at)
         VALUES (${params(5)})
         ON CONFLICT (stripe_customer_id) DO UPDATE SET
           raw = excluded.raw, updated_at = excluded.updated_at`,
        [row.userId, row.stripeCustomerId, toJson(row.raw), row.createdAt, row.updatedAt],
      )
    },
    upsertSubscription,
    getSubscription: async (id) => {
      const [row] = await select(subscriptionsTable, 'id', id)
      return row ? toSubRow(row) : null
    },
    getSubscriptionsByUserId: async (userId) =>
      (await select(subscriptionsTable, 'user_id', userId)).map(toSubRow),
    getCustomerByUserId: async (userId) => {
      const [row] = await select(customersTable, 'user_id', userId)
      return row ? toCustomerRow(row) : null
    },
    getCustomerByStripeId: async (stripeCustomerId) => {
      const [row] = await select(customersTable, 'stripe_customer_id', stripeCustomerId)
      return row ? toCustomerRow(row) : null
    },
    relinkCustomer: async (stripeCustomerId, userId) => {
      const now = nowSeconds()
      // The displaced stripe_customer_id is left unlinked. An unknown
      // source customer must not cost the target user their existing row.
      await displaceCustomerOf(userId, stripeCustomerId, 'EXISTS')
      await execute(
        `UPDATE ${customersTable} SET user_id = ${ph(0)}, updated_at = ${ph(1)}
         WHERE stripe_customer_id = ${ph(2)}`,
        [userId, now, stripeCustomerId],
      )
      // Cascade the owner stored now, not the argument: a concurrent relink
      // may have replaced it, and an unknown customer must change nothing.
      // Repeat until a pass finds nothing left to change, so a pass that ran
      // on an outdated snapshot is corrected by the next one.
      while (
        (
          await execute(
            `UPDATE ${subscriptionsTable}
             SET user_id = c.user_id, updated_at = ${ph(0)}, revision = revision + 1
             FROM ${customersTable} c
             WHERE c.stripe_customer_id = ${ph(1)}
             AND ${subscriptionsTable}.stripe_customer_id = c.stripe_customer_id
             AND ${subscriptionsTable}.user_id <> c.user_id
             RETURNING id`,
            [now, stripeCustomerId],
          )
        ).length
      );
    },
  }
}
