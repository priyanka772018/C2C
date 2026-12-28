import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createDb } from '../src/db.js';

// Uses the embedded database unless TEST_DATABASE_URL is set (CI uses a real server).
// Tables are truncated between tests: never point it at a database you care about.
const KEY = 'test-key';
const OTHER_KEY = 'other-key';
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

let db;
let app;
const makeApp = (rateLimit = { capacity: 10_000, refillPerMinute: 10_000 }, database = db) =>
  createApp({ db: database, config: { apiKeys: [KEY, OTHER_KEY], trustProxy: 0, rateLimit }, log: () => {} });

before(async () => {
  db = await createDb(process.env.TEST_DATABASE_URL);
  app = makeApp();
});
beforeEach(() => db.query('TRUNCATE orders, order_items, idempotency_keys'));
after(() => db.close());

const validOrder = () => ({
  customer: { name: 'Asha Verma', email: 'asha@example.com' },
  items: [
    { product: 'Silk scarf', quantity: 2, price: 1499.5 },
    { product: 'Linen shirt', quantity: 1, price: 19.99 },
  ],
});
const post = (body, headers = {}) => request(app).post('/api/v1/orders').set('X-API-Key', KEY).set(headers).send(body);
const patch = (id, body) => request(app).patch(`/api/v1/orders/${id}`).set('X-API-Key', KEY).send(body);
const cancel = (id) => request(app).post(`/api/v1/orders/${id}/cancel`).set('X-API-Key', KEY);
const read = (id) => request(app).get(`/api/v1/orders/${id}`);
const createOrder = async () => (await post(validOrder()).expect(201)).body;
const countOrders = async () => Number((await db.query('SELECT count(*) AS n FROM orders')).rows[0].n);

describe('create and read', () => {
  it('creates a pending order and reads it back', async () => {
    const created = await post(validOrder()).expect(201);
    assert.equal(created.body.status, 'pending');
    assert.equal(created.body.currency, 'INR');
    assert.equal(created.body.total, 3018.99);
    assert.deepEqual(created.body.items, validOrder().items);
    assert.ok(Date.parse(created.body.createdAt));
    const fetched = await request(app).get(created.headers.location).expect(200);
    assert.deepEqual(fetched.body, created.body);
  });

  it('returns 404 for an unknown order and 400 for a malformed id', async () => {
    assert.equal((await read(UNKNOWN_ID).expect(404)).body.error.code, 'order_not_found');
    assert.equal((await read('123').expect(400)).body.error.code, 'validation_error');
  });

  it('lists orders newest first with filter and pagination', async () => {
    const first = await createOrder();
    const second = await createOrder();
    await patch(first.id, { status: 'paid' }).expect(200);
    const list = (qs) => request(app).get(`/api/v1/orders${qs}`).set('X-API-Key', KEY).expect(200);

    const page = (await list('?limit=1')).body;
    assert.deepEqual(page.data.map((o) => o.id), [second.id]);
    assert.equal(page.data[0].items.length, 2);
    assert.equal(page.pagination.hasMore, true);
    const paid = (await list('?status=paid')).body;
    assert.deepEqual(paid.data.map((o) => o.id), [first.id]);
    assert.equal(paid.pagination.hasMore, false);
  });
});

describe('validation', () => {
  const cases = {
    'missing customer': [(o) => delete o.customer, 'customer'],
    'bad email': [(o) => (o.customer.email = 'nope'), 'customer.email'],
    'no items': [(o) => (o.items = []), 'items'],
    'zero quantity': [(o) => (o.items[0].quantity = 0), 'items.0.quantity'],
    'fractional quantity': [(o) => (o.items[0].quantity = 1.5), 'items.0.quantity'],
    'negative price': [(o) => (o.items[0].price = -1), 'items.0.price'],
    'sub-paisa price': [(o) => (o.items[0].price = 1.999), 'items.0.price'],
    'price as string': [(o) => (o.items[0].price = '10'), 'items.0.price'],
    'client-supplied status': [(o) => (o.status = 'paid'), 'body'],
  };
  for (const [name, [breakIt, field]] of Object.entries(cases)) {
    it(`rejects ${name}`, async () => {
      const body = validOrder();
      breakIt(body);
      const res = await post(body).expect(400);
      assert.equal(res.body.error.code, 'validation_error');
      assert.equal(res.body.error.details[0].field, field);
      assert.equal(await countOrders(), 0);
    });
  }

  it('returns clean errors for malformed JSON, a missing body and unknown routes', async () => {
    const bad = await request(app).post('/api/v1/orders').set('X-API-Key', KEY).type('json').send('{oops').expect(400);
    assert.equal(bad.body.error.code, 'invalid_json');
    await request(app).post('/api/v1/orders').set('X-API-Key', KEY).expect(400);
    assert.equal((await request(app).get('/nope').expect(404)).body.error.code, 'route_not_found');
  });

  it('hides internal details when the database fails', async () => {
    const brokenDb = { query: async () => { throw new Error('secret connection string'); } };
    const res = await request(makeApp(undefined, brokenDb)).get(`/api/v1/orders/${UNKNOWN_ID}`).expect(500);
    assert.equal(res.body.error.code, 'internal_error');
    assert.doesNotMatch(res.text, /secret/);
  });
});

describe('authentication', () => {
  it('rejects writes and listing without a valid key, and changes nothing', async () => {
    const order = await createOrder();
    for (const key of ['', 'wrong-key']) {
      await request(app).post('/api/v1/orders').set('X-API-Key', key).send(validOrder()).expect(401);
      await request(app).patch(`/api/v1/orders/${order.id}`).set('X-API-Key', key).send({ status: 'paid' }).expect(401);
      await request(app).post(`/api/v1/orders/${order.id}/cancel`).set('X-API-Key', key).expect(401);
      await request(app).get('/api/v1/orders').set('X-API-Key', key).expect(401);
    }
    assert.deepEqual((await read(order.id)).body, order);
    assert.equal(await countOrders(), 1);
  });
});

