---

title: Webhooks
description: Signature verification, typed per-event routing, and delivery deduplication with stripeWebhook.
---

`stripeWebhook` composes the three things every Stripe webhook endpoint needs:

1. **Verify** — `constructEventAsync` (async WebCrypto, so it works on
   Cloudflare Workers). Missing or invalid signatures return `400`, not `500`,
   so Stripe doesn't retry unverifiable requests.
2. **Route** — handlers keyed by event type. `event.data.object` is narrowed
   to the concrete resource type (`Stripe.PaymentIntent`,
   `Stripe.Checkout.Session`, …) for every event type the installed SDK knows.
3. **Dedupe** — Stripe retries deliveries for up to ~3 days. A store records
   processed `event.id`s so repeats are acknowledged without re-running the
   handler.

```ts
import { stripeWebhook, memoryEventStore } from 'hono-stripe/webhook'

app.post(
  '/webhook',
  stripeWebhook({
    // Secret resolution: `secret` (string or (c) => string) →
    // env binding / process.env[webhookSecretVar] (default STRIPE_WEBHOOK_SECRET)
    secret: (c) => c.env.STRIPE_WEBHOOK_SECRET,

    dedupe: memoryEventStore(),

    on: {
      'payment_intent.succeeded': (event) => {
        console.log(event.data.object.amount) // typed Stripe.PaymentIntent
      },
      'customer.subscription.deleted': async (event) => {
        await downgrade(event.data.object.customer) // typed Stripe.Subscription
      },
    },

    // Verified events with no handler → default 200 { received: true }.
    onUnhandled: (event, c) => c.json({ ignored: event.type }),
  }),
)
```

## Handler contract

- Return a `Response` (`c.json(...)`, `c.text(...)`, …) to control the reply,
  or nothing for the default `200 { received: true }`.
- Throwing surfaces as a `500` via Hono error handling → Stripe retries. Since
  the dedupe claim is released when the handler throws (or returns a non-2xx
  `Response`), retried deliveries are processed normally.

## Typed `c.env`

TypeScript does not infer your app's `Env` from `app.post(path, stripeWebhook(...))`,
so `c.env` is `any` in handlers, `secret`, `dedupe` and `onUnhandled` unless
you pass the Env yourself:

```ts
type AppEnv = { Bindings: { DB: D1Database; STRIPE_WEBHOOK_SECRET: string } }

const app = new Hono<AppEnv>()

app.post(
  '/webhook',
  stripeWebhook<AppEnv>({
    secret: (c) => c.env.STRIPE_WEBHOOK_SECRET, // string
    dedupe: (c) => d1EventStore(c.env.DB), // D1Database
    on: {
      'payment_intent.succeeded': async (event, c) => {
        await c.env.DB.prepare('...').run() // typed
      },
    },
  }),
)
```

## Deduplication stores

```ts
interface StripeEventStore {
  claim(eventId: string, ttlSeconds: number): Promise<boolean> // atomic
  release(eventId: string): Promise<void>
}
```

`claim` runs **before** the handler and must be atomic: of concurrent
deliveries of the same event, exactly one gets `true`. The others are
acknowledged as `duplicate` without running the handler. If the handler throws
or returns a non-2xx response, the router calls `release` so Stripe's retry can
claim it again. A failing `release` is retried twice, so releasing twice must be
harmless.

If the store stays down, the claim remains and the router logs the event id
with `console.error`. Stripe's retries of that event are then acknowledged as
duplicates without running the handler, until you delete the claim or
`dedupeTtlSeconds` expires. Delete the claim, then resend the event from the
Stripe Dashboard.

:::caution
Workers KV is eventually consistent and has no conditional write, so it cannot
implement `claim` — two locations can both see "not claimed". Use a store with
atomic writes (D1, a Durable Object, Postgres, DynamoDB conditional writes,
Redis `SET NX`). If a process crashes mid-handler the claim stays until
`dedupeTtlSeconds` expires; keep handlers idempotent as a second line of
defense.
:::

