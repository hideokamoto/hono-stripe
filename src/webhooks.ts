import type { Context, Env, MiddlewareHandler } from 'hono'
import type Stripe from 'stripe'
import { requireEnvValue } from './context'
import type { StripeEventLeaseStore, StripeEventStart, StripeEventStore } from './dedupe'
import type { VerifyStripeSignatureOptions } from './webhook'
import { constructVerifiedEvent, resolveStripeClient, verifyStripeSignature } from './webhook'

export type {
  D1DatabaseLike,
  D1EventStoreOptions,
  StripeEventLeaseStore,
  StripeEventStart,
  StripeEventStore,
} from './dedupe'
export { d1EventStore, memoryEventStore } from './dedupe'
export type { VerifyStripeSignatureOptions }
export { verifyStripeSignature }

// Stripe retries deliveries for up to ~3 days; keep processed ids that long.
const DEFAULT_DEDUPE_TTL_SECONDS = 3 * 24 * 60 * 60
// Longer than a webhook handler should ever run: once a lease expires, a retry
// can start the handler again.
const DEFAULT_DEDUPE_LEASE_SECONDS = 10 * 60

// Hono's own `Context` defaults its Env to `any`; matching it keeps untyped
// `c.env.X` access compiling when no Env is passed.
// biome-ignore lint/suspicious/noExplicitAny: matches Hono's Env default
type DefaultEnv = any

/** All event type literals known to the installed stripe SDK. */
export type StripeEventType = Stripe.Event['type']

/**
 * A `Stripe.Event` narrowed to the member matching event type `K`, so
 * `data.object` carries the concrete resource type (e.g.
 * `Stripe.PaymentIntent` for `'payment_intent.succeeded'`).
 *
 * On stripe >= 18 `Stripe.Event` is a discriminated union and this narrows
 * fully; on older peer versions it degrades gracefully to `Stripe.Event`.
 */
export type TypedStripeEvent<K extends StripeEventType> = [
  Extract<Stripe.Event, { type: K }>,
] extends [never]
  ? Stripe.Event
  : Extract<Stripe.Event, { type: K }>

export type StripeWebhookHandler<
  Ev extends Stripe.Event = Stripe.Event,
  E extends Env = DefaultEnv,
> = (event: Ev, c: Context<E>) => void | Response | Promise<void | Response>

/**
 * Per-event-type handlers. `event.data.object` is narrowed for every event
 * type the installed stripe SDK knows.
 *
 * @example
 * ```ts
 * stripeWebhook({
 *   on: {
 *     'payment_intent.succeeded': (event) => {
 *       event.data.object.amount // typed as Stripe.PaymentIntent
 *     },
 *   },
 * })
 * ```
 */
export type StripeWebhookHandlers<E extends Env = DefaultEnv> = {
  [K in StripeEventType]?: StripeWebhookHandler<TypedStripeEvent<K>, E>
}

/**
 * Combine per-event-type handler maps, preserving every handler. When the
 * same event type appears in multiple maps, they all run in argument order —
 * also after one returned a `Response`. The first non-2xx response wins, so
 * Stripe retries a failure in any handler; otherwise the first response is
 * used. A handler that throws stops the chain. Useful for
 * layering `billing.handlers` under your own:
 *
 * @example
 * ```ts
 * stripeWebhook({
 *   on: mergeWebhookHandlers(billing.handlers, {
 *     'checkout.session.completed': fulfill,
 *   }),
 * })
 * ```
 */
export const mergeWebhookHandlers = <E extends Env = DefaultEnv>(
  ...maps: StripeWebhookHandlers<E>[]
): StripeWebhookHandlers<E> => {
  // Same narrowing caveat as the dispatch site: handlers are keyed by
  // event-type literal, so each slot holds a narrowed handler.
  const merged: Record<string, StripeWebhookHandler<Stripe.Event, E>> = {}
  for (const type of maps.flatMap(Object.keys)) {
    merged[type] = async (event, c) => {
      let result: Response | undefined
      for (const map of maps) {
        const next = (await (map as typeof merged)[type]?.(event, c)) as Response | undefined
        if (!result || (result.ok && next?.ok === false)) result = next
      }
      return result
    }
  }
  return merged as StripeWebhookHandlers<E>
}

