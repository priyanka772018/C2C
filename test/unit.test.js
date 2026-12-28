import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { assertEditable, assertTransition, fromMinor, orderTotalMinor, toMinor } from '../src/order-rules.js';
import { TokenBucketLimiter } from '../src/rate-limit.js';

describe('order status rules', () => {
  const allowed = new Set(['pending>paid', 'pending>cancelled', 'paid>shipped', 'paid>cancelled']);
  const statuses = ['pending', 'paid', 'shipped', 'cancelled'];
  for (const from of statuses) {
    for (const to of statuses) {
      const ok = allowed.has(`${from}>${to}`);
      it(`${ok ? 'allows' : 'rejects'} ${from} -> ${to}`, () => {
        const attempt = () => assertTransition(from, to);
        if (ok) assert.doesNotThrow(attempt);
        else assert.throws(attempt, { status: 409, code: 'invalid_status_transition' });
      });
    }
  }

  it('only lets pending orders be edited', () => {
    assert.doesNotThrow(() => assertEditable('pending'));
    for (const s of ['paid', 'shipped', 'cancelled']) assert.throws(() => assertEditable(s), { code: 'order_not_editable' });
  });
});

describe('money', () => {
  it('totals prices without floating point drift', () => {
    assert.equal(toMinor(19.99), 1999);
    // 3 * 0.1 + 0.2 is 0.5000000000000001 with plain floats
    const items = [{ quantity: 3, unitPriceMinor: toMinor(0.1) }, { quantity: 1, unitPriceMinor: toMinor(0.2) }];
    assert.equal(fromMinor(orderTotalMinor(items)), 0.5);
  });
});

describe('TokenBucketLimiter', () => {
  const setup = () => {
    const clock = { ms: 0 };
    return { clock, limiter: new TokenBucketLimiter({ capacity: 2, refillPerMinute: 60, now: () => clock.ms }) };
  };

  it('allows a burst, then rejects with the time to wait', () => {
    const { limiter } = setup();
    assert.equal(limiter.take('a').allowed, true);
    assert.equal(limiter.take('a').allowed, true);
    assert.deepEqual(limiter.take('a'), { allowed: false, remaining: 0, retryAfterSeconds: 1 });
  });

  it('refills over time but never beyond capacity', () => {
    const { clock, limiter } = setup();
    limiter.take('a');
    limiter.take('a');
    clock.ms = 1000;
    assert.equal(limiter.take('a').allowed, true);
    assert.equal(limiter.take('a').allowed, false);
    clock.ms = 3_600_000;
    assert.equal(limiter.take('a').remaining, 1);
  });

  it('tracks clients separately and forgets idle ones', () => {
    const { clock, limiter } = setup();
    limiter.take('a');
    limiter.take('a');
    assert.equal(limiter.take('b').allowed, true);
    clock.ms = 2000;
    limiter.sweep();
    assert.equal(limiter.size, 0);
  });
});

describe('config', () => {
  it('refuses to start without API keys, or without a database in production', () => {
    assert.throws(() => loadConfig({}), /API_KEYS/);
    assert.throws(() => loadConfig({ API_KEYS: 'k', NODE_ENV: 'production' }), /DATABASE_URL/);
    assert.throws(() => loadConfig({ API_KEYS: 'k', RATE_LIMIT_BURST: 'lots' }), /RATE_LIMIT_BURST/);
  });
});
