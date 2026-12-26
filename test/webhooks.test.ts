import { type Context, Hono } from 'hono'
import Stripe from 'stripe'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { memoryEventStore } from '../src/dedupe'
import { __resetCaches } from '../src/runtime'
import { createTestEvent, createWebhookRequest } from '../src/testing'
import type { StripeEnv } from '../src/types'
import { mergeWebhookHandlers, type StripeEventType, stripeWebhook } from '../src/webhooks'

const WEBHOOK_SECRET = 'whsec_test_signing_secret'
const API_KEY = 'sk_test_123'

beforeEach(() => __resetCaches())
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  delete process.env.STRIPE_WEBHOOK_SECRET
})

// Requests carry real Stripe signatures (created via hono-stripe/testing), and
// verification runs through the real stripe SDK — constructEventAsync performs
// HMAC checks locally, so no network access is needed. { apiKey } lets the
// middleware build its own verification client without stripeMiddleware().
const buildApp = (
  options: Omit<Parameters<typeof stripeWebhook>[0], 'on'> & {
    on?: Parameters<typeof stripeWebhook>[0]['on']
  },
) =>
  new Hono().post(
    '/webhook',
    stripeWebhook({ apiKey: API_KEY, secret: WEBHOOK_SECRET, on: {}, ...options }),
  )

const postEvent = async <K extends StripeEventType>(
  app: Hono,
  type: K,
  object: Parameters<typeof createTestEvent<K>>[1],
  id?: string,
) =>
  app.request(
    await createWebhookRequest(createTestEvent(type, object, id ? { id } : {}), {
      secret: WEBHOOK_SECRET,
      url: 'http://localhost/webhook',
    }),
  )