export interface StripeWebhookOptions<E extends Env = DefaultEnv>
  extends Omit<VerifyStripeSignatureOptions, 'secret'> {
  /**
   * Webhook signing secret (`whsec_...`). A string, or a function called per
   * request (e.g. to read a per-tenant secret). Falls back to the env binding /
   * `process.env` key named by {@link StripeWebhookOptions.webhookSecretVar}.
   */
  secret?: string | ((c: Context<E>) => string | Promise<string>)
  /**
   * Env binding / `process.env` key holding the webhook signing secret.
   * Default: `STRIPE_WEBHOOK_SECRET`. Ignored when `secret` is set.
   */
  webhookSecretVar?: string
  /** Typed per-event-type handlers. */
  on: StripeWebhookHandlers<E>
  /**
   * Fallback for verified events with no matching handler in `on`. Default:
   * respond `200 { "received": true }` — the correct acknowledgement for
   * events you don't care about (a non-2xx makes Stripe retry).
   */
  onUnhandled?: (event: Stripe.Event, c: Context<E>) => Response | Promise<Response>
  /**
   * Store for processed event ids — or a function returning one per request.
   * The function form exists because Cloudflare Workers env bindings (KV
   * bindings such as D1 or Durable Objects) only exist at request time, not at
   * route registration: `dedupe: (c) => d1EventStore(c.env.DB)`.
   *
   * When set, the `event.id` is atomically claimed before the handler runs; a
   * delivery that loses the claim short-circuits to
   * `200 { "received": true, "duplicate": true }` without invoking the
   * handler. The claim is released if the handler throws or responds non-2xx.
   * The store must offer an atomic claim — see `StripeEventStore`.
   *
   * With a `StripeEventLeaseStore`, such as the built-in stores, a delivery that
   * arrives while another one is still running the handler gets a 409 instead,
   * so Stripe retries it in case the first one fails.
   */
  dedupe?: StripeEventStore | ((c: Context<E>) => StripeEventStore)
  /**
   * Retention for claimed event ids, in seconds. Default: 259200 (3 days —
   * Stripe's maximum retry window).
   */
  dedupeTtlSeconds?: number
  /**
   * How long one delivery may hold an event before a retry can run the handler
   * again, in seconds. Default: 600. Must exceed your slowest handler. Used with
   * a `StripeEventLeaseStore` only.
   */
  dedupeLeaseSeconds?: number
}

// Waits between attempts. Kept short: Stripe is waiting for the response.
const STORE_RETRY_DELAYS_MS = [100, 400]

