const before = {
  requestId: 'price_8f42a',
  currency: 'USD',
  data: {
    pricing: {
      subtotal: 120,
      discount: 10,
      total: 110,
      legacyRate: 0.15,
    },
    plan: { id: 'pro_monthly', name: 'Pro', seats: 5 },
    region: 'US',
  },
  status: 'quoted',
}

const after = {
  ...before,
  data: {
    ...before.data,
    pricing: {
      subtotal: 145,
      discount: 10,
      total: 135,
      billingCycle: 'monthly',
      taxIncluded: false,
    },
    plan: { ...before.data.plan, seats: 6 },
  },
}

export const sample = {
  before: JSON.stringify(before, null, 2),
  after: JSON.stringify(after, null, 2),
}
