import type {
  BillingCustomerRow,
  BillingStore,
  BillingSubscriptionRow,
  UpsertSubscriptionOptions,
} from '../types'

/**
 * In-memory BillingStore — development, tests, single-isolate workloads.
 * Semantically the atomic store (check and write in one step) with no
 * cross-isolate durability.
 */
export const memoryBillingStore = (): BillingStore => {
  const customers = new Map<string, BillingCustomerRow>()
  const subscriptions = new Map<string, BillingSubscriptionRow>()
  const customerByStripeId = new Map<string, string>() // stripeCustomerId -> userId

  return {
    upsertCustomer: async (row) => {
      const ownerId = customerByStripeId.get(row.stripeCustomerId)
      const owned = ownerId === undefined ? undefined : customers.get(ownerId)
      if (owned) {
        customers.set(owned.userId, { ...owned, raw: row.raw, updatedAt: row.updatedAt })
        return
      }
      const displaced = customers.get(row.userId)
      if (displaced) customerByStripeId.delete(displaced.stripeCustomerId)
      customers.set(row.userId, row)
      customerByStripeId.set(row.stripeCustomerId, row.userId)
    },
    upsertSubscription: async (row, options?: UpsertSubscriptionOptions) => {
      const existing = subscriptions.get(row.id)
      if (options?.ifRevision !== undefined) {
        if ((existing?.revision ?? null) !== options.ifRevision) return 'conflict'
      } else if (existing) {
        if (row.lastEventCreated < existing.lastEventCreated) return 'stale'
        if (row.lastEventCreated === existing.lastEventCreated) return 'tie'
      }
      subscriptions.set(row.id, {
        ...row,
        createdAt: existing?.createdAt ?? row.createdAt,
        lastEventCreated: Math.max(existing?.lastEventCreated ?? 0, row.lastEventCreated),
        revision: (existing?.revision ?? 0) + 1,
      })
      return 'written'
    },
    getSubscription: async (id) => subscriptions.get(id) ?? null,
    getSubscriptionsByUserId: async (userId) =>
      [...subscriptions.values()].filter((s) => s.userId === userId),
    getCustomerByUserId: async (userId) => customers.get(userId) ?? null,
    getCustomerByStripeId: async (stripeCustomerId) => {
      const userId = customerByStripeId.get(stripeCustomerId)
      return userId ? (customers.get(userId) ?? null) : null
    },
    relinkCustomer: async (stripeCustomerId, userId) => {
      const prevUserId = customerByStripeId.get(stripeCustomerId)
      if (prevUserId === undefined) return
      // Displace a row the target userId already owns (1:1 user↔customer)
      // and drop its reverse index — otherwise customerByStripeId for the
      // displaced customer would keep resolving to this user.
      const displaced = customers.get(userId)
      if (displaced && displaced.stripeCustomerId !== stripeCustomerId) {
        customerByStripeId.delete(displaced.stripeCustomerId)
      }
      const customer = customers.get(prevUserId)
      customers.delete(prevUserId)
      if (customer) customers.set(userId, { ...customer, userId })
      customerByStripeId.set(stripeCustomerId, userId)
      for (const [id, sub] of subscriptions) {
        if (sub.stripeCustomerId === stripeCustomerId && sub.userId !== userId) {
          subscriptions.set(id, { ...sub, userId, revision: (sub.revision ?? 0) + 1 })
        }
      }
    },
  }
}
