---

title: Billing
description: Local subscription mirror, webhook sync, and plan-gating middleware — a Cashier-style billing layer for Hono.
---

`hono-stripe/billing` maintains a local mirror of Stripe customer/subscription
state, kept current by webhook handlers, so entitlement checks and plan gates
hit your own database instead of the Stripe API.

```ts
import { stripeBilling, sqlBillingStore } from 'hono-stripe/billing'
import { d1EventStore, stripeWebhook, mergeWebhookHandlers } from 'hono-stripe/webhook'
```

## How it works

Every `checkout.session.completed` / `customer.subscription.*` webhook event
re-fetches the subscription from the Stripe API and writes it through an
**atomic timestamp guard** in the store — an older or duplicate delivery can
never regress the mirror. When two events share the same second, the
subscription is fetched again and written only if the row has not changed in
the meantime. This ordering protocol was model-checked (Quint/Alloy, `spec/`) and is the only variant
proven to converge under duplicate, out-of-order, and concurrent deliveries.

The store interface is `BillingStore`. Two adapters ship:

| Adapter                                 | Use for                                              |
| --------------------------------------- | ---------------------------------------------------- |
| `sqlBillingStore(execute, { dialect })` | Production — atomic guard via SQL (`sqlite` or `pg`) |
| `memoryBillingStore()`                  | Dev and tests                                        |

**Cloudflare Workers KV cannot be a correctness-complete mirror** — it has
no atomic check-and-write and read-after-write is eventually consistent
(~60s). If you must read billing data from KV, treat `sqlBillingStore` as the
source of truth and project a denormalized view, repaired by
`syncFromStripe()`.

## Setup

### 1. Create the tables

Apply the shipped DDL with your own migration tool. `d1EventStore` in step 4
also needs its `stripe_events` table — create it with the DDL in the
[webhooks guide](/guides/webhooks/) before you enable the webhook.

```ts
import { BILLING_SCHEMA_SQLITE, BILLING_SCHEMA_PG } from 'hono-stripe/billing/schema'
```

### 2. Configure the factory

```ts
const billing = stripeBilling({
  // Any driver — wrap it in the 5-line executor interface:
  store: (c) =>
    sqlBillingStore((sql, params = []) =>
      c.env.DB.prepare(sql)
        .bind(...params)
        .all()
        .then((r) => r.results),
    ),
  plans: { pro: 'price_pro_monthly', team: ['price_team_m', 'price_team_y'] },
  user: (c) => c.get('authUser').id, // your auth — package is auth-agnostic
})
```

### 3. Link users in checkout

```ts
await stripe.checkout.sessions.create({
  mode: 'subscription',
  line_items: [{ price: 'price_pro_monthly', quantity: 1 }],
  success_url: '...',
  ...billing.checkoutParams(userId, {
    metadata: { orderId: 'o_123' }, // merged into session metadata
    subscriptionMetadata: { tier: 'gold' }, // merged into subscription metadata
  }),
})
```

`checkoutParams` populates every linkable field so the webhook can resolve
the application user without an API round-trip. Pass your own metadata via
the second argument — the linkage key always wins, so it can't be dropped
by accident.

### 4. Wire the webhook

```ts
app.post(
  '/webhook',
  stripeWebhook({
    dedupe: (c) => d1EventStore(c.env.DB),
    on: mergeWebhookHandlers(billing.handlers, {
      'checkout.session.completed': async (event) => {
        await provisionAccount(event.data.object)
      },
    }),
  }),
)
```

`mergeWebhookHandlers` sequences handlers registered for the same event
type — `billing.handlers` runs first, your handler second. (Returning a
`Response` from your handler replaces the default reply.)

## Entitlement

```ts
import type { BillingEnv } from 'hono-stripe/billing'

const app = new Hono<{ Bindings: Bindings } & StripeEnv & BillingEnv>()

app.use('/pro/*', billing.middleware())
app.get('/pro/data', billing.requirePlan(['pro', 'team']), (c) => {
  const { subscription, currentPeriodEnd } = c.var.billing // typed BillingState
  return c.json({ status: subscription?.status, currentPeriodEnd })
})
```

- `billing.getState(c)` — `{ entitled, plan, entitledPlans, status,
  subscription, … }`
- `billing.requirePlan('pro' | ['pro', 'team'], opts)` — `403 { error:
  'plan_required' }` by default; `opts.onDenied`, `opts.redirect`, and
  `opts.allowedStatuses` (e.g. include `past_due` during a grace period)
  customize it.
- `billing.getSubscriptions(c)` — all mirror rows for the user.

Gating uses `entitledPlans` — the plan matched by **every** entitled
subscription (`status ∈ allowedStatuses`), not just the deterministic
"best" pick. A user paying for `pro` on an older subscription while a
newer `basic` subscription wins the pick still passes
`requirePlan('pro')`. `plan` / `subscription` / `status` describe the best
pick for display; deterministic pick order: status rank → newest
`lastEventCreated` → id.

`requirePlan` reuses the state `billing.middleware()` already populated on
`c.var.billing` — the common pairing above costs one store read per
request. (A `requirePlan` with custom `allowedStatuses` recomputes, since
`entitledPlans` depends on the status set.)

When the `user` resolver returns `null`/`undefined` — or throws because an
upstream auth middleware isn't mounted — entitlement APIs respond `401`
(fail-closed, with a `warn`), not `500`.

## userId resolution order

At checkout:

1. `checkout.session.completed`'s `client_reference_id`
2. Checkout Session metadata
3. Subscription metadata (`subscription.metadata.user_id` — or your
   `userIdKey`)
4. Existing `stripe_customers` row, then customer metadata

The result is stored in `stripe_customers`, and that link then decides the
owner of every subscription of the customer. Metadata on the subscription is
only used while the customer has no link.

A paid subscription with no resolvable user is **not written** — it is
reported via `warn` so you can reconcile, instead of silently producing an
orphan row.

## Idempotency

Dedupe means "an event won't re-enter the map **after** a successful
handler" — not exactly-once. Handlers that throw are retried by Stripe, so
user-side effects must be idempotent (the billing mirror itself is
idempotent by the timestamp guard).

## Reconciliation

`billing.syncFromStripe(c)` re-reads the user's subscriptions from the API
and rewrites the mirror, including rows that already exist — use it to repair
drift.

It finds the Stripe customer through the user's `stripe_customers` row or
their mirrored subscriptions. With neither, it returns `{ synced: 0 }` without
calling Stripe. To backfill customers that existed before you added the
webhook, link them first:

```ts
const now = Math.floor(Date.now() / 1000)
await store.upsertCustomer({
  userId,
  stripeCustomerId: 'cus_...', // from your own records
  raw: null,
  createdAt: now,
  updatedAt: now,
})
await billing.syncFromStripe(c, { userId })
```
