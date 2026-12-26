import type { Context } from 'hono'

/**
 * Result of a guarded subscription upsert. Mirrors the verified write
 * decision in spec/quint/billing_sync_2ev.qnt:
 * - `written`: stored (new row, or strictly newer lastEventCreated).
 * - `stale`:   skipped — stored row has a newer lastEventCreated.
 * - `tie`:     skipped — same lastEventCreated. The sync engine re-reads
 *   the subscription from the API and writes it with `ifRevision`.
 * - `conflict`: skipped — `ifRevision` was given and the stored row changed
 *   since that revision was read (spec/quint/billing_refetch.qnt).
 */
export type SubscriptionWriteResult = 'written' | 'stale' | 'tie' | 'conflict'

export interface BillingCustomerRow {
  /** Application-side user id (1:1 with a Stripe customer). */
  userId: string
  stripeCustomerId: string
  /** Full Stripe.Customer object. */
  raw: unknown | null
  createdAt: number
  updatedAt: number
}

export interface BillingSubscriptionRow {
  /** Stripe subscription id (`sub_...`). */
  id: string
  /** Denormalized owner — lets entitlement answer with a single-table read. */
  userId: string
  stripeCustomerId: string
  /** Stripe status literal, stored verbatim. */
  status: string
  /** All item price ids on the subscription. */
  priceIds: string[]
  quantity: number | null
  /** Max of items[].current_period_end (Basil moved it onto items). */
  currentPeriodEnd: number | null
  cancelAtPeriodEnd: boolean
  canceledAt: number | null
  trialEnd: number | null
  endedAt: number | null
  /** event.created that produced this row — the ordering guard. */
  lastEventCreated: number
  /**
   * Bumped by the store on every change to the row, including a re-link.
   * Assigned by the store: the value on a row passed to
   * `upsertSubscription` is ignored.
   */
  revision?: number
  /** Full Stripe.Subscription object. */
  raw: unknown | null
  createdAt: number
  updatedAt: number
}

export interface UpsertSubscriptionOptions {
  /**
   * Compare-and-set in place of the lastEventCreated guard: write only if
   * the stored row still has this revision (`null`: only if no row exists),
   * otherwise report `conflict`. Read the revision BEFORE fetching from the
   * Stripe API, so a response can never overwrite a row written after the
   * fetch began. `lastEventCreated` never moves backwards.
   */
  ifRevision?: number | null
}

/**
 * Storage boundary for the billing mirror. `sqlBillingStore` is the
 * correctness-complete adapter (atomic guard); `memoryBillingStore` is for
 * dev/tests.
 */
export interface BillingStore {
  /**
   * Insert a customer row. An already stored `stripeCustomerId` keeps its
   * owner (only `raw` / `updatedAt` change — use `relinkCustomer` to
   * re-owner). If the user owns a different customer, that row is displaced.
   */
  upsertCustomer(row: BillingCustomerRow): Promise<void>
  upsertSubscription(
    row: BillingSubscriptionRow,
    options?: UpsertSubscriptionOptions,
  ): Promise<SubscriptionWriteResult>
  getSubscription(id: string): Promise<BillingSubscriptionRow | null>
  getSubscriptionsByUserId(userId: string): Promise<BillingSubscriptionRow[]>
  getCustomerByUserId(userId: string): Promise<BillingCustomerRow | null>
  getCustomerByStripeId(stripeCustomerId: string): Promise<BillingCustomerRow | null>
  /**
   * Re-owner a customer and cascade userId to all its subscription rows.
   * `SqlExecutor` has no transaction primitive, so a reader may briefly
   * observe a partially applied relink. The call is idempotent and repairs
   * a partial one: the checkout handler runs it on every delivery, so
   * Stripe's retry finishes the cascade.
   * If the target userId already owns a different customer row, that row
   * is displaced (1:1 user↔customer) and left unlinked. An unknown
   * `stripeCustomerId` changes nothing.
   */
  relinkCustomer(stripeCustomerId: string, userId: string): Promise<void>
}

export type BillingStoreResolver = BillingStore | ((c: Context) => BillingStore)

export const resolveBillingStore = (store: BillingStoreResolver, c: Context): BillingStore =>
  typeof store === 'function' ? store(c) : store
