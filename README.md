# Order Management API

A small REST API to create, read, update and cancel orders. Built with Node.js, Express and PostgreSQL.

- **Live API:** https://order-management-api-x2ca.onrender.com ([interactive docs](https://order-management-api-x2ca.onrender.com/docs))
- **Postman collection:** [docs/postman_collection.json](docs/postman_collection.json), with responses saved from the live API
- **Load test output:** [docs/load-test-output.txt](docs/load-test-output.txt)
- **Part 2, system design:** [docs/SYSTEM_DESIGN.md](docs/SYSTEM_DESIGN.md)

The live API is on a free tier that sleeps after 15 minutes, so the first request can take about a minute.

## Run it locally

You need Node.js 22.9 or newer. No database setup is needed: without a `DATABASE_URL`, the app uses [PGlite](https://pglite.dev), an embedded in-memory PostgreSQL. Its data is lost on restart.

```bash
npm install
cp .env.example .env
npm start
```

Open http://localhost:3000/docs, or:

```bash
curl -X POST http://localhost:3000/api/v1/orders \
  -H "X-API-Key: local-dev-key" \
  -H "Idempotency-Key: my-first-order" \
  -H "Content-Type: application/json" \
  -d '{"customer":{"name":"Asha Verma","email":"asha@example.com"},"items":[{"product":"Silk scarf","quantity":2,"price":1499.50}]}'
```

To use a real PostgreSQL server, set `DATABASE_URL` in `.env`. Tables are created on startup.

## Tests

```bash
npm test
```

The tests cover the business rules on their own and every endpoint over HTTP. CI runs them twice: on the embedded database, and on a real PostgreSQL server, because the embedded one has a single connection and cannot show real concurrency. To do the same locally, set `TEST_DATABASE_URL` to a **throwaway** database; its tables are emptied between tests.

## Endpoints

| Method | Path | API key | Purpose |
|---|---|---|---|
| POST | `/api/v1/orders` | Yes | Create an order |
| GET | `/api/v1/orders` | Yes | List orders (`status`, `limit`, `offset`) |
| GET | `/api/v1/orders/:id` | No | Get one order |
| PATCH | `/api/v1/orders/:id` | Yes | Change customer, items or status |
| POST | `/api/v1/orders/:id/cancel` | Yes | Cancel an order |
| GET | `/health` | No | Check the app and database |

Send the key in the `X-API-Key` header. Every error has the same shape:

```json
{
  "error": {
    "code": "validation_error",
    "message": "Request validation failed",
    "details": [{ "field": "items.0.quantity", "message": "Too small: expected number to be >=1" }]
  },
  "requestId": "6b0b0f0e-6c5c-4b0e-9f0e-0c8f6b0a4a11"
}
```

| Status | Meaning |
|---|---|
| 400 | Invalid input |
| 401 | Missing or wrong API key |
| 404 | Order not found |
| 409 | Not allowed in the order's current status |
| 422 | Idempotency key reused with a different body |
| 429 | Rate limited; see the `Retry-After` header |

## Design choices

**Order status.** Orders move `pending → paid → shipped`, and can be cancelled while pending or paid. Customer and items can only change while pending, because a paid order should match what was paid for. Cancelling has its own endpoint because it is a business action, not a field edit. Orders are never deleted.

**Money.** Prices are sent as normal decimals (`1499.50`) but stored as whole paise or cents, which avoids floating-point errors. The total is always calculated by the server.

**Concurrent changes.** Updating or cancelling locks the order's row first. If "ship" and "cancel" arrive together, one succeeds and the other gets a 409.

**Authentication.** I chose API keys over JWT because the callers are other services, not logged-in users. Keys are compared in constant time. Several keys can be active at once, so one can be replaced without downtime.

**Reading orders.** The brief asks for protected writes, so reading one order is open to anyone who has its random UUID. Listing needs a key because it would otherwise expose every customer's details. In production I would protect single reads too.

**Code layout.** `app.js` handles HTTP, `order-service.js` handles the database, and `order-rules.js` holds the business rules with no dependencies on either. I used plain SQL instead of an ORM because there are few queries, and locking matters in them.

## Bonus: idempotency

Send an `Idempotency-Key` header when creating an order:

- **Same key, same body:** returns the original response with `Idempotency-Replayed: true`. No second order is created.
- **Same key, different body:** returns 422, because it is probably a bug in the client.

The key is saved in the same transaction as the order, so there is never one without the other. If two identical requests arrive together, a unique constraint makes the second wait for the first and then return its result. Keys are separate per API key and expire after 24 hours.

## Bonus: rate limiting

Write endpoints use a token bucket: each client can send a burst of 30 requests, refilled at 30 per minute. Beyond that they get a 429 with `Retry-After`. Clients are identified by API key. Requests without a valid key are counted by IP address, which also slows down key guessing.

```bash
npm run loadtest -- <base-url> <api-key>
```

## Trade-offs and what I would do next

- **Rate limits are kept in memory.** They reset on restart, and each server would count separately. With more than one server I would move them to Redis.
- **The schema is created at startup** with `CREATE TABLE IF NOT EXISTS`. Once the schema starts changing, it needs a migration tool.
- **Listing uses `offset`,** which gets slow on very large tables. Cursor pagination would fix that.
- **Two people editing the same pending order:** the last edit wins. A version number checked with `If-Match` would prevent that.
- **Old idempotency keys** are only removed when the same key is used again. A daily cleanup job would keep the table small.
- **`paid` is set by the API caller.** A real system would set it from a payment gateway's webhook.

## Deployment

[render.yaml](render.yaml) describes a free web service and a free PostgreSQL database on Render. In Render, choose **New → Blueprint** and select this repo. The API key is generated for you, under the service's **Environment** tab.
