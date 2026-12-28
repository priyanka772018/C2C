// Fires a burst of concurrent writes to show the rate limiter working.
// Usage: npm run loadtest -- <base-url> <api-key> [requests=60] [concurrency=10]
// Every request reuses one Idempotency-Key, so a run creates one order, not dozens.
import { randomUUID } from 'node:crypto';

const [baseUrl, apiKey, total = '60', concurrency = '10'] = process.argv.slice(2);
if (!baseUrl || !apiKey) {
  console.error('Usage: npm run loadtest -- <base-url> <api-key> [requests] [concurrency]');
  process.exit(1);
}

const base = baseUrl.replace(/\/+$/, '');
const idempotencyKey = `loadtest-${randomUUID()}`;
const body = JSON.stringify({
  customer: { name: 'Load Test', email: 'loadtest@example.com' },
  items: [{ product: 'Load test item', quantity: 1, price: 1 }],
});

await fetch(`${base}/health`); // wake a sleeping free-tier instance before timing anything

const results = [];
let next = 0;
const startedAt = performance.now();
async function worker() {
  while (next < Number(total)) {
    const n = ++next;
    const sentAt = performance.now();
    const res = await fetch(`${base}/api/v1/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'idempotency-key': idempotencyKey },
      body,
    });
    const text = await res.text();
    results.push({ status: res.status, ms: performance.now() - sentAt, retryAfter: res.headers.get('retry-after'), text });
    console.log(`#${String(n).padStart(3)}  ${res.status}  remaining=${res.headers.get('ratelimit-remaining') ?? '-'}  retry-after=${res.headers.get('retry-after') ?? '-'}`);
  }
}
await Promise.all(Array.from({ length: Number(concurrency) }, worker));
const seconds = (performance.now() - startedAt) / 1000;

const byStatus = Object.groupBy(results, (r) => r.status);
const times = results.map((r) => r.ms).sort((a, b) => a - b);
const pct = (p) => times[Math.min(times.length - 1, Math.floor(times.length * p))].toFixed(0);
console.log(`\nTarget       ${base}`);
console.log(`Date         ${new Date().toISOString()}`);
console.log(`Requests     ${results.length} in ${seconds.toFixed(1)}s, concurrency ${concurrency}`);
for (const [status, rows] of Object.entries(byStatus)) console.log(`HTTP ${status}     ${rows.length}`);
console.log(`Latency      p50 ${pct(0.5)}ms, p95 ${pct(0.95)}ms`);
if (byStatus[429]) console.log(`Sample 429   ${byStatus[429][0].text}`);
