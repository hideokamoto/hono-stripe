import type Stripe from 'stripe'
import type { StripeEventType, TypedStripeEvent } from './webhooks'

/**
 * Testing utilities: build Stripe webhook requests with valid signatures, no
 * `stripe listen`, no Stripe client, no network.
 *
 * The signing scheme is Stripe's documented `t=<ts>,v1=<hmac-sha256>` over
 * `${t}.${payload}`, implemented with WebCrypto (`crypto.subtle`) so it runs on
 * Node, Workers, Deno, Bun — anywhere Hono runs. Signatures produced here pass
 * `stripe.webhooks.constructEventAsync`.
 *
 * @example
 * ```ts
 * const req = await createWebhookRequest(
 *   createTestEvent('payment_intent.succeeded', { id: 'pi_1', amount: 1400 }),
 *   { secret: 'whsec_test' },
 * )
 * const res = await app.request(req)
 * ```
 */

const encoder = new TextEncoder()

const toHex = (buf: ArrayBuffer): string =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('')

const requireSubtleCrypto = (): SubtleCrypto => {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error(
      'hono-stripe/testing: crypto.subtle is not available in this runtime; webhook fixtures cannot be signed.',
    )
  }
  return subtle
}

/**
 * Produce a `Stripe-Signature` header value (`t=...,v1=...`) for `payload`.
 *
 * @param timestamp Unix seconds. Defaults to now — override to test tolerance
 * handling (e.g. a timestamp older than 300s should fail verification).
 */
export const signStripePayload = async (
  payload: string,
  secret: string,
  timestamp: number = Math.floor(Date.now() / 1000),
): Promise<string> => {
  const key = await requireSubtleCrypto().importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await requireSubtleCrypto().sign(
    'HMAC',
    key,
    encoder.encode(`${timestamp}.${payload}`),
  )
  return `t=${timestamp},v1=${toHex(signature)}`
}

export interface TestEventOptions {
  /** Event id. Default: `evt_test_<uuid>`. */
  id?: string
  /** `created` timestamp (Unix seconds). Default: now. */
  created?: number
  /** Default: false. */
  livemode?: boolean
  /** `previous_attributes` on `event.data`. */
  previousAttributes?: Record<string, unknown>
  /** `api_version` field. Default: null. */
  apiVersion?: string | null
  /** `request` field. Default: `{ id: null, idempotency_key: null }`. */
  request?: Stripe.Event['request']
  /** `pending_webhooks` count. Default: 1. */
  pendingWebhooks?: number
}

/** Optional at every plain-object level; arrays, functions and primitives are kept whole. */
type DeepPartial<T> = T extends readonly unknown[] | ((...args: never[]) => unknown)
  ? T
  : T extends object
    ? { [P in keyof T]?: DeepPartial<T[P]> }
    : T

/**
 * Build a fake Stripe event around a `data.object` payload, typed as the event
 * `stripeWebhook` handlers receive for `type` (e.g. `event.data.object` is a
 * `Stripe.PaymentIntent` for `'payment_intent.succeeded'`).
 *
 * Pass as much of the resource as your handler needs. Every field is optional
 * and the fixture is not validated against Stripe's schema, so fields you omit
 * are `undefined` at runtime despite their types.
 */
export const createTestEvent = <K extends StripeEventType>(
  type: K,
  object: DeepPartial<TypedStripeEvent<K>['data']['object']>,
  options: TestEventOptions = {},
): TypedStripeEvent<K> =>
  // Fixtures are not schema-validated, so the partial object stands in for the full resource.
  ({
    id: options.id ?? `evt_test_${globalThis.crypto.randomUUID()}`,
    object: 'event',
    api_version: options.apiVersion ?? null,
    created: options.created ?? Math.floor(Date.now() / 1000),
    data: { object, previous_attributes: options.previousAttributes },
    livemode: options.livemode ?? false,
    pending_webhooks: options.pendingWebhooks ?? 1,
    request: options.request ?? { id: null, idempotency_key: null },
    type,
  }) as TypedStripeEvent<K>

export interface CreateWebhookRequestOptions {
  /** Endpoint signing secret — must match what the app verifies against. */
  secret: string
  /** Request URL. Default: `http://localhost/webhook`. */
  url?: string | URL
  /** Signature timestamp (Unix seconds). Default: now. */
  timestamp?: number
  /** Extra request headers (merged after the signature header is set). */
  headers?: HeadersInit
}

/**
 * Wrap a payload in a `Request` with a valid `Stripe-Signature` header —
 * ready for `app.request(req)` in tests or a `fetch` against local dev.
 *
 * `event` may be a `createTestEvent` result, any object (JSON.stringify'd), or
 * a pre-serialized payload string — the signature covers the exact bytes sent.
 */
export const createWebhookRequest = async (
  event: object | string,
  options: CreateWebhookRequestOptions,
): Promise<Request> => {
  const payload = typeof event === 'string' ? event : JSON.stringify(event)
  const signature = await signStripePayload(payload, options.secret, options.timestamp)
  const headers = new Headers({
    'content-type': 'application/json',
    'stripe-signature': signature,
  })
  // `HeadersInit` may be a Headers instance or tuple array, which object
  // spread would silently drop.
  new Headers(options.headers).forEach((value, key) => {
    headers.set(key, value)
  })
  return new Request(options.url ?? 'http://localhost/webhook', {
    method: 'POST',
    headers,
    body: payload,
  })
}
