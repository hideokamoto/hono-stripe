import { Hono } from 'hono'
import type Stripe from 'stripe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetCaches } from '../src/runtime'
import { createTestEvent, createWebhookRequest } from '../src/testing'
import type { StripeEnv } from '../src/types'
import { type VerifyStripeSignatureOptions, verifyStripeSignature } from '../src/webhook'

const SECRET = 'whsec_test'

// hono/adapter's getRuntimeKey() inspects navigator.userAgent to detect the
// runtime; faking it lets us exercise the real Workers crypto-provider path.
const asWorkers = () => vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' })

beforeEach(() => __resetCaches())
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const buildApp = (constructEventAsync: ReturnType<typeof vi.fn>) => {
  const app = new Hono<StripeEnv>()
  // No onError override: let Hono handle thrown HTTPExceptions natively so the
  // 400 status from verifyStripeSignature surfaces.
  app.use(async (c, next) => {
    c.set('stripe', { webhooks: { constructEventAsync } } as unknown as Stripe)
    await next()
  })
  return app
}

describe('verifyStripeSignature', () => {
  it('verifies the signature via constructEventAsync and returns the event', async () => {
    const event = { id: 'evt_1', type: 'payment_intent.succeeded' }
    const constructEventAsync = vi.fn().mockResolvedValue(event)
    const app = buildApp(constructEventAsync)
    app.post('/webhook', async (c) => {
      const e = await verifyStripeSignature(c, { secret: SECRET })
      return c.json({ type: e.type })
    })

    const res = await app.request('/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'sig_abc' },
      body: '{"hello":"world"}',
    })

    expect(await res.json()).toEqual({ type: 'payment_intent.succeeded' })
    expect(constructEventAsync).toHaveBeenCalledTimes(1)
    const [payload, signature, secret, tolerance, provider] = constructEventAsync.mock.calls[0]!
    expect(payload).toBe('{"hello":"world"}')
    expect(signature).toBe('sig_abc')
    expect(secret).toBe(SECRET)
    expect(tolerance).toBeUndefined()
    // On Node, we omit the crypto provider so stripe-node auto-selects its Node
    // provider; injecting SubtleCrypto here would needlessly require crypto.subtle.
    expect(provider).toBeUndefined()
  })

  it('supplies the SubtleCrypto provider on the Workers runtime', async () => {
    asWorkers()
    const event = { id: 'evt_3', type: 'payment_intent.succeeded' }
    const constructEventAsync = vi.fn().mockResolvedValue(event)
    const app = buildApp(constructEventAsync)
    app.post('/webhook', async (c) => {
      const e = await verifyStripeSignature(c, { secret: SECRET })
      return c.json({ type: e.type })
    })

    const res = await app.request('/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'sig_abc' },
      body: '{"hello":"world"}',
    })

    expect(res.status).toBe(200)
    expect(constructEventAsync).toHaveBeenCalledTimes(1)
    const provider = constructEventAsync.mock.calls[0]![4]
    expect(provider).toBeDefined() // SubtleCrypto provider for edge runtimes
  })

  it('throws when the signature header is missing', async () => {
    const constructEventAsync = vi.fn()
    const app = buildApp(constructEventAsync)
    app.post('/webhook', async (c) => {
      await verifyStripeSignature(c, { secret: SECRET })
      return c.body(null, 200)
    })

    const res = await app.request('/webhook', { method: 'POST', body: '{}' })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('missing Stripe signature header')
    expect(constructEventAsync).not.toHaveBeenCalled()
  })

  it('returns 400 (not 500) when signature verification fails', async () => {
    const constructEventAsync = vi.fn().mockRejectedValue(new Error('No signatures found'))
    const app = buildApp(constructEventAsync)
    app.post('/webhook', async (c) => {
      await verifyStripeSignature(c, { secret: SECRET })
      return c.body(null, 200)
    })

    const res = await app.request('/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'bad_sig' },
      body: '{}',
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('No signatures found')
  })

  it('honors a custom signature header', async () => {
    const constructEventAsync = vi.fn().mockResolvedValue({ id: 'evt_2', type: 'charge.refunded' })
    const app = buildApp(constructEventAsync)
    app.post('/webhook', async (c) => {
      await verifyStripeSignature(c, { secret: SECRET, signatureHeader: 'x-sig' })
      return c.body(null, 200)
    })

    const res = await app.request('/webhook', {
      method: 'POST',
      headers: { 'x-sig': 'sig_xyz' },
      body: '{}',
    })
    expect(res.status).toBe(200)
    expect(constructEventAsync.mock.calls[0]![1]).toBe('sig_xyz')
  })

  describe('without stripeMiddleware', () => {
    // Real signatures, verified by the real stripe SDK: no network involved.
    const signedRequest = () =>
      createWebhookRequest(
        createTestEvent('payment_intent.succeeded', { id: 'pi_1' }, { id: 'evt_no_mw' }),
        { secret: SECRET },
      )
    const buildBareApp = (options: Omit<VerifyStripeSignatureOptions, 'secret'> = {}) => {
      const app = new Hono()
      app.onError((err, c) => c.text(err.message, 500))
      app.post('/webhook', async (c) => {
        const event = await verifyStripeSignature(c, { secret: SECRET, ...options })
        return c.json({ id: event.id })
      })
      return app
    }

    it('builds a client from the STRIPE_SECRET_KEY env binding on Workers', async () => {
      asWorkers()
      const res = await buildBareApp().request(await signedRequest(), undefined, {
        STRIPE_SECRET_KEY: 'sk_test_123',
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ id: 'evt_no_mw' })
    })

    it('builds a client from { apiKey }', async () => {
      const res = await buildBareApp({ apiKey: 'sk_test_123' }).request(await signedRequest())
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ id: 'evt_no_mw' })
    })

    it('throws a clear error when no client or API key is available', async () => {
      vi.stubEnv('STRIPE_SECRET_KEY', undefined)
      const res = await buildBareApp().request(await signedRequest())
      expect(res.status).toBe(500)
      expect(await res.text()).toContain(
        'no Stripe client on context. Register stripeMiddleware(), or pass { apiKey }',
      )
    })
  })
})
