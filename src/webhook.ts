import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type Stripe from 'stripe'
import { requireEnvValue } from './context'
import { getCryptoProvider, getStripeClient, shouldUseFetchHttpClient } from './runtime'
import type { StripeMiddlewareOptions } from './types'

const DEFAULT_SIGNATURE_HEADER = 'stripe-signature'
const DEFAULT_API_KEY_VAR = 'STRIPE_SECRET_KEY'

export interface VerifyStripeSignatureOptions
  extends Pick<StripeMiddlewareOptions, 'apiVersion' | 'config'> {
  /** Webhook signing secret (`whsec_...`). */
  secret: string
  /** Header carrying the signature. Default: `stripe-signature`. */
  signatureHeader?: string
  /** Allowed timestamp tolerance in seconds. Defaults to Stripe's value (300s). */
  tolerance?: number
  /**
   * API key used to build a Stripe client for signature verification when no
   * client is on the context. Falls back to the env binding / `process.env` key
   * named by {@link VerifyStripeSignatureOptions.apiKeyVar}. Unnecessary when
   * `stripeMiddleware()` runs first.
   */
  apiKey?: string
  /**
   * Env binding / `process.env` key holding the API key for the verification
   * client. Default: `STRIPE_SECRET_KEY`.
   */
  apiKeyVar?: string
}

type VerificationClientOptions = Pick<
  VerifyStripeSignatureOptions,
  'apiKey' | 'apiKeyVar' | 'apiVersion' | 'config'
>

/**
 * The Stripe client that verifies a signature: `c.var.stripe` when
 * `stripeMiddleware()` ran, else one built from `apiKey` / the `apiKeyVar` env
 * value and kept in the shared client cache. Verification makes no API calls.
 * @internal
 */
export const resolveStripeClient = (c: Context, options: VerificationClientOptions): Stripe => {
  const existing = c.get('stripe') as Stripe | undefined
  if (existing) return existing
  const apiKeyVar = options.apiKeyVar ?? DEFAULT_API_KEY_VAR
  const apiKey = requireEnvValue(
    c,
    options.apiKey,
    apiKeyVar,
    `hono-stripe: no Stripe client on context. Register stripeMiddleware(), or pass { apiKey } / set the "${apiKeyVar}" env value so a verification client can be built.`,
  )
  return getStripeClient(apiKey, options)
}

/**
 * Verify a Stripe webhook signature and return the parsed, verified event.
 *
 * This is intentionally a thin primitive: it reads the raw body, verifies the
 * signature with `constructEventAsync` (the async form required on Cloudflare
 * Workers, where WebCrypto is async), and returns the `Stripe.Event`.
 *
 * The SubtleCrypto provider is only supplied on non-Node (edge) runtimes. On
 * Node the provider arg is left `undefined` so stripe-node auto-selects its
 * Node crypto provider — passing SubtleCrypto there would needlessly require a
 * global `crypto.subtle`.
 *
 * The verifying client is `c.var.stripe` when `stripeMiddleware()` ran before
 * this call. Otherwise one is built from `apiKey`, else the `apiKeyVar` env
 * binding / `process.env` value (default `STRIPE_SECRET_KEY`), the same way the
 * `stripeWebhook` router does.
 *
 * For typed per-event routing and delivery deduplication on top of this
 * primitive, use the `stripeWebhook` middleware from `hono-stripe/webhook`.
 *
 * @throws {HTTPException} 400 if the signature header is missing or
 * verification fails — the correct response to Stripe (a 500 would make Stripe
 * retry the delivery and pollute server error monitoring).
 *
 * @example
 * ```ts
 * app.post('/api/webhook', async (c) => {
 *   const event = await verifyStripeSignature(c, { secret: c.env.STRIPE_WEBHOOK_SECRET })
 *   // switch on event.type, or use `hono-stripe/webhook`'s stripeWebhook for typed routing
 *   return c.body(null, 200)
 * })
 * ```
 */
export const verifyStripeSignature = async (
  c: Context,
  options: VerifyStripeSignatureOptions,
): Promise<Stripe.Event> => constructVerifiedEvent(resolveStripeClient(c, options), c, options)

/**
 * Verify the request signature against `payload` using the given Stripe client.
 * Shared by {@link verifyStripeSignature} and the `stripeWebhook` router.
 * @internal
 */
export const constructVerifiedEvent = async (
  stripe: Stripe,
  c: Context,
  options: VerifyStripeSignatureOptions,
): Promise<Stripe.Event> => {
  const signature = c.req.header(options.signatureHeader ?? DEFAULT_SIGNATURE_HEADER)
  if (!signature) {
    throw new HTTPException(400, {
      message: 'hono-stripe: missing Stripe signature header on webhook request.',
    })
  }
  const payload = await c.req.text()
  // Only supply the SubtleCrypto provider on edge runtimes that need it. When
  // the provider arg is omitted (`undefined`), stripe-node auto-selects the
  // right one per runtime — its Node crypto provider on Node, SubtleCrypto on
  // the edge. Forcing SubtleCrypto onto Node would needlessly require a global
  // `crypto.subtle`, so we let stripe-node pick on Node.
  const cryptoProvider = shouldUseFetchHttpClient() ? getCryptoProvider() : undefined
  try {
    return await stripe.webhooks.constructEventAsync(
      payload,
      signature,
      options.secret,
      options.tolerance,
      cryptoProvider,
    )
  } catch (err) {
    throw new HTTPException(400, {
      message:
        err instanceof Error ? err.message : 'hono-stripe: webhook signature verification failed.',
      cause: err,
    })
  }
}
