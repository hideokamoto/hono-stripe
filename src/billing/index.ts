import type { Context, MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { StripeWebhookHandlers } from '../webhooks'
import {
  type BillingEnv,
  type BillingState,
  type BillingVariables,
  DEFAULT_ENTITLED_STATUSES,
  type GetStateOptions,
  getBillingState,
  type PlansConfig,
  type RequirePlanOptions,
  requirePlanMiddleware,
} from './entitlement'
import {
  type BillingSyncOptions,
  billingSyncHandlers,
  DEFAULT_USER_ID_KEY,
  getStripeFromContext,
  mapSubscription,
  report,
  syncSubscriptionFromApi,
} from './sync'
import type { BillingStore, BillingStoreResolver, BillingSubscriptionRow } from './types'
import { resolveBillingStore } from './types'

export interface StripeBillingOptions {
  /**
   * Where the mirror lives. Pass `sqlBillingStore(...)` for the
   * correctness-complete adapter, `memoryBillingStore()` for dev/tests, or a
   * function resolving a store per request (Workers bindings).
   */
  store: BillingStoreResolver
  /** Plan name -> Stripe price id(s). */
  plans?: PlansConfig
  /**
   * Resolve the app user id from the request context (entitlement APIs).
   * Return null/undefined for unauthenticated requests — entitlement APIs
   * then respond 401 instead of crashing. A resolver that throws is treated
   * the same way (with a `warn`) so a missing upstream auth middleware
   * fails closed, not as a 500.
   */
  user?: (c: Context) => string | null | undefined | Promise<string | null | undefined>
  /** Metadata key carrying the user id through checkout. Default: `user_id`. */
  userIdKey?: string
  /** Sink for orphan / unlinked reports. Default: console.warn. */
  warn?: (message: string) => void
}

export interface StripeBilling {
  /** Typed handlers to merge into `stripeWebhook({ on: ... })`. */
  handlers: StripeWebhookHandlers
  /** Entitlement snapshot for the current request's user. */
  getState: (c: Context, options?: GetStateOptions) => Promise<BillingState>
  /** All mirrored subscriptions for the current request's user. */
  getSubscriptions: (c: Context) => Promise<BillingSubscriptionRow[]>
  /** Gate routes by plan. `['pro', 'team']` means any matching plan. */
  requirePlan: (plan: string | string[], options?: RequirePlanOptions) => MiddlewareHandler
  /** Populates `c.var.billing` for downstream handlers. */
  middleware: () => MiddlewareHandler
  /**
   * Fields to spread into checkout session params for userId linkage.
   * Pass your own keys via `extra` — they are merged in and the linkage
   * fields always win, so the userId link cannot be dropped by accident.
   */
  checkoutParams: (
    userId: string,
    extra?: {
      metadata?: Record<string, string>
      subscriptionMetadata?: Record<string, string>
    },
  ) => {
    client_reference_id: string
    metadata: Record<string, string>
    subscription_data: { metadata: Record<string, string> }
  }
  /** Reconcile the mirror against the Stripe API (KV best-effort recovery). */
  syncFromStripe: (c: Context, opts?: { userId?: string }) => Promise<{ synced: number }>
}

export const stripeBilling = (options: StripeBillingOptions): StripeBilling => {
  const userIdKey = options.userIdKey ?? DEFAULT_USER_ID_KEY
  const plans = options.plans ?? {}

  const storeOf = (c: Context): BillingStore => resolveBillingStore(options.store, c)

  const userIdOf = async (c: Context): Promise<string | null> => {
    if (!options.user) {
      throw new Error('hono-stripe/billing: no `user` option.')
    }
    try {
      return (await options.user(c)) || null
    } catch (err) {
      report(options, `user resolver threw, treated as unauthenticated: ${err}`)
      return null
    }
  }

  const requireUserId = async (c: Context): Promise<string> => {
    const userId = await userIdOf(c)
    if (userId === null) {
      throw new HTTPException(401, {
        message: 'hono-stripe/billing: unauthenticated.',
      })
    }
    return userId
  }

  const getState = async (c: Context, getStateOptions?: GetStateOptions): Promise<BillingState> =>
    getBillingState(storeOf(c), await requireUserId(c), plans, getStateOptions)

  // Reuse the state billing.middleware() or an earlier gate computed for this
  // request, unless it was computed for other statuses. Compared by reference:
  // a different array only costs a second read. Kept per factory, not read
  // from `c.var.billing`: another instance may have set that for another user.
  const states = new WeakMap<Context, BillingState>()
  const cachedOrGetState = async (
    c: Context,
    allowedStatuses: readonly string[] = DEFAULT_ENTITLED_STATUSES,
  ): Promise<BillingState> => {
    const cached = states.get(c)
    if (cached?.allowedStatuses === allowedStatuses) return cached
    const state = await getState(c, { allowedStatuses })
    states.set(c, state)
    return state
  }

  const billing: StripeBilling = {
    handlers: billingSyncHandlers({ store: options.store, userIdKey, warn: options.warn }),

    getState,

    getSubscriptions: async (c) => storeOf(c).getSubscriptionsByUserId(await requireUserId(c)),

    requirePlan: (plan, opts) =>
      requirePlanMiddleware(
        Array.isArray(plan) ? plan : [plan],
        (c) => cachedOrGetState(c, opts?.allowedStatuses),
        opts,
      ),

    middleware: () => async (c, next) => {
      c.set('billing', await cachedOrGetState(c))
      return next()
    },

    // Linkage keys come LAST so a caller's metadata can never shadow the
    // user id — dropping it silently orphans the subscription.
    checkoutParams: (userId, extra) => ({
      client_reference_id: userId,
      metadata: { ...extra?.metadata, [userIdKey]: userId },
      subscription_data: {
        metadata: { ...extra?.subscriptionMetadata, [userIdKey]: userId },
      },
    }),

    syncFromStripe: async (c, opts) => {
      const store = storeOf(c)
      const stripe = getStripeFromContext(c)
      const userId = opts?.userId ?? (await requireUserId(c))
      const [customer, subs] = await Promise.all([
        store.getCustomerByUserId(userId),
        store.getSubscriptionsByUserId(userId),
      ])
      // Subscriptions linked through their own metadata have no customer row,
      // so take the customers they belong to as well.
      const customerIds = new Set(subs.map((s) => s.stripeCustomerId))
      if (customer) customerIds.add(customer.stripeCustomerId)
      const syncOptions = { store, userIdKey, warn: options.warn }
      let synced = 0
      for (const customerId of customerIds) {
        // Iterating the list itself (not `.data`) fetches every page.
        for await (const sub of stripe.subscriptions.list({
          customer: customerId,
          status: 'all',
          limit: 100,
        })) {
          // lastEventCreated 0 on a new row: a reconcile must not swallow
          // delayed webhook events. An existing row keeps its value.
          const written = await syncSubscriptionFromApi(syncOptions, stripe, sub.id, 0, {
            reconcile: true,
            fallbackUserId: userId,
          })
          if (written) synced++
        }
      }
      return { synced }
    },
  }
  return billing
}

export {
  DEFAULT_ENTITLED_STATUSES,
  getBillingState,
  matchPlan,
  pickBestSubscription,
  requirePlanMiddleware,
} from './entitlement'
export { BILLING_SCHEMA_PG, BILLING_SCHEMA_SQLITE } from './schema'
export { memoryBillingStore } from './store/memory'
export type { SqlBillingStoreOptions, SqlDialect, SqlExecutor } from './store/sql'
export { sqlBillingStore } from './store/sql'
export type {
  BillingCustomerRow,
  BillingStore,
  BillingStoreResolver,
  BillingSubscriptionRow,
  SubscriptionWriteResult,
  UpsertSubscriptionOptions,
} from './types'
export { resolveBillingStore } from './types'
export type {
  BillingEnv,
  BillingState,
  BillingSyncOptions,
  BillingVariables,
  GetStateOptions,
  PlansConfig,
  RequirePlanOptions,
}
export { billingSyncHandlers, mapSubscription, syncSubscriptionFromApi }
