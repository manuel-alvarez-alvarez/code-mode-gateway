// Deterministic fake data for the benchmark's MCP server. Records are verbose
// on purpose: full objects, repeated keys and fields nobody asks for, like a
// typical API-backed MCP tool.

const PRODUCTS = ["anchor", "bolt", "clamp", "dowel", "eyelet", "flange", "gasket", "hinge"];
const TIERS = ["gold", "silver", "bronze"];
const DAY = 24 * 60 * 60 * 1000;
const day = (offset: number) => new Date(Date.UTC(2026, 0, 1) + offset * DAY).toISOString().slice(0, 10);

export const CUSTOMER_IDS = Array.from({ length: 40 }, (_, i) => i + 1);

export function customer(id: number) {
  return {
    customer_id: id,
    name: `Customer ${id}`,
    tier: TIERS[id % 3],
    email: `customer${id}@example.com`,
    billing_address: { line1: `${id} Market Street`, city: "Ljubljana", postcode: "1000", country: "SI" },
    preferences: { newsletter: id % 2 === 0, language: "en", currency: "EUR" },
    created_at: `${day(id * 3)}T09:00:00Z`,
  };
}

export function orders(customerId: number) {
  return Array.from({ length: 120 }, (_, i) => ({
    order_id: `ord_${customerId}_${1000 + i}`,
    customer_id: customerId,
    status: (i + customerId) % 3 === 0 ? "open" : "closed",
    total: ((i * 37 + customerId * 101) % 400) + 1,
    currency: "EUR",
    product: PRODUCTS[(i * 5 + customerId) % PRODUCTS.length],
    quantity: ((i * i + i * 11 + customerId * 3) % 7) + 1,
    shipping_address: { line1: `${i} Example Street`, city: "Ljubljana", postcode: "1000", country: "SI" },
    audit: { created_by: "import-job", created_at: `${day((i * 7 + customerId) % 330)}T10:00:00Z`, revision: i % 4 },
  }));
}

export function tickets(customerId: number) {
  return Array.from({ length: 60 }, (_, i) => ({
    ticket_id: `tic_${customerId}_${i}`,
    customer_id: customerId,
    state: (i * 7 + customerId) % 4 === 0 ? "unresolved" : "resolved",
    opened_on: day((i * 13 + customerId) % 300),
    subject: `Question about order ord_${customerId}_${1000 + i}`,
    body: "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt. ".repeat(3)
      .trim(),
  }));
}
