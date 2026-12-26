import { Hono } from 'hono'
import type { HtmlEscapedString } from 'hono/utils/html'
import { describe, expect, it, vi } from 'vitest'
import { STRIPE_ELEMENTS_CDN_URL, StripeElementsScript, StripePaymentForm } from '../src/ui'

const render = async (element: HtmlEscapedString | Promise<HtmlEscapedString>): Promise<string> => {
  const app = new Hono().get('/', (c) => c.html(element))
  const res = await app.request('/')
  return res.text()
}

const AsyncFunction = (async () => {}).constructor as new (
  ...params: string[]
) => (...args: unknown[]) => Promise<void>

type Node = Record<string, unknown>

// Runs the endpoint-mode bootstrap script from rendered HTML against a stub
// `fetch` and `document`, and reports what it did to the page.
const runBootstrap = async (html: string, fetch: typeof globalThis.fetch) => {
  const start = html.indexOf('let data;')
  const script = html.slice(start, html.indexOf('</script>', start))
  const nodes: Record<string, Node> = { form: {}, 'form-error': { hidden: true } }
  const document = { getElementById: (id: string) => nodes[id] ?? null }
  const error = await new AsyncFunction('fetch', 'document', script)(fetch, document).then(
    () => undefined,
    (err: unknown) => err,
  )
  return { element: nodes.form!, alert: nodes['form-error']!, error }
}

describe('StripeElementsScript', () => {
  it('renders a module script pointing at the default CDN URL', async () => {
    const html = await render(<StripeElementsScript />)
    expect(html).toContain(`src="${STRIPE_ELEMENTS_CDN_URL}"`)
    expect(html).toContain('type="module"')
  })

  it('honours a custom src', async () => {
    const html = await render(<StripeElementsScript src="/static/elements.js" />)
    expect(html).toContain('src="/static/elements.js"')
  })
})

describe('StripePaymentForm', () => {
  it('renders the element, loader script, and an endpoint bootstrap', async () => {
    const html = await render(
      <StripePaymentForm endpoint="/api/payment-intent" publishableKey="pk_test_1" />,
    )
    expect(html).toContain('<stripe-payment-element')
    expect(html).toMatch(/id="hono-stripe-payment-[0-9a-f-]{36}"/)
    expect(html).toContain('publishable-key="pk_test_1"')
    expect(html).toContain(STRIPE_ELEMENTS_CDN_URL)
    expect(html).toContain('fetch("/api/payment-intent"')
    expect(html).toContain('el.intentClientSecret = data.clientSecret')
  })

  it('uses checkoutSessionClientSecret in checkout mode', async () => {
    const html = await render(<StripePaymentForm endpoint="/api/checkout" intent="checkout" />)
    expect(html).toContain('el.checkoutSessionClientSecret = data.clientSecret')
  })

  it('renders an SSR clientSecret as an attribute without a bootstrap script', async () => {
    const html = await render(<StripePaymentForm clientSecret="pi_1_secret_abc" />)
    expect(html).toContain('intent-client-secret="pi_1_secret_abc"')
    expect(html).not.toContain('fetch(')
  })

  it('gives each form a unique id and targets it in its bootstrap', async () => {
    const html = await render(
      <>
        <StripePaymentForm endpoint="/a" />
        <StripePaymentForm endpoint="/b" />
      </>,
    )
    const ids = [...html.matchAll(/<stripe-payment-element id="([^"]+)"/g)].map((m) => m[1])
    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
    for (const id of ids) expect(html).toContain(`getElementById("${id}")`)
  })

  it('escapes < in inlined values so </script> cannot close the script', async () => {
    const html = await render(
      <StripePaymentForm
        endpoint="/x</script><script>alert(1)</script>"
        id="a</script>b"
        publishableKey="pk</script>"
      />,
    )
    const script = html.slice(html.indexOf('const res = await fetch'))
    expect(script.slice(0, script.indexOf('</script>'))).toContain('el.intentClientSecret')
    expect(html).not.toContain('<script>alert(1)')
    expect(html).toContain('\\u003c/script>')
  })

  it('throws when neither endpoint nor clientSecret is provided', async () => {
    const app = new Hono().get('/', (c) => c.html(<StripePaymentForm publishableKey="pk_test_1" />))
    app.onError((err, c) => c.text(err.message, 500))
    const res = await app.request('/')
    expect(res.status).toBe(500)
    expect(await res.text()).toContain('requires either `clientSecret`')
  })
})