describe('stripeWebhook', () => {
  it('verifies the signature and dispatches to the typed handler', async () => {
    const handler = vi.fn()
    const app = buildApp({ on: { 'payment_intent.succeeded': handler } })

    const res = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1', amount: 1400 })

    expect(res.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
    const [event] = handler.mock.calls[0]!
    expect(event.type).toBe('payment_intent.succeeded')
    expect(event.data.object).toMatchObject({ id: 'pi_1', amount: 1400 })
  })

  it('returns 200 {"received":true} for verified events with no handler', async () => {
    const app = buildApp({})
    const res = await postEvent(app, 'customer.updated', { id: 'cus_1' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ received: true })
  })

  it('uses the Response returned by a handler verbatim', async () => {
    const app = buildApp({
      on: {
        'checkout.session.completed': (_event, c) => c.json({ ok: true }, 201),
      },
    })
    const res = await postEvent(app, 'checkout.session.completed', { id: 'cs_1' })
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('calls onUnhandled for verified events without a matching handler', async () => {
    const onUnhandled = vi.fn((_event, c) => c.json({ ignored: true }, 202))
    const app = buildApp({ onUnhandled })
    const res = await postEvent(app, 'payout.paid', { id: 'po_1' })
    expect(res.status).toBe(202)
    expect(onUnhandled).toHaveBeenCalledTimes(1)
  })

  it('responds 400 on an invalid signature', async () => {
    const handler = vi.fn()
    const app = buildApp({ on: { 'payment_intent.succeeded': handler } })

    const res = await app.request('/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 't=1,v1=bad' },
      body: '{}',
    })

    expect(res.status).toBe(400)
    expect(handler).not.toHaveBeenCalled()
  })

  it('dedupes repeat deliveries of the same event id', async () => {
    const handler = vi.fn()
    const app = buildApp({
      dedupe: memoryEventStore(),
      on: { 'payment_intent.succeeded': handler },
    })

    const first = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_dup')
    const second = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_dup')

    expect(await first.json()).toEqual({ received: true })
    expect(await second.json()).toEqual({ received: true, duplicate: true })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('accepts dedupe as a per-request function (Workers env bindings)', async () => {
    const handler = vi.fn()
    const store = memoryEventStore()
    const app = buildApp({
      dedupe: () => store,
      on: { 'payment_intent.succeeded': handler },
    })

    await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_fn')
    const dup = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_fn')
    expect(await dup.json()).toEqual({ received: true, duplicate: true })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('retries normally when the handler throws (no dedupe record)', async () => {
    const handler = vi.fn((): void => {
      throw new Error('boom')
    })
    const app = buildApp({
      dedupe: memoryEventStore(),
      on: { 'payment_intent.succeeded': handler },
    })
    app.onError((err, c) => c.text(err.message, 500))

    const res = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_fail')
    expect(res.status).toBe(500)

    // A retried delivery must NOT be treated as a duplicate.
    handler.mockImplementationOnce(() => {})
    const retry = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_fail')
    expect(retry.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('runs the handler once for concurrent deliveries of the same event', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const handler = vi.fn(() => gate)
    const app = buildApp({
      dedupe: memoryEventStore(),
      on: { 'payment_intent.succeeded': handler },
    })

    const a = postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_race')
    const b = postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_race')
    // Let both deliveries reach the claim before the first handler finishes.
    await new Promise((r) => setTimeout(r, 20))
    release()
    const bodies = await Promise.all([(await a).json(), (await b).json()])

    expect(handler).toHaveBeenCalledTimes(1)
    expect(bodies).toContainEqual({ received: true })
    expect(bodies).toContainEqual({ received: true, duplicate: true })
  })

  it('gives handlers a Stripe client without stripeMiddleware', async () => {
    const handler = vi.fn((_e: unknown, c: Context) => {
      expect(c.get('stripe')).toBeInstanceOf(Stripe)
    })
    const res = await postEvent(
      buildApp({ on: { 'payment_intent.succeeded': handler } }),
      'payment_intent.succeeded',
      { id: 'pi_1' },
    )
    expect(res.status).toBe(200)
    expect(handler).toHaveBeenCalledOnce()
  })

  it('releases the claim when the handler returns a non-2xx Response', async () => {
    const handler = vi.fn((_e: unknown, c: Context): Response => c.json({ error: 'later' }, 503))
    const app = buildApp({
      dedupe: memoryEventStore(),
      on: { 'payment_intent.succeeded': handler },
    })

    const first = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_503')
    expect(first.status).toBe(503)

    handler.mockImplementationOnce((_e: unknown, c: Context): Response => c.json({ ok: true }))
    const retry = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_503')
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual({ ok: true })
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('keeps the claim after a 2xx Response from onUnhandled', async () => {
    const onUnhandled = vi.fn((_e: unknown, c: Context) => c.json({ ignored: true }))
    const app = buildApp({ dedupe: memoryEventStore(), onUnhandled })

    await postEvent(app, 'customer.updated', { id: 'cus_1' }, 'evt_ok')
    const dup = await postEvent(app, 'customer.updated', { id: 'cus_1' }, 'evt_ok')
    expect(await dup.json()).toEqual({ received: true, duplicate: true })
    expect(onUnhandled).toHaveBeenCalledTimes(1)
  })

  it('claims ids for 3 days by default, or for dedupeTtlSeconds', async () => {
    const claim = vi.fn(async () => true)
    const dedupe = { claim, release: async () => {} }

    await postEvent(buildApp({ dedupe }), 'customer.updated', { id: 'cus_1' }, 'evt_ttl')
    await postEvent(
      buildApp({ dedupe, dedupeTtlSeconds: 60 }),
      'customer.updated',
      { id: 'cus_1' },
      'evt_ttl',
    )

    expect(claim.mock.calls).toEqual([
      ['evt_ttl', 259_200],
      ['evt_ttl', 60],
    ])
  })

  it('surfaces the handler error even when releasing the claim fails', async () => {
    const release = vi.fn().mockRejectedValue(new Error('store down'))
    const app = buildApp({
      dedupe: { claim: async () => true, release },
      on: {
        'payment_intent.succeeded': () => {
          throw new Error('boom')
        },
      },
    })
    app.onError((err, c) => c.text(err.message, 500))

    const res = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' }, 'evt_rel')

    expect(res.status).toBe(500)
    expect(await res.text()).toBe('boom')
    expect(release).toHaveBeenCalledWith('evt_rel')
  })

  it('does not run the handler when the store cannot claim', async () => {
    const handler = vi.fn()
    const app = buildApp({
      dedupe: { claim: vi.fn().mockRejectedValue(new Error('store down')), release: vi.fn() },
      on: { 'payment_intent.succeeded': handler },
    })
    app.onError((err, c) => c.text(err.message, 500))

    const res = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' })

    expect(res.status).toBe(500)
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects a body that was changed after signing', async () => {
    const handler = vi.fn()
    const app = buildApp({ on: { 'payment_intent.succeeded': handler } })
    const signed = await createWebhookRequest(
      createTestEvent('payment_intent.succeeded', { id: 'pi_1', amount: 100 }),
      { secret: WEBHOOK_SECRET },
    )
    const body = (await signed.text()).replace('"amount":100', '"amount":999')

    const res = await app.request('/webhook', { method: 'POST', headers: signed.headers, body })

    expect(res.status).toBe(400)
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects signatures older than 300 seconds unless tolerance allows them', async () => {
    const handler = vi.fn()
    const on = { 'payment_intent.succeeded': handler }
    const tenMinutesOld = () =>
      createWebhookRequest(createTestEvent('payment_intent.succeeded', { id: 'pi_1' }), {
        secret: WEBHOOK_SECRET,
        timestamp: Math.floor(Date.now() / 1000) - 600,
      })

    const rejected = await buildApp({ on }).request(await tenMinutesOld())
    expect(rejected.status).toBe(400)
    expect(handler).not.toHaveBeenCalled()

    const accepted = await buildApp({ on, tolerance: 3600 }).request(await tenMinutesOld())
    expect(accepted.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('reads the signature from signatureHeader when set', async () => {
    const app = buildApp({ signatureHeader: 'x-forwarded-stripe-signature' })
    const signed = await createWebhookRequest(createTestEvent('customer.updated', {}), {
      secret: WEBHOOK_SECRET,
    })
    const body = await signed.text()
    const signature = signed.headers.get('stripe-signature')!
    const post = (header: string) =>
      app.request('/webhook', { method: 'POST', headers: { [header]: signature }, body })

    expect((await post('x-forwarded-stripe-signature')).status).toBe(200)
    expect((await post('stripe-signature')).status).toBe(400)
  })

  it('reads the webhook secret from webhookSecretVar, and names it when it is missing', async () => {
    const app = new Hono().post(
      '/webhook',
      stripeWebhook({ apiKey: API_KEY, webhookSecretVar: 'BILLING_WEBHOOK_SECRET', on: {} }),
    )
    app.onError((err, c) => c.text(err.message, 500))

    const missing = await postEvent(app, 'customer.updated', { id: 'cus_1' })
    expect(missing.status).toBe(500)
    expect(await missing.text()).toContain('"BILLING_WEBHOOK_SECRET"')

    vi.stubEnv('BILLING_WEBHOOK_SECRET', WEBHOOK_SECRET)
    const res = await postEvent(app, 'customer.updated', { id: 'cus_1' })
    expect(res.status).toBe(200)
  })

  it('reads the webhook secret from process.env when secret is omitted', async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
    const handler = vi.fn()
    const app = new Hono().post(
      '/webhook',
      stripeWebhook({ apiKey: API_KEY, on: { 'payment_intent.succeeded': handler } }),
    )
    const res = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' })
    expect(res.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('supports a secret function for per-request secrets', async () => {
    const handler = vi.fn()
    const app = new Hono().post(
      '/webhook',
      stripeWebhook({
        apiKey: API_KEY,
        secret: () => WEBHOOK_SECRET,
        on: { 'payment_intent.succeeded': handler },
      }),
    )
    const res = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' })
    expect(res.status).toBe(200)
  })

  it('types c.env from the app Env in handlers and the dedupe factory', async () => {
    type Db = { name: string }
    type AppEnv = { Bindings: { DB: Db } }
    const seen: Db[] = []
    const store = memoryEventStore()
    const app = new Hono<AppEnv>().post(
      '/webhook',
      stripeWebhook<AppEnv>({
        apiKey: API_KEY,
        secret: WEBHOOK_SECRET,
        dedupe: (c) => {
          expectTypeOf(c.env.DB).toEqualTypeOf<Db>()
          seen.push(c.env.DB)
          return store
        },
        on: {
          'payment_intent.succeeded': (_event, c) => {
            expectTypeOf(c.env.DB).toEqualTypeOf<Db>()
            seen.push(c.env.DB)
          },
        },
      }),
    )
    const db = { name: 'db' }
    const req = await createWebhookRequest(
      createTestEvent('payment_intent.succeeded', { id: 'pi_1' }),
      { secret: WEBHOOK_SECRET },
    )

    const res = await app.request(req, undefined, { DB: db })

    expect(res.status).toBe(200)
    expect(seen).toEqual([db, db])
  })

  it('uses c.var.stripe when stripeMiddleware has run', async () => {
    const constructEventAsync = vi.fn().mockResolvedValue({
      id: 'evt_1',
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_1' } },
    })
    const handler = vi.fn()
    const app = new Hono<StripeEnv>()
    app.use('/webhook', async (c, next) => {
      c.set('stripe', { webhooks: { constructEventAsync } } as unknown as Stripe)
      await next()
    })
    app.post(
      '/webhook',
      stripeWebhook({ secret: WEBHOOK_SECRET, on: { 'payment_intent.succeeded': handler } }),
    )

    const res = await app.request('/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'sig' },
      body: '{}',
    })
    expect(res.status).toBe(200)
    expect(constructEventAsync).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledTimes(1)
  })
})

describe('mergeWebhookHandlers', () => {
  it('runs handlers for the same event key in order and uses the first response', async () => {
    const order: string[] = []
    const merged = mergeWebhookHandlers(
      {
        'payment_intent.succeeded': async () => {
          order.push('a')
        },
      },
      {
        'payment_intent.succeeded': async () => {
          order.push('b')
          return new Response('custom')
        },
      },
    )
    const app = buildApp({ on: merged })
    const res = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' })
    expect(order).toEqual(['a', 'b'])
    expect(await res.text()).toBe('custom')
  })

  it('runs later handlers even when an earlier one returned a response', async () => {
    const fulfill = vi.fn()
    const merged = mergeWebhookHandlers(
      { 'payment_intent.succeeded': () => new Response('first') },
      { 'payment_intent.succeeded': fulfill },
    )
    const res = await postEvent(buildApp({ on: merged }), 'payment_intent.succeeded', {
      id: 'pi_1',
    })
    expect(fulfill).toHaveBeenCalledOnce()
    expect(await res.text()).toBe('first')
  })

  it.each([
    [200, 503],
    [503, 200],
  ])('lets a failure response win and releases the claim (%i then %i)', async (first, second) => {
    const merged = mergeWebhookHandlers(
      { 'payment_intent.succeeded': () => new Response(null, { status: first }) },
      { 'payment_intent.succeeded': () => new Response(null, { status: second }) },
    )
    const release = vi.fn(async () => {})
    const app = buildApp({ on: merged, dedupe: { claim: async () => true, release } })
    const res = await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' })
    expect(res.status).toBe(503)
    expect(release).toHaveBeenCalledOnce()
  })

  it('keeps distinct event keys from each map', async () => {
    const seen: string[] = []
    const merged = mergeWebhookHandlers(
      {
        'payment_intent.succeeded': () => {
          seen.push('pi')
        },
      },
      {
        'customer.updated': () => {
          seen.push('cus')
        },
      },
    )
    const app = buildApp({ on: merged })
    await postEvent(app, 'customer.updated', { id: 'cus_1' })
    await postEvent(app, 'payment_intent.succeeded', { id: 'pi_1' })
    expect(seen).toEqual(['cus', 'pi'])
  })
})
