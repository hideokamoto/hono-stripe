import type { Context } from 'hono'
import { env } from 'hono/adapter'
import type Stripe from 'stripe'

/**
 * Read the Stripe client injected by {@link stripeMiddleware} from the context.
 *
 * Throws a clear error if the middleware has not run, so misconfiguration
 * fails fast instead of surfacing as an opaque `undefined` later.
 */
export const getStripe = (c: Context): Stripe => {
  const stripe = c.get('stripe') as Stripe | undefined
  if (!stripe) {
    throw new Error(
      'hono-stripe: Stripe client not found on context. Did you register stripeMiddleware() before this handler?',
    )
  }
  return stripe
}

/**
 * Resolve a required setting: `explicit` if set, else the env binding /
 * `process.env` key `varName`. Throws `message` when neither is set.
 * @internal
 */
export const requireEnvValue = (
  c: Context,
  explicit: string | undefined,
  varName: string,
  message: string,
): string => {
  const value = explicit || env<Record<string, string | undefined>>(c)[varName]
  if (!value) throw new Error(message)
  return value
}
