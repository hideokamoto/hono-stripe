import { Agent } from 'node:https'
import Stripe from 'stripe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  __cacheSize,
  __resetCaches,
  getStripeClient,
  type StripeClientConfig,
} from '../src/runtime'
import type { StripeMiddlewareOptions } from '../src/types'

const KEY = 'sk_test_123'

type HttpClient = NonNullable<StripeClientConfig['httpClient']>

// A distinct dummy httpClient. Its methods are dropped by JSON.stringify, so two
// instances serialize to the same string ("{}") — exactly the collision the old
// cache key fell into.
const dummyHttpClient = (): HttpClient =>
  ({
    getClientName: () => 'dummy',
    makeRequest: () => Promise.reject(new Error('not implemented')),
  }) as unknown as HttpClient

beforeEach(() => __resetCaches())

describe('getStripeClient cache keying', () => {
  it('returns distinct clients for the same key but different config.httpClient', () => {
    const optionsA: StripeMiddlewareOptions = { config: { httpClient: dummyHttpClient() } }
    const optionsB: StripeMiddlewareOptions = { config: { httpClient: dummyHttpClient() } }

    const a = getStripeClient(KEY, optionsA)
    const b = getStripeClient(KEY, optionsB)

    expect(a).not.toBe(b)
  })

  it('returns the same cached client for the same options object', () => {
    const options: StripeMiddlewareOptions = { config: { httpClient: dummyHttpClient() } }
    const first = getStripeClient(KEY, options)
    const second = getStripeClient(KEY, options)
    expect(first).toBe(second)
  })

  it('still caches for equivalent serializable options', () => {
    const a = getStripeClient(KEY, {})
    const b = getStripeClient(KEY, {})
    expect(a).toBe(b)
  })

  it('gives each config that cannot be serialized its own client', () => {
    const circular = (): StripeMiddlewareOptions => {
      const httpAgent = new Agent() as Agent & { self?: Agent }
      httpAgent.self = httpAgent
      return { config: { httpAgent } }
    }
    const options = circular()
    const client = getStripeClient(KEY, options)
    expect(client).toBeInstanceOf(Stripe)
    expect(getStripeClient(KEY, options)).toBe(client)
    expect(getStripeClient(KEY, circular())).not.toBe(client)
  })

  it('does not throw when called without options (untyped JS caller)', () => {
    // TypeScript's type system prevents this at compile time, but a JS caller
    // (no type checking) can still omit `options` or pass `null`. The WeakMap
    // used internally throws on a non-object key, so this must not reach it.
    expect(() =>
      getStripeClient(KEY, undefined as unknown as StripeMiddlewareOptions),
    ).not.toThrow()
    expect(() => getStripeClient(KEY, null as unknown as StripeMiddlewareOptions)).not.toThrow()
  })
})

// What reaches Stripe, observed at the global fetch that the SDK uses on Workers.
describe('getStripeClient on Workers', () => {
  const stubFetch = () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' })
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ id: 'cus_1', object: 'customer' }),
    )
    vi.stubGlobal('fetch', fetch)
    const sentHeaders = () => fetch.mock.calls.map(([, init]) => new Headers(init!.headers))
    return { fetch, sentHeaders }
  }
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends requests through the global fetch', async () => {
    const { fetch, sentHeaders } = stubFetch()

    const customer = await getStripeClient(KEY, {}).customers.retrieve('cus_1')

    expect(customer.id).toBe('cus_1')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(fetch.mock.calls[0]![0])).toBe('https://api.stripe.com/v1/customers/cus_1')
    expect(sentHeaders()[0]!.get('authorization')).toBe(`Bearer ${KEY}`)
  })

  it('uses a caller-supplied httpClient instead of fetch', async () => {
    const { fetch } = stubFetch()
    const makeRequest = vi.fn().mockRejectedValue(new Error('custom client'))
    const httpClient = { ...dummyHttpClient(), makeRequest } as unknown as HttpClient
    const stripe = getStripeClient(KEY, { config: { httpClient, maxNetworkRetries: 0 } })

    await expect(stripe.customers.retrieve('cus_1')).rejects.toThrow()

    expect(makeRequest).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps clients of different connected accounts apart under one key', async () => {
    const { sentHeaders } = stubFetch()
    const forAccount = (stripeAccount: string) =>
      getStripeClient(KEY, { config: { stripeAccount } })

    await forAccount('acct_a').customers.retrieve('cus_1')
    await forAccount('acct_b').customers.retrieve('cus_1')

    expect(sentHeaders().map((h) => h.get('stripe-account'))).toEqual(['acct_a', 'acct_b'])
    expect(forAccount('acct_a')).toBe(forAccount('acct_a'))
  })

  it('sends the apiVersion option, overriding config.apiVersion', async () => {
    const { sentHeaders } = stubFetch()
    type ApiVersion = StripeMiddlewareOptions['apiVersion']
    const config = { apiVersion: '2024-01-01' as ApiVersion }
    const versions = ['2025-01-01', '2026-01-01'] as unknown as ApiVersion[]

    for (const apiVersion of versions) {
      await getStripeClient(KEY, { apiVersion, config }).customers.retrieve('cus_1')
    }

    expect(sentHeaders().map((h) => h.get('stripe-version'))).toEqual(versions)
  })

  it('keeps config.apiVersion when the apiVersion option is absent', async () => {
    const { sentHeaders } = stubFetch()
    const config = { apiVersion: '2024-01-01' } as unknown as StripeClientConfig
    await getStripeClient(KEY, { config }).customers.retrieve('cus_1')
    expect(sentHeaders()[0]!.get('stripe-version')).toBe('2024-01-01')
  })
})

describe('getStripeClient cache eviction', () => {
  it('does not grow past the cap when many distinct keys are inserted', () => {
    const cap = 100
    const overflow = 25
    for (let i = 0; i < cap + overflow; i++) {
      getStripeClient(`sk_test_${i}`, {})
    }
    expect(__cacheSize()).toBeLessThanOrEqual(cap)
  })

  it('evicts the oldest entry once the cap is exceeded', () => {
    const cap = 100
    const first = getStripeClient('sk_test_first', {})
    // Fill the remaining slots plus one, evicting the oldest (first) entry.
    for (let i = 0; i < cap; i++) {
      getStripeClient(`sk_test_${i}`, {})
    }
    // The first entry should have been evicted, so a fresh client is built.
    const firstAgain = getStripeClient('sk_test_first', {})
    expect(firstAgain).not.toBe(first)
  })

  it('keeps the other clients when one is evicted', () => {
    const clients = Array.from({ length: 101 }, (_, i) => getStripeClient(`sk_test_${i}`, {}))
    expect(__cacheSize()).toBe(100)
    expect(getStripeClient('sk_test_1', {})).toBe(clients[1])
    expect(getStripeClient('sk_test_100', {})).toBe(clients[100])
  })
})
