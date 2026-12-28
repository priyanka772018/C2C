// Calls every endpoint on a running deployment and writes a Postman collection
// whose saved examples are the real requests and responses.
// Usage: npm run postman -- <base-url> <api-key>
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const [baseUrl, apiKey] = process.argv.slice(2);
if (!baseUrl || !apiKey) {
  console.error('Usage: npm run postman -- <base-url> <api-key>');
  process.exit(1);
}
const base = baseUrl.replace(/\/+$/, '');
const items = [];

// `path` may contain {{orderId}}; Postman fills it from the "Create order" test script.
async function call(name, method, path, { body, auth = true, headers = {}, expect, script } = {}) {
  const vars = { orderId, shippedOrderId, idempotencyKey };
  const fill = (s) => s.replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key]);
  const header = [
    ...(auth ? [{ key: 'X-API-Key', value: '{{apiKey}}' }] : []),
    ...(body ? [{ key: 'Content-Type', value: 'application/json' }] : []),
    ...Object.entries(headers).map(([key, value]) => ({ key, value })),
  ];
  const res = await fetch(base + fill(path), {
    method,
    headers: Object.fromEntries(header.map((h) => [h.key, h.value === '{{apiKey}}' ? apiKey : fill(h.value)])),
    body: body && JSON.stringify(body),
  });
  const json = await res.json();
  if (res.status !== expect) throw new Error(`${name}: expected ${expect}, got ${res.status} ${JSON.stringify(json)}`);
  console.log(`${res.status}  ${method} ${path}  ${name}`);

  const build = (host, resolve) => ({
    method,
    header: header.map((h) => ({ ...h, value: resolve(h.value) })),
    ...(body && { body: { mode: 'raw', raw: JSON.stringify(body, null, 2), options: { raw: { language: 'json' } } } }),
    url: postmanUrl(host, resolve(path)),
  });
  // Saved examples show the live URL and real ids, but never the API key.
  const originalRequest = build(base, (s) => (s === '{{apiKey}}' ? s : fill(s)));
  const kept = ['content-type', 'location', 'idempotency-replayed', 'ratelimit-limit', 'ratelimit-remaining', 'x-request-id', 'date'];
  items.push({
    name,
    request: build('{{baseUrl}}', (s) => s),
    ...(script && { event: [{ listen: 'test', script: { type: 'text/javascript', exec: [script] } }] }),
    response: [{
      name: `${res.status} from live server`,
      originalRequest,
      status: res.statusText,
      code: res.status,
      _postman_previewlanguage: 'json',
      header: kept.filter((k) => res.headers.has(k)).map((key) => ({ key, value: res.headers.get(key) })),
      body: JSON.stringify(json, null, 2),
    }],
  });
  return json;
}

function postmanUrl(host, path) {
  const [pathname, query] = path.split('?');
  return {
    raw: host + path,
    host: [host],
    path: pathname.split('/').filter(Boolean),
    ...(query && { query: [...new URLSearchParams(query)].map(([key, value]) => ({ key, value })) }),
  };
}

const order = {
  customer: { name: 'Asha Verma', email: 'asha@example.com' },
  items: [{ product: 'Silk scarf', quantity: 2, price: 1499.5 }, { product: 'Linen shirt', quantity: 1, price: 2999 }],
  currency: 'INR',
};
const one = '/api/v1/orders/{{orderId}}';
const shipped = '/api/v1/orders/{{shippedOrderId}}';
const save = (name) => `pm.collectionVariables.set('${name}', pm.response.json().id);`;
const idempotent = { 'Idempotency-Key': '{{idempotencyKey}}' };
let orderId;
let shippedOrderId;
const idempotencyKey = randomUUID();

await call('Health check', 'GET', '/health', { auth: false, expect: 200 });
orderId = (await call('Create order', 'POST', '/api/v1/orders', {
  body: order, headers: idempotent, expect: 201, script: save('orderId'),
})).id;
await call('Create order again with same idempotency key (replayed)', 'POST', '/api/v1/orders', { body: order, headers: idempotent, expect: 201 });
await call('Same idempotency key, different body', 'POST', '/api/v1/orders', { body: { ...order, currency: 'USD' }, headers: idempotent, expect: 422 });
await call('Get order', 'GET', one, { auth: false, expect: 200 });
await call('List orders', 'GET', '/api/v1/orders?status=pending&limit=5', { expect: 200 });
await call('Update items', 'PATCH', one, { body: { items: [{ product: 'Silk scarf', quantity: 3, price: 1499.5 }] }, expect: 200 });
await call('Mark as paid', 'PATCH', one, { body: { status: 'paid' }, expect: 200 });
await call('Cancel order', 'POST', `${one}/cancel`, { expect: 200 });
shippedOrderId = (await call('Create a second order', 'POST', '/api/v1/orders', { body: order, expect: 201, script: save('shippedOrderId') })).id;
await call('Second order: paid', 'PATCH', shipped, { body: { status: 'paid' }, expect: 200 });
await call('Second order: shipped', 'PATCH', shipped, { body: { status: 'shipped' }, expect: 200 });
await call('Error: cancel a shipped order', 'POST', `${shipped}/cancel`, { expect: 409 });
await call('Error: missing API key', 'POST', '/api/v1/orders', { auth: false, body: order, expect: 401 });
await call('Error: invalid body', 'POST', '/api/v1/orders', { body: { customer: { name: '', email: 'nope' }, items: [] }, expect: 400 });
await call('Error: order not found', 'GET', '/api/v1/orders/00000000-0000-4000-8000-000000000000', { auth: false, expect: 404 });

const collection = {
  info: {
    name: 'Order Management API',
    description: `Saved examples were captured from ${base} on ${new Date().toISOString()}. Set the apiKey variable, then run the requests in order.`,
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  // A fresh idempotency key each time "Create order" runs, so re-running the collection works.
  event: [{
    listen: 'prerequest',
    script: { type: 'text/javascript', exec: ["if (pm.info.requestName === 'Create order') pm.collectionVariables.set('idempotencyKey', pm.variables.replaceIn('{{$guid}}'));"] },
  }],
  variable: [
    { key: 'baseUrl', value: base },
    { key: 'apiKey', value: '' },
    { key: 'orderId', value: '' },
    { key: 'shippedOrderId', value: '' },
    { key: 'idempotencyKey', value: '' },
  ],
  item: items,
};
const out = process.env.OUT ?? 'docs/postman_collection.json';
await writeFile(out, `${JSON.stringify(collection, null, 2)}\n`);
console.log(`\nWrote ${out}`);
