---

title: Payment UI
description: Render a working Stripe Payment Element from hono/jsx or HonoX — no React, no frontend build.
---

`hono-stripe/ui` renders the
[stripe-pwa-elements](https://github.com/stripe/stripe-pwa-elements)
`<stripe-payment-element>` web component. The component code loads from a CDN
as an ES module — nothing is bundled into your Worker, and no React or
frontend build step is required.

## Endpoint mode

The browser POSTs to your endpoint for a `client_secret`:

```tsx
import { type StripeClientSecretResponse, StripePaymentForm } from 'hono-stripe/ui'

app.get('/', (c) =>
  c.html(
    <StripePaymentForm
      endpoint="/api/payment-intent"
      publishableKey={c.env.STRIPE_PUBLISHABLE_KEY}
    />,
  ),
)

// POST /api/payment-intent must respond with a StripeClientSecretResponse
app.post('/api/payment-intent', async (c) => {
  const intent = await getStripe(c).paymentIntents.create({ amount: 1400, currency: 'usd' })
  // client_secret is nullable in the SDK types; the form needs a string.
  if (!intent.client_secret) throw new Error('PaymentIntent has no client_secret')
  return c.json({ clientSecret: intent.client_secret } satisfies StripeClientSecretResponse)
})
```

Pass `body` to POST JSON to the endpoint. Use it for a key the server looks
up and verifies, such as a cart id. Never send an amount or price from the
browser: the server decides what to charge.

```tsx
;<StripePaymentForm endpoint="/api/payment-intent" body={{ cartId }} />
```

If the request fails (a network error or a non-2xx response), the form shows
a `role="alert"` paragraph (id `<id>-error`) below the element. Its text is
the response's `error.userMessage` when the endpoint answers with a
`stripeErrorHandler` body, and `errorMessage` otherwise. The error is still
thrown, so it also appears in the browser console.

## SSR mode

Create the secret in the same request and skip the client fetch entirely:

```tsx
app.get('/', async (c) => {
  const intent = await getStripe(c).paymentIntents.create({ amount: 1400, currency: 'usd' })
  return c.html(
    <StripePaymentForm
      clientSecret={intent.client_secret!}
      publishableKey={c.env.STRIPE_PUBLISHABLE_KEY}
    />,
  )
})
```

## Checkout Session mode

```tsx
;<StripePaymentForm endpoint="/api/checkout-session" intent="checkout" />
```

Pass `clientSecret` instead of `endpoint` to create the session during SSR. In
both cases an inline module script starts the element with
`initStripeWithCheckoutSession()`, because the element's attributes always start
it in PaymentIntent mode. A Content Security Policy has to allow that script.

Pair with
`getStripe(c).checkout.sessions.create({ ui_mode: 'embedded_page', /* or 'custom' on recent SDKs */ ... })`.

## Props

| Prop             | Type                      | Notes                                                                                                                                        |
| ---------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `endpoint`       | `string`                  | POST → `StripeClientSecretResponse` (`{ clientSecret, publishableKey? }`). Required unless `clientSecret` set                                |
| `body`           | `unknown`                 | Endpoint mode: JSON request body, sent with `content-type: application/json`. A server-verified lookup key (e.g. a cart id), never an amount |
| `errorMessage`   | `string`                  | Endpoint mode: alert text when the request fails without an `error.userMessage`. Default `'Payment form failed to load. Please try again.'`  |
| `clientSecret`   | `string`                  | SSR mode — rendered into the page, no request                                                                                                |
| `publishableKey` | `string`                  | `pk_...`; in endpoint mode it's a fallback for the response                                                                                  |
| `intent`         | `'payment' \| 'checkout'` | Default `'payment'`                                                                                                                          |
| `id`             | `string`                  | Default: a unique generated id (safe for multiple forms per page)                                                                            |
| `class`          | `string`                  | Class on `<stripe-payment-element>`                                                                                                          |
| `src`            | `string`                  | Override the elements CDN module URL (self-hosting)                                                                                          |

Importing `hono-stripe/ui` also registers the `<stripe-payment-element>` type
with hono/jsx, so the raw tag type-checks too.

`StripeElementsScript` renders just the `<script type="module">` loader if you
need finer control.
