import type { Context } from 'hono'
import type Stripe from 'stripe'
import type { StripeWebhookHandlers } from '../webhooks'
import type { BillingStore, BillingStoreResolver, BillingSubscriptionRow } from './types'
import { resolveBillingStore } from './types'

export const DEFAULT_USER_ID_KEY = 'user_id'

export interface BillingSyncOptions {
  store: BillingStoreResolver
  /** Metadata key carrying the app user id. Default: `user_id`. */
  userIdKey?: string
  /** Custom user-id resolver; overrides the metadata convention. */
  resolveUserId?: (obj: { metadata?: Stripe.Metadata | null }) => string | null | undefined
  /** Sink for orphan-subscription reports. Default: console.warn. */
  warn?: (message: string) => void
}

const expand: { expand: string[] } = { expand: ['items.data.price'] }

export const getStripeFromContext = (c: Context): Stripe => {
  const stripe = c.get('stripe') as Stripe | undefined
  if (!stripe) {
    throw new Error('hono-stripe/billing: register stripeMiddleware() first.')
  }
  return stripe
}

const metadataOf = (
  obj: { metadata?: Stripe.Metadata | null } | string | null | undefined,
): Stripe.Metadata | undefined =>
  obj !== null && typeof obj === 'object' ? (obj.metadata ?? undefined) : undefined

const idOf = (ref: string | { id: string } | null | undefined): string | null =>
  typeof ref === 'string' ? ref : (ref?.id ?? null)

const resolveUserId = (
  opts: BillingSyncOptions,
  ...sources: Array<{ metadata?: Stripe.Metadata | null } | string | null | undefined>
): string | null => {
  const key = opts.userIdKey ?? DEFAULT_USER_ID_KEY
  for (const source of sources) {
    const metadata = metadataOf(source)
    if (!metadata) continue
    const resolved = opts.resolveUserId ? opts.resolveUserId({ metadata }) : metadata[key]
    if (resolved) return resolved
  }
  return null
}

/**
 * Map a Stripe.Subscription to a mirror row. Reads current_period_end from
 * subscription items (Basil moved it off the subscription object), falling
 * back to the legacy top-level field for pre-Basil payloads.
 */
export const mapSubscription = (
  sub: Stripe.Subscription,
  userId: string,
  lastEventCreated: number,
): BillingSubscriptionRow => {
  const items = sub.items?.data ?? []
  const itemPeriodEnd = items
    .map((i) => i.current_period_end)
    .filter((v): v is number => typeof v === 'number')
    .sort((a, b) => b - a)[0]
  const legacy = (sub as { current_period_end?: number | null }).current_period_end
  // Total units across items — single-item subs keep their quantity,
  // multi-item subs (plan + addons) keep the sum. `raw` retains per-item
  // granularity for consumers that need it.
  const quantities = items.map((i) => i.quantity).filter((q): q is number => typeof q === 'number')
  const now = Math.floor(Date.now() / 1000)
  return {
    id: sub.id,
    userId,
    stripeCustomerId: idOf(sub.customer) ?? '',
    status: sub.status,
    priceIds: items
      .map((i) => (typeof i.price === 'string' ? i.price : i.price?.id))
      .filter((v): v is string => typeof v === 'string'),
    quantity: quantities.length ? quantities.reduce((a, b) => a + b, 0) : null,
    currentPeriodEnd: itemPeriodEnd ?? legacy ?? null,
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    canceledAt: sub.canceled_at ?? null,
    trialEnd: sub.trial_end ?? null,
    endedAt: sub.ended_at ?? null,
    lastEventCreated,
    raw: sub,
    createdAt: now,
    updatedAt: now,
  }
}

type ResolvedBillingSyncOptions = Omit<BillingSyncOptions, 'store'> & {
  store: BillingStore
}

/** Last resort: customer.metadata on the Stripe side. */
const resolveUserIdViaApi = async (
  opts: ResolvedBillingSyncOptions,
  stripe: Stripe,
  customerId: string,
): Promise<string | null> => {
  const customer = await stripe.customers.retrieve(customerId)
  if (customer.deleted) return null
  return resolveUserId(opts, customer)
}

/**
 * Owner of a subscription. The customer link comes first: checkout already
 * applied the documented resolution order when it created the link, so
 * subscription metadata must not move the row to another user afterwards.
 * A displaced customer has no link left: its rows keep their stored owner.
 */
const resolveUserIdForSubscription = async (
  opts: ResolvedBillingSyncOptions,
  stripe: Stripe,
  sub: Stripe.Subscription,
  fallbackUserId?: string,
): Promise<string | null> => {
  const customerId = idOf(sub.customer)
  const linked = customerId ? await opts.store.getCustomerByStripeId(customerId) : null
  return (
    linked?.userId ||
    (await opts.store.getSubscription(sub.id))?.userId ||
    resolveUserId(opts, sub) ||
    fallbackUserId ||
    (customerId ? resolveUserIdViaApi(opts, stripe, customerId) : null)
  )
}

export const report = (opts: Pick<BillingSyncOptions, 'warn'>, message: string): void =>
  (opts.warn ?? console.warn)(`hono-stripe/billing: ${message}`)

const MAX_SYNC_ATTEMPTS = 6

export interface SyncSubscriptionOptions {
  /** Write whatever Stripe returns, even for an event older than the row. */
  reconcile?: boolean
  /** Owner to use when neither the customer link nor metadata names one. */
  fallbackUserId?: string
}

