import { html, raw } from 'hono/html'
import type { Child, FC } from 'hono/jsx'

/**
 * Server-side JSX helpers (hono/jsx, HonoX-compatible) that render the
 * [stripe-pwa-elements](https://github.com/stripe/stripe-pwa-elements) web
 * components — Payment Element without React.
 *
 * The browser-side component code is NOT bundled here: it is loaded as an ES
 * module from a CDN (default jsDelivr) or wherever {@link StripeElementsScript}'s
 * `src` points. This module only produces the markup + bootstrap script.
 */

/**
 * Module URL for the stripe-pwa-elements lazy loader (registers all
 * `stripe-*` custom elements). Pinned to major version 3.
 */
export const STRIPE_ELEMENTS_CDN_URL =
  'https://cdn.jsdelivr.net/npm/stripe-pwa-elements@3/dist/stripe-elements/stripe-elements.esm.js'

interface StripePaymentElementAttributes {
  id?: string
  class?: string
  style?: string
  'publishable-key'?: string
  'intent-client-secret'?: string
  'checkout-session-client-secret'?: string
  children?: Child
}

declare module 'hono/jsx' {
  namespace JSX {
    interface IntrinsicElements {
      'stripe-payment-element': StripePaymentElementAttributes
    }
  }
}

export interface StripeElementsScriptProps {
  /** Module URL for the elements bundle. Default: {@link STRIPE_ELEMENTS_CDN_URL}. */
  src?: string
}

/**
 * `<script type="module">` tag that registers the stripe-pwa-elements custom
 * elements. Rendering it more than once is harmless — module scripts are
 * deduplicated by URL — so components below include it unconditionally.
 */
export const StripeElementsScript: FC<StripeElementsScriptProps> = ({
  src = STRIPE_ELEMENTS_CDN_URL,
}) => <script type="module" src={src} />

/** JSON body a {@link StripePaymentForm} `endpoint` must respond with. */
export interface StripeClientSecretResponse {
  /** PaymentIntent or Checkout Session `client_secret`. */
  clientSecret: string
  /** Publishable key (`pk_...`); wins over the form's `publishableKey` prop. */
  publishableKey?: string
}

export interface StripePaymentFormProps {
  /**
   * Server endpoint (POST) responding with a {@link StripeClientSecretResponse}
   * — typically backed by `getStripe(c).paymentIntents.create` /
   * `getStripe(c).checkout.sessions.create`.
   * Required unless `clientSecret` is given.
   */
  endpoint?: string
  /**
   * JSON body for the `endpoint` POST, sent with
   * `content-type: application/json`. Use it for a server-side lookup key such
   * as a cart id, which the server must verify. Never send an amount or price:
   * the server decides those.
   */
  body?: unknown
  /**
   * Text for the form's `role="alert"` element (id `<id>-error`) when the
   * `endpoint` request fails and the response carries no `error.userMessage`
   * (which `stripeErrorHandler` sends for card declines). Default:
   * `'Payment form failed to load. Please try again.'`
   */
  errorMessage?: string
  /**
   * A `client_secret` created during SSR (via `getStripe(c)` in the same
   * request). When set, no fetch is made (`endpoint` is ignored) and the
   * secret is rendered into the page: as an element attribute, or for
   * `intent="checkout"` in the inline script that starts the element.
   */
  clientSecret?: string
  /**
   * Stripe publishable key (`pk_...`). In endpoint mode it is only a fallback —
   * a `publishableKey` in the endpoint response wins.
   */
  publishableKey?: string
  /** Which kind of secret drives the element. Default: `payment`. */
  intent?: 'payment' | 'checkout'
  /** DOM id for the `<stripe-payment-element>`. Default: a unique generated id. */
  id?: string
  class?: string
  /** Passed through to {@link StripeElementsScript}. */
  src?: string
}

/**
 * Renders a `<stripe-payment-element>` wired to a PaymentIntent or embedded
 * Checkout Session client_secret.
 *
 * Two modes:
 * - **`endpoint`** (client fetch): the browser POSTs to `endpoint`, expects a
 *   {@link StripeClientSecretResponse} back, and assigns it to the element.
 * - **`clientSecret`** (SSR): the secret is rendered into the page — no
 *   client-side fetch.
 *
 * @example
 * ```tsx
 * app.get('/', (c) => c.html(
 *   <StripePaymentForm endpoint="/api/payment-intent" publishableKey={c.env.STRIPE_PK} />
 * ))
 * ```
 */
export const StripePaymentForm: FC<StripePaymentFormProps> = (props) => {
  const {
    endpoint,
    body,
    clientSecret,
    publishableKey,
    errorMessage = 'Payment form failed to load. Please try again.',
  } = props
  if (!clientSecret && !endpoint) {
    throw new Error(
      'hono-stripe/ui: <StripePaymentForm> requires either `clientSecret` or `endpoint`.',
    )
  }
  const id = props.id ?? `hono-stripe-payment-${crypto.randomUUID()}`
  const checkout = props.intent === 'checkout'
  // Comments stay above the JSX because the ones inside it are shipped in the bundle.
  // - Checkout Session mode is started by the inline script alone: a key attribute would start
  //   the element in PaymentIntent mode.
  // - Without a `body`, JSON.stringify omits the undefined `headers` and `body`.
  // - `<` is escaped so that a value containing `</script>` cannot close the element.
  return (
    <>
      <stripe-payment-element
        id={id}
        class={props.class}
        {...(!checkout && {
          'publishable-key': publishableKey,
          'intent-client-secret': clientSecret,
        })}
      />
      <StripeElementsScript src={props.src} />
      {(checkout || !clientSecret) &&
        html`<p id="${id}-error" role="alert" hidden=""></p><script type="module">const form = ${raw(
          JSON.stringify({
            id,
            checkout,
            endpoint,
            clientSecret,
            publishableKey,
            errorMessage,
            init: {
              method: 'POST',
              headers: body === undefined ? body : { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            },
          }).replace(/</g, '\\u003c'),
        )};
let data = form;
try {
if (!form.clientSecret) {
const res = await fetch(form.endpoint, form.init);
data = await res.json().catch(() => null);
if (!res.ok) throw new Error('hono-stripe/ui: endpoint failed: ' + res.status);
}
const el = document.getElementById(form.id);
const { clientSecret } = data;
const publishableKey = data.publishableKey ?? form.publishableKey;
if (form.checkout) {
el.checkoutSessionClientSecret = clientSecret;
await customElements.whenDefined('stripe-payment-element');
await el.initStripeWithCheckoutSession(publishableKey, clientSecret);
} else {
el.publishableKey = publishableKey;
el.intentClientSecret = clientSecret;
}
} catch (err) {
const alert = document.getElementById(form.id + '-error');
alert.textContent = data?.error?.userMessage || form.errorMessage;
alert.hidden = false;
throw err;
}</script>`}
    </>
  )
}
