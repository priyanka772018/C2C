import { z } from 'zod';
import { AppError } from './errors.js';

const customer = z.strictObject({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
});

const price = z
  .number()
  .min(0)
  .max(1_000_000)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'Must have at most 2 decimal places');

const items = z
  .array(
    z.strictObject({
      product: z.string().trim().min(1).max(200),
      quantity: z.number().int().min(1).max(1000),
      price,
    }),
  )
  .min(1)
  .max(100);

export const createOrderSchema = z.strictObject({
  customer,
  items,
  // Only two-decimal currencies, because prices are stored as value * 100.
  currency: z.enum(['INR', 'USD', 'EUR', 'GBP']).default('INR'),
});

export const updateOrderSchema = z
  .strictObject({
    customer: customer.optional(),
    items: items.optional(),
    status: z
      .enum(['paid', 'shipped'], "Must be 'paid' or 'shipped'. To cancel, use POST /api/v1/orders/{id}/cancel")
      .optional(),
  })
  .refine((body) => Object.values(body).some((v) => v !== undefined), 'Provide at least one of: customer, items, status');

export const listQuerySchema = z.strictObject({
  status: z.enum(['pending', 'paid', 'shipped', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export const idSchema = z.uuid();

// Printable ASCII, so any UUID or client-generated reference works.
export const idempotencyKeySchema = z
  .string()
  .regex(/^[\x21-\x7e]{1,255}$/, 'Idempotency-Key must be 1-255 printable characters without spaces');

export function parse(schema, value, root = 'body') {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new AppError(
    400,
    'validation_error',
    'Request validation failed',
    result.error.issues.map((issue) => ({
      field: issue.path.length ? issue.path.join('.') : root,
      message: issue.message,
    })),
  );
}