| Store                        | Use for                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `d1EventStore(db, options?)` | Cloudflare D1 (production on Workers)                                            |
| `memoryEventStore()`         | Dev, tests, single-process Node                                                  |
| Your own                     | Durable Objects, DynamoDB, Postgres, Redis… implement the two methods atomically |

On Workers, env bindings only exist at request time — pass a factory:

```ts
import { d1EventStore, stripeWebhook } from 'hono-stripe/webhook'

stripeWebhook({
  dedupe: (c) => d1EventStore(c.env.DB),
  // ...
})
```

Default retention is 3 days (`dedupeTtlSeconds`), matching Stripe's retry
window.

### D1

`d1EventStore` claims an event with one upsert statement, which SQLite runs
atomically: it inserts the id, or takes over a row whose claim has expired,
and leaves a live claim untouched. Create its table once, for example in a D1
migration:

```sql
CREATE TABLE IF NOT EXISTS stripe_events (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
```

Options:

- `table` (default `stripe_events`) names another table with the same
  columns. It must be a plain SQL identifier; anything else throws.
- `keyPrefix` (default `stripe:evt:`) is prepended to each stored event id.

Expired rows are replaced when the same event id is claimed again but are
never deleted. To keep the table small, prune it on a schedule (a Cron
Trigger, for example) with
`DELETE FROM stripe_events WHERE expires_at <= unixepoch()`.

### Custom store examples

The interface is deliberately minimal — two async methods — so any storage
with an atomic conditional write works.

**DynamoDB** (conditional put is atomic; TTL attribute handles cleanup):

```ts
import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  DynamoDBClient,
  PutItemCommand,
} from '@aws-sdk/client-dynamodb'
import type { StripeEventStore } from 'hono-stripe/webhook'

const dynamoEventStore = (client: DynamoDBClient, table: string): StripeEventStore => ({
  claim: async (eventId, ttlSeconds) => {
    const now = Math.floor(Date.now() / 1000)
    try {
      await client.send(
        new PutItemCommand({
          TableName: table,
          Item: {
            id: { S: `stripe:evt:${eventId}` },
            ttl: { N: String(now + ttlSeconds) },
          },
          // Succeeds only if absent (or an expired item TTL has not swept yet).
          ConditionExpression: 'attribute_not_exists(id) OR #ttl < :now',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':now': { N: String(now) } },
        }),
      )
      return true
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false
      throw err
    }
  },
  release: async (eventId) => {
    await client.send(
      new DeleteItemCommand({
        TableName: table,
        Key: { id: { S: `stripe:evt:${eventId}` } },
      }),
    )
  },
})
```

## Standalone use without `stripeMiddleware`

Verification is local HMAC — no Stripe API call. When `c.var.stripe` is unset,
`stripeWebhook` and `verifyStripeSignature` build a verification client from
`apiKey`, else the `STRIPE_SECRET_KEY` env binding / `process.env` value
(`apiKeyVar` overrides the name), so neither needs the middleware. `apiVersion`
and `config` are passed to that client as in `stripeMiddleware`.

## Raw request body

Verification reads the body with `c.req.text()` and checks the signature
against those exact bytes. Hono caches the body it reads through `c.req`, so
middleware that calls `c.req.json()` or `c.req.arrayBuffer()` first is fine.
Two things break verification:

- Reading `c.req.raw` directly (`c.req.raw.json()`, `c.req.raw.text()`)
  consumes the stream, and verification fails with a `500`.
- Middleware that rewrites the body (re-serialized JSON, trimmed whitespace)
  changes the signed bytes, so the request is rejected with a `400` that looks
  like a bad signature.

## The bare primitive

Prefer a `switch`? `verifyStripeSignature` stays available. It resolves its
verification client the same way as `stripeWebhook` (see above):

```ts
import { verifyStripeSignature } from 'hono-stripe/webhook'

app.post('/webhook', async (c) => {
  const event = await verifyStripeSignature(c, { secret: c.env.STRIPE_WEBHOOK_SECRET })
  switch (event.type /* ... */) {
  }
  return c.body(null, 200)
})
```
