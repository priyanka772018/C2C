import { conflict } from './errors.js';

/** Pure business rules: no HTTP and no database, so they are easy to unit test. */

const TRANSITIONS = {
  pending: ['paid', 'cancelled'],
  paid: ['shipped', 'cancelled'],
  shipped: [],
  cancelled: [],
};

export function assertTransition(from, to) {
  if (!TRANSITIONS[from].includes(to)) {
    throw conflict('invalid_status_transition', `Cannot change an order from '${from}' to '${to}'`);
  }
}

export function assertEditable(status) {
  if (status !== 'pending') {
    throw conflict('order_not_editable', `Customer and items can only be changed while an order is pending (it is '${status}')`);
  }
}

// 19.99 * 100 is 1998.9999999999998 in floating point, so rounding is required.
export const toMinor = (price) => Math.round(price * 100);
export const fromMinor = (minor) => minor / 100;

export const orderTotalMinor = (items) =>
  items.reduce((sum, item) => sum + item.quantity * item.unitPriceMinor, 0);