describe('update', () => {
  it('replaces items and customer while pending', async () => {
    const order = await createOrder();
    const res = await patch(order.id, {
      customer: { name: 'Ravi', email: 'RAVI@example.com' },
      items: [{ product: 'Belt', quantity: 3, price: 0.1 }],
    }).expect(200);
    assert.equal(res.body.customer.email, 'ravi@example.com');
    assert.equal(res.body.items.length, 1);
    assert.equal(res.body.total, 0.3);
    assert.equal(res.body.createdAt, order.createdAt);
    assert.ok(res.body.updatedAt >= order.updatedAt);
  });

  it('moves pending -> paid -> shipped and rejects skipping a step', async () => {
    const { id } = await createOrder();
    await patch(id, { status: 'shipped' }).expect(409);
    await patch(id, { status: 'paid' }).expect(200);
    assert.equal((await patch(id, { status: 'shipped' }).expect(200)).body.status, 'shipped');
  });

  it('rejects editing items once paid', async () => {
    const order = await createOrder();
    await patch(order.id, { status: 'paid' }).expect(200);
    const res = await patch(order.id, { items: [{ product: 'Belt', quantity: 1, price: 1 }] }).expect(409);
    assert.equal(res.body.error.code, 'order_not_editable');
    assert.deepEqual((await read(order.id)).body.items, order.items);
  });

  it('rejects an empty update, status=cancelled and unknown orders', async () => {
    const { id } = await createOrder();
    await patch(id, {}).expect(400);
    assert.match((await patch(id, { status: 'cancelled' }).expect(400)).body.error.details[0].message, /cancel/);
    await patch(UNKNOWN_ID, { status: 'paid' }).expect(404);
  });
});

describe('cancel', () => {
  it('cancels pending and paid orders, and repeating it changes nothing', async () => {
    const pending = await createOrder();
    const first = await cancel(pending.id).expect(200);
    assert.equal(first.body.status, 'cancelled');
    assert.ok(first.body.cancelledAt);
    assert.deepEqual((await cancel(pending.id).expect(200)).body, first.body);

    const paid = await createOrder();
    await patch(paid.id, { status: 'paid' }).expect(200);
    await cancel(paid.id).expect(200);
  });

  it('rejects cancelling a shipped or unknown order', async () => {
    const { id } = await createOrder();
    await patch(id, { status: 'paid' }).expect(200);
    await patch(id, { status: 'shipped' }).expect(200);
    await cancel(id).expect(409);
    await cancel(UNKNOWN_ID).expect(404);
  });

  it('lets exactly one of a concurrent ship and cancel win', async () => {
    const { id } = await createOrder();
    await patch(id, { status: 'paid' }).expect(200);
    const results = await Promise.all([patch(id, { status: 'shipped' }), cancel(id)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  });
});

describe('idempotency', () => {
  const withKey = { 'Idempotency-Key': 'checkout-42' };

  it('replays the original response for a repeated key', async () => {
    const first = await post(validOrder(), withKey).expect(201);
    const second = await post(validOrder(), withKey).expect(201);
    assert.deepEqual(second.body, first.body);
    assert.equal(first.headers['idempotency-replayed'], undefined);
    assert.equal(second.headers['idempotency-replayed'], 'true');
    assert.equal(await countOrders(), 1);
  });

  it('creates one order when identical requests arrive at the same time', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => post(validOrder(), withKey)));
    assert.deepEqual(new Set(results.map((r) => r.status)), new Set([201]));
    assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
    assert.equal(await countOrders(), 1);
  });

  it('rejects the same key with a different body', async () => {
    await post(validOrder(), withKey).expect(201);
    const changed = validOrder();
    changed.items[0].quantity = 5;
    assert.equal((await post(changed, withKey).expect(422)).body.error.code, 'idempotency_key_reused');
  });

  it('keeps keys separate per client and expires them after 24 hours', async () => {
    await post(validOrder(), withKey).expect(201);
    await post(validOrder(), { ...withKey, 'X-API-Key': OTHER_KEY }).expect(201);
    assert.equal(await countOrders(), 2);
    await db.query("UPDATE idempotency_keys SET created_at = now() - interval '25 hours'");
    await post(validOrder(), withKey).expect(201);
    assert.equal(await countOrders(), 3);
  });
});

describe('rate limiting', () => {
  it('returns 429 with Retry-After per client, and leaves reads alone', async () => {
    const limited = makeApp({ capacity: 2, refillPerMinute: 1 });
    const send = (key) => request(limited).post('/api/v1/orders').set('X-API-Key', key).send(validOrder());
    const { body } = await send(KEY).expect(201);
    await send(KEY).expect(201);
    const blocked = await send(KEY).expect(429);
    assert.equal(blocked.body.error.code, 'rate_limited');
    assert.ok(Number(blocked.headers['retry-after']) > 0);
    await send(OTHER_KEY).expect(201);
    await request(limited).get(`/api/v1/orders/${body.id}`).expect(200);
  });

  it('also limits requests with bad keys', async () => {
    const limited = makeApp({ capacity: 1, refillPerMinute: 1 });
    const guess = (key) => request(limited).post('/api/v1/orders').set('X-API-Key', key).send({});
    await guess('guess-1').expect(401);
    await guess('guess-2').expect(429);
  });
});
