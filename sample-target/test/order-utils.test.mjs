// The customer's own test suite for sample-target.
//
// The Night Crew runs this after every single fix and reverts the fix if it
// fails. Nothing in this folder is ever edited by the crew.

import test from 'node:test';
import assert from 'node:assert/strict';

import { orderTotal, orderLabel, isPaid, MAX_ITEMS } from '../order-utils.mjs';
import { roundToCents, applyTax } from '../price-calc.mjs';

test('orderTotal sums price times quantity', () => {
  assert.equal(
    orderTotal([
      { price: 2.5, quantity: 4 },
      { price: 1, quantity: 3 },
    ]),
    13,
  );
});

test('orderTotal of an empty order is zero', () => {
  assert.equal(orderTotal([]), 0);
});

test('orderLabel joins the order id with the current status', () => {
  assert.equal(orderLabel({ id: 'A-1' }), 'A-1:OPEN');
});

test('isPaid is true only for a paid order', () => {
  assert.equal(isPaid({ paid: true }), true);
  assert.equal(isPaid({ paid: false }), false);
  assert.equal(isPaid({}), false);
});

test('MAX_ITEMS caps a single order', () => {
  assert.equal(MAX_ITEMS, 100);
});

test('roundToCents rounds to the nearest cent', () => {
  assert.equal(roundToCents(1.2345, 2), 1.23);
  assert.equal(roundToCents(10, 2), 10);
});

test('applyTax applies the rate on top of the amount', () => {
  assert.equal(applyTax(100, 0.1), 110);
});
