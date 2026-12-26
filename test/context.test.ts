import { Hono } from 'hono'
import Stripe from 'stripe'
import { describe, expect, it } from 'vitest'
import { getStripe } from '../src/context'
import { stripeMiddleware } from '../src/middleware'

const buildApp = () => {
  const app = new Hono()
  app.onError((err, c) => c.text(err.message, 500))
  return app
}

describe('getStripe', () => {
  it('returns the client that stripeMiddleware put on the context', async () => {
    const app = buildApp()
    app.use(stripeMiddleware({ apiKey: 'sk_test_123' }))
    app.get('/', (c) =>
      c.json({
        isStripe: getStripe(c) instanceof Stripe,
        same: getStripe(c) === c.get('stripe' as never),
      }),
    )
    const res = await app.request('/')
    expect(await res.json()).toEqual({ isStripe: true, same: true })
  })

  it('names the missing middleware when it has not run', async () => {
    const app = buildApp()
    app.get('/', (c) => c.json({ stripe: getStripe(c) }))
    const res = await app.request('/')
    expect(res.status).toBe(500)
    expect(await res.text()).toContain('Did you register stripeMiddleware()')
  })
})
