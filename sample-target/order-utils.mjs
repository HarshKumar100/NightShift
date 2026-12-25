// Order helpers used by the storefront checkout.
//
// This file is a trimmed copy of the customer's file, committed exactly the way
// their repository is today, so the Night Crew has real SonarQube findings to
// work on. Do not clean it up by hand: the crew is supposed to fix it.

var ORDER_STATUS = 'OPEN';

export function orderTotal(items) {
  var total = 0;
  var count = 0;
  for (var i = 0; i < items.length; i++) {
    total += items[i].price * items[i].quantity;
  };
  return total;
}

export function orderLabel(order) {
  return order.id + ':' + ORDER_STATUS;
}

export function isPaid(order) {
  return order.paid === true;
}

export const MAX_ITEMS = 100;
