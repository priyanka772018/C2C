const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema, example) => ({ 'application/json': { schema, ...(example && { example }) } });
const ok = (description, schema = ref('Order')) => ({ description, content: json(schema) });
const errors = (...statuses) => Object.fromEntries(statuses.map((s) => [s, { $ref: `#/components/responses/${s}` }]));
const error = (description, code, message) => ({
  description,
  content: json(ref('Error'), { error: { code, message }, requestId: '6b0b0f0e-6c5c-4b0e-9f0e-0c8f6b0a4a11' }),
});

const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const secured = [{ ApiKey: [] }];
const status = { type: 'string', enum: ['pending', 'paid', 'shipped', 'cancelled'] };
const exampleOrder = {
  customer: { name: 'Asha Verma', email: 'asha@example.com' },
  items: [
    { product: 'Silk scarf', quantity: 2, price: 1499.5 },
    { product: 'Linen shirt', quantity: 1, price: 2999 },
  ],
  currency: 'INR',
};

export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'Order Management API',
    version: '1.0.0',
    description: 'Create, read, update and cancel orders. Write endpoints need an `X-API-Key` header and are rate limited.',
  },
  servers: [{ url: '/', description: 'This server' }],
  paths: {
    '/health': {
      get: { summary: 'Service and database health', responses: { 200: ok('Healthy', { type: 'object', properties: { status: { type: 'string' } } }) } },
    },
    '/api/v1/orders': {
      post: {
        summary: 'Create an order',
        security: secured,
        parameters: [{
          name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 255 },
          description: 'Optional. Repeating a request with the same key within 24 hours returns the original order.',
        }],
        requestBody: { required: true, content: json(ref('CreateOrder'), exampleOrder) },
        responses: { 201: ok('Order created (or replayed, see the Idempotency-Replayed header)'), ...errors(400, 401, 422, 429) },
      },
      get: {
        summary: 'List orders, newest first',
        security: secured,
        parameters: [
          { name: 'status', in: 'query', schema: status },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
        ],
        responses: { 200: ok('One page of orders', ref('OrderList')), ...errors(400, 401) },
      },
    },
    '/api/v1/orders/{id}': {
      get: { summary: 'Get one order', parameters: [idParam], responses: { 200: ok('The order'), ...errors(400, 404) } },
      patch: {
        summary: 'Update an order',
        description: 'Customer and items can change only while the order is pending; `items` replaces the whole list. Status moves pending → paid → shipped.',
        security: secured,
        parameters: [idParam],
        requestBody: { required: true, content: json(ref('UpdateOrder'), { status: 'paid' }) },
        responses: { 200: ok('The updated order'), ...errors(400, 401, 404, 409, 429) },
      },
    },
    '/api/v1/orders/{id}/cancel': {
      post: {
        summary: 'Cancel an order',
        description: 'Allowed while pending or paid. Cancelling a cancelled order returns it unchanged.',
        security: secured,
        parameters: [idParam],
        responses: { 200: ok('The cancelled order'), ...errors(400, 401, 404, 409, 429) },
      },
    },
  },
  components: {
    securitySchemes: { ApiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } },
    responses: {
      400: error('Invalid input', 'validation_error', 'Request validation failed'),
      401: error('Missing or invalid API key', 'unauthorized', 'A valid X-API-Key header is required'),
      404: error('Order not found', 'order_not_found', 'No order with that id'),
      409: error('Not allowed in the current status', 'invalid_status_transition', "Cannot change an order from 'shipped' to 'cancelled'"),
      422: error('Idempotency key reused with a different body', 'idempotency_key_reused', 'This Idempotency-Key was already used with a different request body'),
      429: error('Rate limit hit; see the Retry-After header', 'rate_limited', 'Too many write requests. Retry in 2s'),
    },
    schemas: {
      Customer: {
        type: 'object', required: ['name', 'email'],
        properties: { name: { type: 'string', maxLength: 200 }, email: { type: 'string', format: 'email' } },
      },
      LineItem: {
        type: 'object', required: ['product', 'quantity', 'price'],
        properties: {
          product: { type: 'string', maxLength: 200 },
          quantity: { type: 'integer', minimum: 1, maximum: 1000 },
          price: { type: 'number', minimum: 0, maximum: 1000000, description: 'Unit price, at most 2 decimal places' },
        },
      },
      CreateOrder: {
        type: 'object', required: ['customer', 'items'],
        properties: {
          customer: ref('Customer'),
          items: { type: 'array', minItems: 1, maxItems: 100, items: ref('LineItem') },
          currency: { type: 'string', enum: ['INR', 'USD', 'EUR', 'GBP'], default: 'INR' },
        },
      },
      UpdateOrder: {
        type: 'object', minProperties: 1,
        properties: {
          customer: ref('Customer'),
          items: { type: 'array', minItems: 1, maxItems: 100, items: ref('LineItem') },
          status: { type: 'string', enum: ['paid', 'shipped'] },
        },
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          status,
          customer: ref('Customer'),
          items: { type: 'array', items: ref('LineItem') },
          currency: { type: 'string' },
          total: { type: 'number' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
          cancelledAt: { type: 'string', format: 'date-time', nullable: true },
        },
      },
      OrderList: {
        type: 'object',
        properties: {
          data: { type: 'array', items: ref('Order') },
          pagination: {
            type: 'object',
            properties: { limit: { type: 'integer' }, offset: { type: 'integer' }, hasMore: { type: 'boolean' } },
          },
        },
      },
      Error: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'array', items: { type: 'object', properties: { field: { type: 'string' }, message: { type: 'string' } } } },
            },
          },
          requestId: { type: 'string' },
        },
      },
    },
  },
};
