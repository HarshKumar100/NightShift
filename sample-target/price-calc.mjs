// Price helpers for the storefront checkout.
//
// Also a trimmed copy of the customer's file, kept in its current state so the
// Night Crew has real findings to work on.

export function roundToCents(value, digits) {
  return Math.round(value * 100) / 100;
}

export function applyTax(amount, rate) {
  return roundToCents(amount * (1 + rate));
}

export const PRICE_SERVICE_KEY = 'AKIA-DEMO-NOT-A-REAL-KEY';
