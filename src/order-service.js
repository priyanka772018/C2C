import { createHash, randomUUID } from 'node:crypto';
import { AppError, notFound } from './errors.js';
import { assertEditable, assertTransition, fromMinor, orderTotalMinor, toMinor } from './order-rules.js';

const IDEMPOTENCY_TTL = '24 hours';

export function createOrderService(db) {
  return {
    /** Returns { order, replayed }. `replayed` is true when an idempotency key matched. */
    create(input, { clientId, idempotencyKey }) {
      return db.transaction(async (tx) => {
        if (idempotencyKey) {
          const previous = await claimIdempotencyKey(tx, clientId, idempotencyKey, hash(input));
          if (previous) return { order: previous, replayed: true };
        }

        const id = randomUUID();
        await tx.query(
          'INSERT INTO orders (id, customer_name, customer_email, currency) VALUES ($1, $2, $3, $4)',
          [id, input.customer.name, input.customer.email, input.currency],
        );
        await insertItems(tx, id, input.items);
        const order = await findOrder(tx, id);

        if (idempotencyKey) {
          await tx.query('UPDATE idempotency_keys SET response = $3 WHERE client_id = $1 AND key = $2', [
            clientId, idempotencyKey, JSON.stringify(order),
          ]);
        }
        return { order, replayed: false };
      });
    },

    async get(id) {
      const order = await findOrder(db, id);
      if (!order) throw notFound(id);
      return order;
    },

    async list({ status, limit, offset }) {
      const { rows } = await db.query(
        `SELECT * FROM orders WHERE $1::text IS NULL OR status = $1
         ORDER BY created_at DESC, id LIMIT $2 OFFSET $3`,
        [status ?? null, limit + 1, offset], // one extra row tells us if there is a next page
      );
      const page = rows.slice(0, limit);
      return { data: await attachItems(db, page), pagination: { limit, offset, hasMore: rows.length > limit } };
    },

    update(id, changes) {
      return db.transaction(async (tx) => {
        const status = await lockOrder(tx, id);
        if (changes.customer || changes.items) assertEditable(status);
        if (changes.status) assertTransition(status, changes.status);

        await tx.query(
          `UPDATE orders SET customer_name = COALESCE($2, customer_name),
                             customer_email = COALESCE($3, customer_email),
                             status = COALESCE($4, status),
                             updated_at = now()
           WHERE id = $1`,
          [id, changes.customer?.name ?? null, changes.customer?.email ?? null, changes.status ?? null],
        );
        if (changes.items) {
          await tx.query('DELETE FROM order_items WHERE order_id = $1', [id]);
          await insertItems(tx, id, changes.items);
        }
        return findOrder(tx, id);
      });
    },

    /** Cancelling an already cancelled order is a no-op, so clients can retry safely. */
    cancel(id) {
      return db.transaction(async (tx) => {
        const status = await lockOrder(tx, id);
        if (status !== 'cancelled') {
          assertTransition(status, 'cancelled');
          await tx.query(
            "UPDATE orders SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = $1",
            [id],
          );
        }
        return findOrder(tx, id);
      });
    },
  };
}

/**
 * Reserves the key inside the same transaction that creates the order.
 * If a concurrent request holds the key, the INSERT waits for it to finish:
 *  - it committed   -> we insert nothing and replay its stored response
 *  - it rolled back -> our INSERT succeeds and we create the order
 */
async function claimIdempotencyKey(tx, clientId, key, requestHash) {
  await tx.query(
    `DELETE FROM idempotency_keys WHERE client_id = $1 AND key = $2 AND created_at < now() - interval '${IDEMPOTENCY_TTL}'`,
    [clientId, key],
  );
  const inserted = await tx.query(
    `INSERT INTO idempotency_keys (client_id, key, request_hash) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING RETURNING key`,
    [clientId, key, requestHash],
  );
  if (inserted.rows.length > 0) return null;

  const { rows } = await tx.query(
    'SELECT request_hash, response FROM idempotency_keys WHERE client_id = $1 AND key = $2',
    [clientId, key],
  );
  if (rows[0].request_hash !== requestHash) {
    throw new AppError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request body');
  }
  return rows[0].response;
}

// Input has been through validation, which rebuilds objects in schema order,
// so JSON.stringify gives the same string whatever key order the client sent.
const hash = (input) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

/** Row lock: concurrent updates/cancels of one order run one after the other. */
async function lockOrder(tx, id) {
  const { rows } = await tx.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [id]);
  if (rows.length === 0) throw notFound(id);
  return rows[0].status;
}

async function insertItems(tx, orderId, items) {
  await tx.query(
    `INSERT INTO order_items (order_id, line_no, product, quantity, unit_price_minor)
     SELECT $1, line_no, product, quantity, price
     FROM unnest($2::text[], $3::int[], $4::bigint[]) WITH ORDINALITY AS t (product, quantity, price, line_no)`,
    [orderId, items.map((i) => i.product), items.map((i) => i.quantity), items.map((i) => toMinor(i.price))],
  );
}

async function findOrder(q, id) {
  const { rows } = await q.query('SELECT * FROM orders WHERE id = $1', [id]);
  return rows.length ? (await attachItems(q, rows))[0] : null;
}

async function attachItems(q, orders) {
  if (orders.length === 0) return [];
  const { rows } = await q.query(
    'SELECT * FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, line_no',
    [orders.map((o) => o.id)],
  );
  const byOrder = Map.groupBy(rows, (row) => row.order_id);
  return orders.map((order) => toOrder(order, byOrder.get(order.id) ?? []));
}

function toOrder(row, itemRows) {
  // The pg driver returns bigint as a string; validated limits keep it well inside safe integer range.
  const items = itemRows.map((i) => ({
    product: i.product, quantity: i.quantity, unitPriceMinor: Number(i.unit_price_minor),
  }));
  return {
    id: row.id,
    status: row.status,
    customer: { name: row.customer_name, email: row.customer_email },
    items: items.map((i) => ({ product: i.product, quantity: i.quantity, price: fromMinor(i.unitPriceMinor) })),
    currency: row.currency,
    total: fromMinor(orderTotalMinor(items)),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    cancelledAt: row.cancelled_at?.toISOString() ?? null,
  };
}
