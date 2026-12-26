import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import Stripe from 'stripe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stripeErrorHandler } from '../src/errors'

const makeApp = (
  thrower: () => never,
  options?: { locale?: 'en' | 'ja'; fallback?: (e: Error) => Response },
) => {
  const app = new Hono()
  app.onError(stripeErrorHandler(options))
  app.get('/boom', () => thrower())
  return app
}

const cardError = (declineCode: string, message = 'Your card was declined.') =>
  new Stripe.errors.StripeCardError({
    type: 'card_error',
    message,
    decline_code: declineCode,
    requestId: 'req_123',
  } as never)

afterEach(() => {
  vi.restoreAllMocks()
})

describe('stripeErrorHandler', () => {
  it('maps StripeCardError → 402 with decline_code', async () => {
    const err = new Stripe.errors.StripeCardError({
      type: 'card_error',
      message: 'Your card was declined.',
      decline_code: 'insufficient_funds',
      requestId: 'req_123',
    } as never)
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(402)
    const body = await res.json()
    expect(body.error.type).toBe('card_error')
    expect(body.error.code).toBe('insufficient_funds')
    expect(body.error.requestId).toBe('req_123')
  })

  it('adds localized userMessage + retryable on card declines (ja)', async () => {
    const res = await makeApp(
      () => {
        throw cardError('insufficient_funds')
      },
      { locale: 'ja' },
    ).request('/boom')
    expect(res.status).toBe(402)
    const { error } = await res.json()
    expect(error.message).toBe('Your card was declined.')
    expect(error.userMessage).toBe('別のお支払い方法を使用してもう一度お試しください。')
    // insufficient_funds is a soft decline per Stripe's classification —
    // retrying later can succeed once the balance is topped up.
    expect(error.retryable).toBe(true)
  })

  it('resolves locale per request (Accept-Language)', async () => {
    const app = new Hono()
    app.onError(
      stripeErrorHandler({
        locale: (c) => (c.req.header('accept-language')?.startsWith('ja') ? 'ja' : 'en'),
      }),
    )
    app.get('/boom', () => {
      throw cardError('insufficient_funds')
    })

    const ja = await app.request('/boom', {
      headers: { 'accept-language': 'ja-JP,ja;q=0.9,en;q=0.8' },
    })
    expect((await ja.json()).error.userMessage).toContain('お支払い方法')

    const en = await app.request('/boom', {
      headers: { 'accept-language': 'en-US,en;q=0.9' },
    })
    expect((await en.json()).error.userMessage).toMatch(/alternative payment method/i)
  })

  it('marks hard declines as not retryable', async () => {
    const res = await makeApp(() => {
      throw cardError('restricted_card')
    }).request('/boom')
    const { error } = await res.json()
    expect(error.retryable).toBe(false)
  })

  it.each(['fraudulent', 'lost_card', 'stolen_card', 'merchant_blacklist'])(
    'masks sensitive decline code %s as generic_decline',
    async (code) => {
      const res = await makeApp(() => {
        throw cardError(code, `Raw: ${code}`)
      }).request('/boom')
      expect(res.status).toBe(402)
      const { error } = await res.json()
      const generic = await (
        await makeApp(() => {
          throw cardError('generic_decline')
        }).request('/boom')
      ).json()
      expect(error.code).toBe('generic_decline')
      expect(error.message).not.toContain(code)
      expect(error.userMessage).toBe(generic.error.userMessage)
      expect(error.retryable).toBe(generic.error.retryable)
      expect(JSON.stringify(error)).not.toContain(code)
    },
  )

  it('answers a sensitive decline as a plain card_error', async () => {
    const res = await makeApp(() => {
      throw cardError('stolen_card', 'Raw: stolen_card')
    }).request('/boom')
    const { error } = await res.json()
    expect(error).toMatchObject({
      type: 'card_error',
      code: 'generic_decline',
      message: 'Your card was declined.',
      requestId: 'req_123',
    })
  })

  it('leaves retryable unset when only err.code (card_declined) is present', async () => {
    const err = new Stripe.errors.StripeCardError({
      type: 'card_error',
      message: 'Your card was declined.',
      code: 'card_declined',
      requestId: 'req_123',
    } as never)
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    const { error } = await res.json()
    expect(error.code).toBe('card_declined')
    expect(error.retryable).toBeUndefined()
  })

  it('maps StripeInvalidRequestError → 400', async () => {
    const err = new Stripe.errors.StripeInvalidRequestError({
      type: 'invalid_request_error',
      message: 'Missing required param: amount.',
    } as never)
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(400)
    expect((await res.json()).error.type).toBe('invalid_request')
  })

  it.each([
    [
      'StripeInvalidRequestError',
      400,
      'invalid_request',
      new Stripe.errors.StripeInvalidRequestError({
        message: 'No such customer.',
        code: 'resource_missing',
        requestId: 'req_123',
      } as never),
    ],
    [
      'TemporarySessionExpiredError',
      400,
      'invalid_request',
      new Stripe.errors.TemporarySessionExpiredError({
        message: 'No such customer.',
        code: 'resource_missing',
        requestId: 'req_123',
      } as never),
    ],
    [
      'StripeIdempotencyError',
      409,
      'idempotency_error',
      new Stripe.errors.StripeIdempotencyError({
        message: 'No such customer.',
        code: 'resource_missing',
        requestId: 'req_123',
      } as never),
    ],
  ])('returns the code, message and request id of %s', async (_name, status, type, err) => {
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(status)
    // stripe-node 23+ prefixes the message with `[req_123] `; the body must not repeat it.
    expect(await res.json()).toEqual({
      error: {
        type,
        message: 'No such customer.',
        code: 'resource_missing',
        requestId: 'req_123',
      },
    })
  })

  it('maps StripeIdempotencyError → 409', async () => {
    const err = new Stripe.errors.StripeIdempotencyError({
      type: 'idempotency_error',
      message: 'Keys for non-idempotent requests can only be used once.',
    } as never)
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(409)
  })

  it('maps StripeSignatureVerificationError → 400 (no details leaked)', async () => {
    const err = new Stripe.errors.StripeSignatureVerificationError('sig', 'payload', {
      type: 'signature_verification_error',
    } as never)
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: {
        type: 'signature_verification_failed',
        message: 'Webhook signature verification failed.',
      },
    })
  })

  it.each([
    ['StripeRateLimitError', new Stripe.errors.StripeRateLimitError({ message: 'raw' } as never)],
    ['RateLimitError', new Stripe.errors.RateLimitError({ message: 'raw' } as never)],
  ])('maps %s → 429 asking the client to retry', async (_name, err) => {
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({
      error: { type: 'rate_limit', message: 'Stripe rate limit reached — retry the request.' },
    })
  })

  it('maps StripeRateLimitError → 429', async () => {
    const err = new Stripe.errors.StripeRateLimitError({
      type: 'rate_limit_error',
      message: 'Too many requests.',
    } as never)
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(429)
  })

  it.each([
    [
      'StripeConnectionError',
      new Stripe.errors.StripeConnectionError({
        message: 'connect ECONNREFUSED 10.0.0.1:443',
        requestId: 'req_123',
      } as never),
    ],
    [
      'StripeAPIError',
      new Stripe.errors.StripeAPIError({
        message: 'connect ECONNREFUSED 10.0.0.1:443',
        statusCode: 500,
        requestId: 'req_123',
      } as never),
    ],
  ])('tells the client that %s is safe to retry, without the raw message', async (_name, err) => {
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      error: {
        type: 'stripe_unavailable',
        message: 'Stripe request failed upstream — safe to retry.',
        requestId: 'req_123',
      },
    })
  })

  it('maps StripeConnectionError/StripeAPIError → 502', async () => {
    const conn = new Stripe.errors.StripeConnectionError({
      type: 'api_connection_error',
      message: 'Network error.',
    } as never)
    const res = await makeApp(() => {
      throw conn
    }).request('/boom')
    expect(res.status).toBe(502)
  })

  it('maps StripeAuthenticationError → 500 without leaking the raw message', async () => {
    const err = new Stripe.errors.StripeAuthenticationError({
      type: 'authentication_error',
      message: 'Invalid API Key provided: sk_live_****SENSITIVE****',
    } as never)
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error.message).toBe('Stripe integration is misconfigured.')
    expect(JSON.stringify(body)).not.toContain('sk_live')
  })

  it.each([
    [
      'StripePermissionError',
      new Stripe.errors.StripePermissionError({
        message: "The provided key 'sk_live_SENSITIVE' does not have access to account 'acct_1'.",
        statusCode: 403,
      } as never),
    ],
    [
      'StripeInvalidClientError (OAuth)',
      new Stripe.errors.StripeInvalidClientError({
        message: "No such API key: 'sk_live_SENSITIVE'",
        statusCode: 401,
      } as never),
    ],
  ])('maps %s → 500 without leaking the raw message', async (_name, err) => {
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      error: { type: 'stripe_auth_error', message: 'Stripe integration is misconfigured.' },
    })
  })

  it('passes HTTPException through untouched', async () => {
    const res = await makeApp(() => {
      throw new HTTPException(404, { message: 'nope' })
    }).request('/boom')
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('nope')
  })

  it('logs non-Stripe errors and returns a sanitized 500', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const err = new Error('hono-stripe: Stripe secret key not found.')
    const res = await makeApp(() => {
      throw err
    }).request('/boom')

    expect(consoleError).toHaveBeenCalledWith(err)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      error: { type: 'internal_error', message: 'Internal server error' },
    })
  })

  it('delegates non-Stripe errors to options.fallback without logging', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await makeApp(
      () => {
        throw new Error('custom')
      },
      { fallback: (e) => new Response(`handled: ${e.message}`, { status: 503 }) },
    ).request('/boom')
    expect(res.status).toBe(503)
    expect(await res.text()).toBe('handled: custom')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('uses statusCode for unknown StripeError subclasses with 4xx', async () => {
    const err = new Stripe.errors.StripeError({
      type: 'unknown',
      message: 'weird',
      statusCode: 422,
    } as never)
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(422)
  })

  it.each([400, 499])('returns the details of an unknown StripeError with status %i', async (n) => {
    const err = new Stripe.errors.StripeError({
      message: 'weird',
      code: 'some_code',
      statusCode: n,
    } as never)
    const res = await makeApp(() => {
      throw err
    }).request('/boom')
    expect(res.status).toBe(n)
    expect(await res.json()).toEqual({
      error: { type: 'stripe_error', message: 'weird', code: 'some_code' },
    })
  })

  it.each([undefined, 302, 500])(
    'hides the details of an unknown StripeError with status %s behind a 502',
    async (statusCode) => {
      const err = new Stripe.errors.StripeError({ message: 'weird', statusCode } as never)
      const res = await makeApp(() => {
        throw err
      }).request('/boom')
      expect(res.status).toBe(502)
      expect(await res.json()).toEqual({
        error: { type: 'stripe_error', message: 'Stripe request failed.' },
      })
    },
  )
})
