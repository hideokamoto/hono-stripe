import type { Context, MiddlewareHandler } from 'hono'
import type { BillingStore, BillingSubscriptionRow } from './types'

export type PlansConfig = Record<string, string | string[]>

export const DEFAULT_ENTITLED_STATUSES = ['active', 'trialing'] as const

/** The earliest wins when a user holds multiple subscriptions. */
const STATUS_PRIORITY = [
  'active',
  'trialing',
  'past_due',
  'unpaid',
  'paused',
  'incomplete',
  'incomplete_expired',
  'canceled',
]

/** An unknown status ranks last (`-1 >>> 0` is the largest uint32). */
const statusPriority = (status: string): number => STATUS_PRIORITY.indexOf(status) >>> 0

/**
 * Deterministic "best" subscription pick (Alloy: TwoEntitledSubs — the rule
 * must be specified, not left to row order). Order: status rank, then newest
 * lastEventCreated, then id for a total order.
 */
export const pickBestSubscription = (
  subs: BillingSubscriptionRow[],
): BillingSubscriptionRow | null => {
  return (
    [...subs].sort(
      (a, b) =>
        statusPriority(a.status) - statusPriority(b.status) ||
        b.lastEventCreated - a.lastEventCreated ||
        a.id.localeCompare(b.id),
    )[0] ?? null
  )
}

const coversPlan = (priceIds: string[], prices: string | string[]): boolean =>
  [prices].flat().some((p) => priceIds.includes(p))

export const matchPlan = (priceIds: string[], plans: PlansConfig): string | null =>
  Object.entries(plans).find(([, prices]) => coversPlan(priceIds, prices))?.[0] ?? null

export interface BillingState {
  userId: string
  customerId: string | null
  /** The matched plan key of the best subscription, or null. */
  plan: string | null
  /**
   * Every plan the user is entitled to, in `plans` order: ALL plans matched
   * by any subscription whose status ∈ allowedStatuses. Unlike `plan` (one
   * match of the best subscription), this covers users holding multiple
   * subscriptions, or one subscription with prices of several plans.
   * `requirePlan` gates on this set.
   */
  entitledPlans: string[]
  /** The statuses `entitledPlans` and `entitled` were computed for. */
  allowedStatuses: readonly string[]
  /** Best subscription's Stripe status, or null when none exists. */
  status: string | null
  /** status ∈ allowedStatuses (default: active, trialing). */
  entitled: boolean
  subscription: BillingSubscriptionRow | null
  currentPeriodEnd: number | null
  cancelAtPeriodEnd: boolean
  trialEnd: number | null
}

/**
 * Variables injected into the Hono context by `billing.middleware()` and
 * `requirePlan` — pair with {@link BillingEnv} so `c.var.billing` is typed.
 */
export type BillingVariables = {
  billing: BillingState
}

/**
 * Hono `Env` fragment contributed by the billing layer.
 *
 * @example
 * ```ts
 * const app = new Hono<{ Bindings: Bindings } & StripeEnv & BillingEnv>()
 * app.get('/pro', billing.requirePlan('pro'), (c) => c.json(c.var.billing))
 * ```
 */
export type BillingEnv = {
  Variables: BillingVariables
}

export interface GetStateOptions {
  /** Statuses that count as entitled. Default: ['active', 'trialing']. */
  allowedStatuses?: readonly string[]
}

export const getBillingState = async (
  store: BillingStore,
  userId: string,
  plans: PlansConfig = {},
  options?: GetStateOptions,
): Promise<BillingState> => {
  const allowedStatuses = options?.allowedStatuses ?? DEFAULT_ENTITLED_STATUSES
  const allowed = new Set<string>(allowedStatuses)
  const [subs, customer] = await Promise.all([
    store.getSubscriptionsByUserId(userId),
    store.getCustomerByUserId(userId),
  ])
  const best = pickBestSubscription(subs)
  const entitledPlans = Object.entries(plans)
    .filter(([, prices]) =>
      subs.some((s) => allowed.has(s.status) && coversPlan(s.priceIds, prices)),
    )
    .map(([plan]) => plan)
  return {
    userId,
    customerId: customer?.stripeCustomerId ?? best?.stripeCustomerId ?? null,
    plan: best ? matchPlan(best.priceIds, plans) : null,
    entitledPlans,
    allowedStatuses,
    status: best?.status ?? null,
    entitled: !!best && allowed.has(best.status),
    subscription: best,
    currentPeriodEnd: best?.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: best?.cancelAtPeriodEnd ?? false,
    trialEnd: best?.trialEnd ?? null,
  }
}

export interface RequirePlanOptions {
  /** Custom denial response. Default: 403 JSON `{ error, required, current }`. */
  onDenied?: (c: Context, state: BillingState) => Response | Promise<Response>
  /**
   * Statuses that count as entitled. Default: ['active', 'trialing'].
   * Applied when `getState` computes `entitledPlans` — the middleware itself
   * reads the precomputed set.
   */
  allowedStatuses?: readonly string[]
  /** Redirect target for page routes (takes precedence over the JSON default). */
  redirect?: string
}

export const requirePlanMiddleware = (
  requiredPlans: string[],
  getState: (c: Context) => Promise<BillingState>,
  options?: RequirePlanOptions,
): MiddlewareHandler => {
  const required = new Set(requiredPlans)
  return async (c, next) => {
    const state = await getState(c)
    // Gate on EVERY entitled subscription's plan (state.entitledPlans),
    // not just the single "best" pick — a user paying for `pro` on an older
    // subscription must not be denied because a newer sub on a different
    // plan wins the pick (Alloy: GateFairness).
    if (!state.entitledPlans.some((p) => required.has(p))) {
      if (options?.onDenied) return options.onDenied(c, state)
      if (options?.redirect) return c.redirect(options.redirect)
      return c.json({ error: 'plan_required', required: requiredPlans, current: state.plan }, 403)
    }
    c.set('billing', state)
    return next()
  }
}
