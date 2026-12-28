import { randomUUID } from 'node:crypto';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { identifyClient, requireApiKey } from './auth.js';
import { AppError } from './errors.js';
import { openapi } from './openapi.js';
import { createOrderService } from './order-service.js';
import { TokenBucketLimiter, rateLimit } from './rate-limit.js';
import {
  createOrderSchema, idempotencyKeySchema, idSchema, listQuerySchema, parse, updateOrderSchema,
} from './validation.js';

export function createApp({ db, config, log = console.log }) {
  const app = express();
  const orders = createOrderService(db);

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use((req, res, next) => {
    const startedAt = Date.now();
    req.id = randomUUID();
    res.set('X-Request-Id', req.id);
    res.on('finish', () => log(JSON.stringify({
      level: 'info', requestId: req.id, method: req.method, path: req.originalUrl.split('?')[0],
      status: res.statusCode, ms: Date.now() - startedAt,
    })));
    next();
  });

  app.get('/', (_req, res) => res.json({ name: 'Order Management API', docs: '/docs', health: '/health' }));
  app.get('/health', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ status: 'ok' });
  });
  app.get('/openapi.json', (_req, res) => res.json(openapi));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));

  const api = express.Router();
  const jsonBody = express.json({ limit: '100kb' });
  // Limit and authenticate before parsing, so rejected requests cost almost nothing.
  const protectWrite = [rateLimit(new TokenBucketLimiter(config.rateLimit)), requireApiKey, jsonBody];

  api.use(identifyClient(config.apiKeys));
  api.param('id', (req, _res, next, id) => {
    req.orderId = parse(idSchema, id, 'id').toLowerCase();
    next();
  });

  api.post('/orders', protectWrite, async (req, res) => {
    const header = req.get('idempotency-key');
    const idempotencyKey = header === undefined ? undefined : parse(idempotencyKeySchema, header, 'Idempotency-Key');
    const input = parse(createOrderSchema, req.body);
    const { order, replayed } = await orders.create(input, { clientId: req.clientId, idempotencyKey });
    if (replayed) res.set('Idempotency-Replayed', 'true');
    res.status(201).location(`/api/v1/orders/${order.id}`).json(order);
  });

  // Listing exposes every customer's details, so unlike a single read it needs a key.
  api.get('/orders', requireApiKey, async (req, res) => {
    res.json(await orders.list(parse(listQuerySchema, req.query, 'query')));
  });

  api.get('/orders/:id', async (req, res) => {
    res.json(await orders.get(req.orderId));
  });

  api.patch('/orders/:id', protectWrite, async (req, res) => {
    res.json(await orders.update(req.orderId, parse(updateOrderSchema, req.body)));
  });

  api.post('/orders/:id/cancel', protectWrite, async (req, res) => {
    res.json(await orders.cancel(req.orderId));
  });

  app.use('/api/v1', api);

  app.use((req) => {
    throw new AppError(404, 'route_not_found', `No route for ${req.method} ${req.path}`);
  });

  // Express identifies error handlers by their four arguments.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const error = toAppError(err);
    if (error.status >= 500) {
      log(JSON.stringify({ level: 'error', requestId: req.id, error: err.stack }));
    }
    res.status(error.status).json({
      error: { code: error.code, message: error.message, ...(error.details && { details: error.details }) },
      requestId: req.id,
    });
  });

  return app;
}

function toAppError(err) {
  if (err instanceof AppError) return err;
  if (err.type === 'entity.parse.failed') return new AppError(400, 'invalid_json', 'Request body is not valid JSON');
  if (err.type === 'entity.too.large') return new AppError(413, 'payload_too_large', 'Request body exceeds 100kb');
  // Other client errors raised by Express itself, e.g. a malformed URL or charset.
  if (err.status >= 400 && err.status < 500) return new AppError(err.status, 'bad_request', 'The request could not be processed');
  return new AppError(500, 'internal_error', 'Something went wrong on our side');
}