describe('StripePaymentForm endpoint bootstrap', () => {
  const clientSecretResponse = () =>
    Response.json({ clientSecret: 'pi_1_secret_abc', publishableKey: 'pk_from_server' })

  it('posts body as JSON and assigns the returned client secret', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => clientSecretResponse())
    const html = await render(
      <StripePaymentForm id="form" endpoint="/api/pi" body={{ cartId: 'cart_1' }} />,
    )

    const { element, alert, error } = await runBootstrap(html, fetch)

    expect(error).toBeUndefined()
    expect(fetch).toHaveBeenCalledWith('/api/pi', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"cartId":"cart_1"}',
    })
    expect(element).toEqual({
      publishableKey: 'pk_from_server',
      intentClientSecret: 'pi_1_secret_abc',
    })
    expect(alert).toEqual({ hidden: true })
  })

  it('sends no body or content-type when body is not given', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => clientSecretResponse())
    const html = await render(<StripePaymentForm id="form" endpoint="/api/pi" />)

    await runBootstrap(html, fetch)

    expect(fetch).toHaveBeenCalledWith('/api/pi', { method: 'POST' })
  })

  it('escapes </script> in body and still sends it unchanged', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => clientSecretResponse())
    const body = { note: '</script><script>alert(1)</script>' }
    const html = await render(<StripePaymentForm id="form" endpoint="/api/pi" body={body} />)

    expect(html).not.toContain('<script>alert(1)')
    const { error } = await runBootstrap(html, fetch)
    expect(error).toBeUndefined()
    expect(fetch.mock.calls[0]![1]!.body).toBe(JSON.stringify(body))
  })

  it('renders an SSR Checkout Session secret as the checkout attribute', async () => {
    const html = await render(
      <StripePaymentForm clientSecret="cs_1_secret_abc" intent="checkout" />,
    )
    expect(html).toContain('checkout-session-client-secret="cs_1_secret_abc"')
    expect(html).not.toContain('intent-client-secret=')
  })

  it('renders a hidden alert in endpoint mode only', async () => {
    const endpointHtml = await render(<StripePaymentForm id="form" endpoint="/api/pi" />)
    const ssrHtml = await render(<StripePaymentForm id="form" clientSecret="pi_1_secret_abc" />)

    expect(endpointHtml).toContain('<p id="form-error" role="alert" hidden=""></p>')
    expect(ssrHtml).not.toContain('role="alert"')
  })

  it("shows the error response's userMessage and rethrows", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(
        { error: { type: 'card_error', message: 'declined', userMessage: 'Use another card.' } },
        { status: 402 },
      ),
    )
    const html = await render(<StripePaymentForm id="form" endpoint="/api/pi" />)

    const { element, alert, error } = await runBootstrap(html, fetch)

    expect(alert).toEqual({ hidden: false, textContent: 'Use another card.' })
    expect(element).toEqual({})
    expect(error).toBeInstanceOf(Error)
  })

  it('shows errorMessage when the request fails without a userMessage', async () => {
    const networkDown = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError('Failed to fetch')
    })
    const serverError = vi.fn<typeof globalThis.fetch>(
      async () => new Response('Internal Server Error', { status: 500 }),
    )
    const custom = await render(
      <StripePaymentForm id="form" endpoint="/api/pi" errorMessage="Could not load payment." />,
    )
    const defaulted = await render(<StripePaymentForm id="form" endpoint="/api/pi" />)

    const rejected = await runBootstrap(custom, networkDown)
    const failed = await runBootstrap(defaulted, serverError)

    expect(rejected.alert).toEqual({ hidden: false, textContent: 'Could not load payment.' })
    expect(rejected.error).toBeInstanceOf(TypeError)
    expect(failed.alert).toEqual({
      hidden: false,
      textContent: 'Payment form failed to load. Please try again.',
    })
  })
})