/**
 * The verified sync algorithm (spec/quint/billing_sync_2ev.qnt,
 * billing_refetch.qnt): retrieve -> guarded write. On a tie, read the row's
 * revision, retrieve again, and write only if the revision is unchanged — a
 * concurrent write means the response may be older than the row, so repeat.
 * Throws when it keeps losing: the webhook then fails and Stripe redelivers.
 *
 * Resolves to false when no owner is resolvable (nothing is written).
 */
export const syncSubscriptionFromApi = async (
  opts: ResolvedBillingSyncOptions,
  stripe: Stripe,
  subscriptionId: string,
  lastEventCreated: number,
  { reconcile, fallbackUserId }: SyncSubscriptionOptions = {},
): Promise<boolean> => {
  let compareAndSet = reconcile
  for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS; attempt++) {
    // Read before the retrieve — see UpsertSubscriptionOptions.ifRevision.
    const ifRevision = compareAndSet
      ? ((await opts.store.getSubscription(subscriptionId))?.revision ?? null)
      : undefined
    const sub = await stripe.subscriptions.retrieve(subscriptionId, expand)
    // The embedded item list is one page.
    if (sub.items?.has_more) {
      sub.items.data = await stripe.subscriptionItems
        .list({ subscription: sub.id, limit: 100 })
        .autoPagingToArray({ limit: 10000 })
    }
    const userId = await resolveUserIdForSubscription(opts, stripe, sub, fallbackUserId)
    if (!userId) {
      report(opts, `${subscriptionId} skipped: no resolvable userId.`)
      return false
    }
    const result = await opts.store.upsertSubscription(
      mapSubscription(sub, userId, lastEventCreated),
      { ifRevision },
    )
    if (result === 'stale') return true
    if (result === 'written') {
      // A relink between resolving the owner and this write had no row to
      // cascade to. One that happens after this read finds the row.
      const linked = await opts.store.getCustomerByStripeId(idOf(sub.customer) ?? '')
      if (!linked?.userId || linked.userId === userId) return true
    }
    compareAndSet = true
  }
  throw new Error(`hono-stripe/billing: ${subscriptionId} kept changing during sync.`)
}

/**
 * Webhook handlers mirroring subscription state. Spread into
 * `stripeWebhook({ on: ... })` or compose with `mergeWebhookHandlers`.
 * The handlers use `c.var.stripe`, which `stripeMiddleware` or
 * `stripeWebhook` sets.
 */
export const billingSyncHandlers = (opts: BillingSyncOptions): StripeWebhookHandlers => {
  const resolved = (c: Context): ResolvedBillingSyncOptions => ({
    ...opts,
    store: resolveBillingStore(opts.store, c),
  })
  const syncSub = async (
    event:
      | Stripe.CustomerSubscriptionCreatedEvent
      | Stripe.CustomerSubscriptionUpdatedEvent
      | Stripe.CustomerSubscriptionDeletedEvent,
    c: Context,
  ): Promise<void> => {
    await syncSubscriptionFromApi(
      resolved(c),
      getStripeFromContext(c),
      event.data.object.id,
      event.created,
    )
  }

  return {
    'checkout.session.completed': async (event, c) => {
      const session = event.data.object
      if (session.mode !== 'subscription') return
      const stripe = getStripeFromContext(c)
      const ro = resolved(c)
      const store = ro.store
      const customerId = idOf(session.customer)
      const subscriptionId = idOf(session.subscription)
      const linked = customerId ? await store.getCustomerByStripeId(customerId) : null
      // Resolution order (spec/alloy/billing_link.als):
      // client_reference_id > session.metadata > subscription.metadata >
      // customer.metadata. Webhook payloads are NOT expanded — subscription
      // and customer arrive as bare ids, so the last two tiers fall back to
      // API reads. `||` (not `??`): an empty client_reference_id must not
      // shadow the metadata tiers.
      const userId =
        session.client_reference_id ||
        resolveUserId(opts, session, session.subscription) ||
        (subscriptionId
          ? resolveUserId(opts, await stripe.subscriptions.retrieve(subscriptionId, expand))
          : null) ||
        resolveUserId(
          opts,
          session.customer as { metadata?: Stripe.Metadata | null } | string | null,
        ) ||
        linked?.userId ||
        (customerId ? await resolveUserIdViaApi(ro, stripe, customerId) : null)

      if (userId && customerId) {
        if (!linked) {
          const now = Math.floor(Date.now() / 1000)
          await store.upsertCustomer({
            userId,
            stripeCustomerId: customerId,
            raw:
              session.customer !== null && typeof session.customer === 'object'
                ? session.customer
                : null,
            createdAt: now,
            updatedAt: now,
          })
        }
        // Always relink, even for a new or unchanged link: it re-owners
        // subscription rows that arrived before this checkout, and finishes
        // a cascade that a previous delivery left half done.
        await store.relinkCustomer(customerId, userId)
      } else if (customerId) {
        report(opts, `${customerId} left unlinked: no resolvable userId.`)
      }

      if (subscriptionId) {
        await syncSubscriptionFromApi(ro, stripe, subscriptionId, event.created)
      }
    },
    'customer.subscription.created': syncSub,
    'customer.subscription.updated': syncSub,
    'customer.subscription.deleted': syncSub,
  }
}
