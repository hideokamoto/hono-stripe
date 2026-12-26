---

title: Webhooks
description: Signature verification, typed per-event routing, and delivery deduplication with stripeWebhook.
---

`stripeWebhook` composes the three things every Stripe webhook endpoint needs:

1. **Verify** — `constructEventAsync` (async WebCrypto, so it works on
   Cloudflare Workers). Missing or invalid signatures return `400`.
   Stripe retries any non-2xx response, so a wrong signing secret shows up as
   repeated failed deliveries in the Dashboard.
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
- Throwing goes to Hono's error handling: a `500` by default, or the status of
  a thrown `HTTPException` / your own `onError`. Stripe retries any non-2xx. Since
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
claim it again. A failing `release` is retried twice.

With these two methods alone, a claim cannot tell "in progress" from "done":

- If the process crashes mid-handler, or the store stays down while the claim is
  released, Stripe's retries are acknowledged as duplicates and the event is not
  processed. The router logs the event id with `console.error` when a release
  fails. Delete the claim, then resend the event from the Stripe Dashboard.
- A retried `release` can remove the claim of another delivery that took the
  event in between.

### Leases

`StripeEventLeaseStore` closes both gaps. `d1EventStore` and `memoryEventStore`
implement it, on the same table as before:

```ts
interface StripeEventLeaseStore extends StripeEventStore {
  // atomic: exactly one concurrent caller gets 'started'
  start(eventId: string, leaseSeconds: number): Promise<'started' | 'processing' | 'done'>
  complete(eventId: string, ttlSeconds: number): Promise<void>
  abandon(eventId: string): Promise<void>
}
```

| `start` returns | Meaning                              | Response                            |
| --------------- | ------------------------------------ | ----------------------------------- |
| `'started'`     | This delivery runs the handler       | The handler's                       |
| `'processing'`  | Another delivery is running it       | `409`, so Stripe retries later      |
| `'done'`        | The event was processed successfully | `200 { received, duplicate: true }` |

The router calls `complete` after the handler succeeds and `abandon` after it
fails. It never retries `abandon`, and skips it once the lease has expired,
because the lease may then belong to the next delivery. A lease that expires
while `abandon` is on its way to the store is not covered. If neither reaches the store, the lease expires after
`dedupeLeaseSeconds` (default 600) and the next retry runs the handler.

Set `dedupeLeaseSeconds` above your slowest handler: once a lease expires, a
retry can run the handler while the first delivery is still working.

:::caution
Workers KV is eventually consistent and has no conditional write, so it cannot
implement `claim` or `start` — two locations can both see "not claimed". Use a
store with atomic writes (D1, a Durable Object, Postgres, DynamoDB conditional
writes, Redis `SET NX`). Keep handlers idempotent as a second line of defense: a
crash after the handler's side effects still leads to a second run.
:::

| Store                        | Use for                                                                            |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `d1EventStore(db, options?)` | Cloudflare D1 (production on Workers)                                              |
| `memoryEventStore()`         | Dev, tests, single-process Node                                                    |
| Your own                     | Durable Objects, DynamoDB, Postgres, Redis… implement the methods above atomically |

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

`d1EventStore` starts an event with one upsert statement, which SQLite runs
atomically: it inserts a lease row (`<id>:processing`), or takes over one that
has expired, and leaves a live lease or a processed event untouched. Create its table once, for example in a D1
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

Each processed event leaves two rows: its record and its expired lease. Expired
rows are replaced when the same event id arrives again but are never deleted. To keep the table small, prune it on a schedule (a Cron
Trigger, for example) with
`DELETE FROM stripe_events WHERE expires_at <= unixepoch()`.

### Custom store examples

`StripeEventStore` is deliberately minimal — two async methods — so any storage
with an atomic conditional write works. Add the three lease methods to recover
events after a crash or an outage.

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

`stripeWebhook` also stores that client in `c.var.stripe`, so handlers that call
the Stripe API (such as `billing.handlers`) work without the middleware. They
need a real API key: a placeholder is enough only for verification.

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
