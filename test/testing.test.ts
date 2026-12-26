import { Hono } from 'hono'
import Stripe from 'stripe'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { createTestEvent, createWebhookRequest, signStripePayload } from '../src/testing'
import type { StripeWebhookHandler, TypedStripeEvent } from '../src/webhooks'

const SECRET = 'whsec_test_signing_secret'
// constructEventAsync performs HMAC verification locally — no network needed.
const stripe = new Stripe('sk_test_123')

describe('signStripePayload', () => {
  it('produces a t=...,v1=... header that constructEventAsync accepts', async () => {
    const payload = JSON.stringify({ id: 'evt_1', type: 'ping' })
    const header = await signStripePayload(payload, SECRET)

    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/)

    const event = await stripe.webhooks.constructEventAsync(payload, header, SECRET)
    expect(event.id).toBe('evt_1')
  })

  it('stamps the current time in Unix seconds by default', async () => {
    const before = Math.floor(Date.now() / 1000)
    const header = await signStripePayload('{}', SECRET)
    const timestamp = Number(/^t=(\d+),/.exec(header)![1])
    expect(timestamp).toBeGreaterThanOrEqual(before)
    expect(timestamp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
  })

  it('respects an explicit timestamp (old timestamps fail tolerance)', async () => {
    const payload = '{}'
    const old = Math.floor(Date.now() / 1000) - 3600
    const header = await signStripePayload(payload, SECRET, old)
    await expect(stripe.webhooks.constructEventAsync(payload, header, SECRET, 300)).rejects.toThrow(
      /timestamp/i,
    )
  })
})

describe('createTestEvent', () => {
  it('builds a Stripe.Event-shaped fixture around the object', () => {
    const event = createTestEvent('payment_intent.succeeded', { id: 'pi_1', amount: 1400 })
    expect(event.object).toBe('event')
    expect(event.type).toBe('payment_intent.succeeded')
    expect(event.data.object).toEqual({ id: 'pi_1', amount: 1400 })
    expect(event.id).toMatch(/^evt_test_/)
    expect(event.livemode).toBe(false)
  })

  it('returns the event type a webhook handler receives', async () => {
    const amounts: number[] = []
    const handler: StripeWebhookHandler<TypedStripeEvent<'payment_intent.succeeded'>> = (event) => {
      expectTypeOf(event.data.object.amount).toEqualTypeOf<number>()
      amounts.push(event.data.object.amount)
    }
    const event = createTestEvent('payment_intent.succeeded', { id: 'pi_1', amount: 1400 })
    const app = new Hono().get('/', async (c) => (await handler(event, c)) ?? c.text('ok'))

    await app.request('/')

    expectTypeOf(event).toEqualTypeOf<TypedStripeEvent<'payment_intent.succeeded'>>()
    expect(amounts).toEqual([1400])
  })

  it('rejects fixture fields whose type does not match the resource', () => {
    // @ts-expect-error amount is a number on Stripe.PaymentIntent
    createTestEvent('payment_intent.succeeded', { amount: '1400' })
  })
})

describe('createWebhookRequest', () => {
  it('returns a Request whose signature verifies end-to-end', async () => {
    const req = await createWebhookRequest(
      createTestEvent('checkout.session.completed', { id: 'cs_1' }),
      { secret: SECRET, url: 'http://localhost/webhook' },
    )

    expect(req.method).toBe('POST')
    expect(req.headers.get('content-type')).toBe('application/json')
    expect(req.headers.get('stripe-signature')).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/)

    const event = await stripe.webhooks.constructEventAsync(
      await req.text(),
      req.headers.get('stripe-signature')!,
      SECRET,
    )
    expect(event.type).toBe('checkout.session.completed')
  })

  it('merges extra headers given as Headers, tuples, or a record', async () => {
    const base = { secret: SECRET }
    const fromInstance = await createWebhookRequest('{}', {
      ...base,
      headers: new Headers({ 'x-a': '1' }),
    })
    const fromTuples = await createWebhookRequest('{}', { ...base, headers: [['x-a', '2']] })
    const fromRecord = await createWebhookRequest('{}', {
      ...base,
      headers: { 'x-a': '3', 'content-type': 'text/plain' },
    })
    expect(fromInstance.headers.get('x-a')).toBe('1')
    expect(fromTuples.headers.get('x-a')).toBe('2')
    expect(fromRecord.headers.get('x-a')).toBe('3')
    expect(fromRecord.headers.get('content-type')).toBe('text/plain')
    expect(fromRecord.headers.get('stripe-signature')).toMatch(/^t=/)
  })

  it('accepts a pre-serialized payload and signs exactly those bytes', async () => {
    const payload = '{"a":1,  "b":[true]}'
    const req = await createWebhookRequest(payload, { secret: SECRET })
    expect(await req.text()).toBe(payload)
    const event = await stripe.webhooks.constructEventAsync(
      payload,
      req.headers.get('stripe-signature')!,
      SECRET,
    )
    expect(event).toBeTruthy()
  })
})