const withRetry = async (write: () => Promise<void>): Promise<void> => {
  for (const delay of STORE_RETRY_DELAYS_MS) {
    try {
      return await write()
    } catch {
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  return write()
}

/**
 * Start one delivery on either kind of store. `end` records how the handler
 * ended. It never throws: the response must report the handler's own outcome.
 *
 * A failed delivery must not end the lease of the one that came next. So
 * `abandon` is skipped once this delivery's own lease has expired, and never
 * retried: the first attempt may have taken effect.
 *
 * A store without leases holds its claim for the whole `ttlSeconds`, and a claim
 * that stays makes Stripe's retry look like a duplicate, which drops the event.
 * That is the worse failure, so its release is retried.
 */
const startDelivery = async (
  store: StripeEventStore & Partial<StripeEventLeaseStore>,
  eventId: string,
  ttlSeconds: number,
  leaseSeconds: number,
): Promise<{ start: StripeEventStart; end: (succeeded: boolean) => Promise<void> }> => {
  // A custom store may declare these methods and leave some undefined.
  const leases = store.start && store.complete && store.abandon && (store as StripeEventLeaseStore)
  const leaseEnd = Date.now() + leaseSeconds * 1000
  return {
    start: leases
      ? await leases.start(eventId, leaseSeconds)
      : (await store.claim(eventId, ttlSeconds))
        ? 'started'
        : 'done',
    end: async (succeeded) => {
      try {
        if (!leases) {
          if (!succeeded) await withRetry(() => store.release(eventId))
        } else if (succeeded) await withRetry(() => leases.complete(eventId, ttlSeconds))
        else if (Date.now() < leaseEnd) await leases.abandon(eventId)
      } catch (err) {
        console.error(
          `hono-stripe: could not ${succeeded ? 'record' : 'release'} ${eventId} in the dedupe store.`,
          err,
        )
      }
    },
  }
}

/**
 * Webhook middleware that verifies the Stripe signature and dispatches the
 * event to a typed per-event-type handler.
 *
 * - Verification uses `constructEventAsync`, so it works on Cloudflare
 *   Workers and Node alike. Bad/missing signatures respond 400.
 * - Handlers keyed by event type get a narrowed `event.data.object` (the
 *   stripe SDK discriminates `Stripe.Event` by `type`). A handler may return a
 *   `Response` (used verbatim) or nothing (`200 { "received": true }`).
 * - With `dedupe` set, repeat deliveries of the same `event.id` are
 *   acknowledged without re-invoking the handler, and concurrent ones do not
 *   run it at the same time.
 * - A handler that throws produces a 500 (via Hono's error handling), which
 *   correctly makes Stripe retry the delivery.
 * - Pass your app's Env (`stripeWebhook<AppEnv>(...)`) to type `c.env` in
 *   handlers, `secret`, `dedupe` and `onUnhandled`. TypeScript does not infer
 *   it from `app.post(...)`; without it `c.env` is `any`.
 *
 * @example
 * ```ts
 * app.post(
 *   '/webhook',
 *   stripeWebhook<AppEnv>({
 *     dedupe: (c) => d1EventStore(c.env.DB),
 *     on: {
 *       'payment_intent.succeeded': (event) => {
 *         console.log('paid', event.data.object.id)
 *       },
 *       'checkout.session.completed': async (event, c) => {
 *         await fulfill(event.data.object)
 *       },
 *     },
 *   }),
 * )
 * ```
 */
export const stripeWebhook =
  <E extends Env = DefaultEnv>(options: StripeWebhookOptions<E>): MiddlewareHandler<E> =>
  async (c) => {
    const secretVar = options.webhookSecretVar ?? 'STRIPE_WEBHOOK_SECRET'
    const secret = requireEnvValue(
      c,
      typeof options.secret === 'function' ? await options.secret(c) : options.secret,
      secretVar,
      `hono-stripe: webhook signing secret not found. Pass { secret } or set the "${secretVar}" env binding / process.env value.`,
    )
    const stripe = resolveStripeClient(c, options)
    // Handlers such as `billing.handlers` read the client from the context.
    ;(c as Context).set('stripe', stripe)
    const event = await constructVerifiedEvent(stripe, c, { ...options, secret })

    const dedupe = typeof options.dedupe === 'function' ? options.dedupe(c) : options.dedupe
    const delivery =
      dedupe &&
      (await startDelivery(
        dedupe,
        event.id,
        options.dedupeTtlSeconds ?? DEFAULT_DEDUPE_TTL_SECONDS,
        options.dedupeLeaseSeconds ?? DEFAULT_DEDUPE_LEASE_SECONDS,
      ))
    if (delivery?.start === 'done') return c.json({ received: true, duplicate: true })
    // Not a 2xx: the running delivery may still fail, and Stripe must retry then.
    if (delivery?.start === 'processing') {
      return c.json({ received: false, processing: true }, 409)
    }

    // A throw or a non-2xx response makes Stripe retry, so the event must stay re-runnable.
    let succeeded = false
    try {
      // The handler map is typed per event literal; at the dispatch site the
      // event is only known as Stripe.Event, so the narrowed handler signature
      // cannot be proven — but `on` keys are exactly `event.type` values.
      const handler = (options.on[event.type] ?? options.onUnhandled) as
        | StripeWebhookHandler<Stripe.Event, E>
        | undefined
      const result = await handler?.(event, c)
      const response = result instanceof Response ? result : c.json({ received: true })
      succeeded = response.ok
      return response
    } finally {
      await delivery?.end(succeeded)
    }
  }
