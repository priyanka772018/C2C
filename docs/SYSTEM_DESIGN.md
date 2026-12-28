# System design: processing Shopify webhooks reliably

**The idea:** save each event before doing anything with it. The receiver only checks the event is genuine, stores it and replies. Separate workers do the real work, so if a downstream service is down, events wait in our database instead of being lost.

![Architecture diagram: Shopify posts to a receiver, which stores events in a PostgreSQL table; workers claim events, call downstream services, and reschedule failures; dead events and a reconciliation job feed back into the table](architecture.png)

*(Editable source: [architecture.svg](architecture.svg))*

## 1. Receiving and storing events

Shopify allows [five seconds for the whole request](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries) and treats anything other than a 2xx as a failure. The receiver therefore does three things:

1. **Verify.** Compute HMAC-SHA256 over the *raw* body with the app's client secret, and compare it to `X-Shopify-Hmac-Sha256` in constant time. A mismatch returns 401 and stores nothing.
2. **Store.** Insert one row into `webhook_events`.
3. **Reply 200**, only after the insert has committed. If the database is down we return 503, and Shopify's own retries (8 over 4 hours) cover us.

```sql
CREATE TABLE webhook_events (
  webhook_id      text PRIMARY KEY,          -- X-Shopify-Webhook-Id
  event_id        text,                      -- X-Shopify-Event-Id, for tracing
  shop            text NOT NULL,
  topic           text NOT NULL,
  payload         jsonb NOT NULL,
  triggered_at    timestamptz NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now(),
  status          text NOT NULL DEFAULT 'pending',  -- pending | done | dead
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_until    timestamptz,
  last_error      text
);
CREATE INDEX ON webhook_events (next_attempt_at) WHERE status = 'pending';
```

**Why a PostgreSQL table and not SQS, RabbitMQ or Redis?** At the volume of a few stores it is enough, it is one less service to run, and every event can be inspected with SQL. I would move to a managed queue if polling put noticeable load on the database, or if several teams needed the same events.

## 2. Retrying failures

Each worker claims a small batch of due events with `SELECT … FOR UPDATE SKIP LOCKED`, so several workers never pick the same row. Claiming sets `locked_until` a few minutes ahead, adds one to `attempts`, and commits before any downstream call. If a worker crashes, the lock expires and another worker takes the event.

| Result | Action |
|---|---|
| Success | `status = 'done'` |
| Temporary failure: timeout, network error, 429, 5xx | Try again later |
| Permanent failure: unknown data, other 4xx | `status = 'dead'` straight away, since retrying will not help |
| 10th temporary failure | `status = 'dead'`, and alert a person |

The delay doubles from 30 seconds up to a maximum of 1 hour, which gives roughly 3 hours of retries. Random jitter stops every waiting event from hitting a recovering service at the same moment. Dead events are kept, and can be replayed by setting them back to `pending` once the cause is fixed.

If one downstream service keeps failing, workers pause calls to it for a short time (a circuit breaker), so it does not hold up events for other services.

## 3. Avoiding double processing

Duplicates can appear in two places, so there are two defences:

- **Shopify sends the same event again.** Retries keep the same `X-Shopify-Webhook-Id`. `INSERT … ON CONFLICT (webhook_id) DO NOTHING` ignores the repeat, and we still reply 200.
- **A worker finishes the work but crashes before marking it done.** The event will run again; no queue can fully prevent this. So handlers must be safe to repeat:
  - Writes to our own database happen in the same transaction as `status = 'done'`.
  - Calls to other services send `webhook_id` as an idempotency key. The order API in this repo supports exactly that through its `Idempotency-Key` header, although its keys expire after 24 hours, so replaying an older dead event needs a check for an existing order first.

**Order of events.** Shopify does not guarantee ordering, so an older `products/update` can arrive after a newer one. Handlers save the product's `updated_at` and skip any payload older than what is already stored.

## 4. Catching events that never arrive

Webhooks can still go missing, for example during a long outage. After 8 failures in a row Shopify also deletes subscriptions created through the Admin API. An hourly job asks the Admin API for orders and products with a recent `updated_at`, and adds any missing changes to the same table under a predictable ID such as `reconcile:product:123:<updated_at>`. It also checks that our subscriptions still exist.

## 5. What to monitor

| Signal | What it tells us | Example alert |
|---|---|---|
| **Age of the oldest due event** | Workers are stuck or too slow | Over 5 minutes |
| New dead events | Something needs a person | Any |
| Retry rate per downstream service | That service is failing | Over 10% for 10 minutes |
| Receiver 5xx rate and p95 time | We risk missing Shopify's 5 second limit | Any sustained 5xx, or p95 over 1 second |
| HMAC failures | Wrong secret, or someone sending fake events | Sudden increase |
| No events during business hours | Subscription removed or endpoint unreachable | None for 1 hour, adjusted per store |
| Events found only by reconciliation | Webhooks are being lost | Above the usual level |

If I could keep only one, it would be the age of the oldest due event: it rises for almost any processing problem, whatever the cause. The thresholds are starting points to adjust using real traffic. Logs include `webhook_id`, so one event can be followed from receipt to completion.

## Example: the ERP is down for 20 minutes

1. Shopify keeps getting fast 200s, because the receiver never calls the ERP.
2. Workers get timeouts, and events are rescheduled at 30 seconds, 1 minute, 2 minutes and so on.
3. The retry-rate alert fires.
4. The ERP returns, waiting events succeed on their next try, and nothing needs replaying by hand.

## Trade-offs

- Processing happens a few seconds after receipt, not instantly.
- The database is a single point of failure for receiving. Shopify's retries and the reconciliation job cover short outages.
- Payloads contain customer data, so completed events should be deleted after about 30 days.
