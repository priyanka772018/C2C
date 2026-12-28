import { createHash, timingSafeEqual } from 'node:crypto';
import { AppError } from './errors.js';

const sha256 = (value) => createHash('sha256').update(value).digest();

/** Sets req.clientId when the X-API-Key header is valid. Never rejects by itself. */
export function identifyClient(apiKeys) {
  const known = apiKeys.map(sha256);
  return (req, _res, next) => {
    const presented = sha256(req.get('x-api-key') ?? '');
    // Hashing gives equal-length buffers, which timingSafeEqual needs.
    const match = known.find((candidate) => timingSafeEqual(candidate, presented));
    if (match) req.clientId = match.toString('hex').slice(0, 16);
    next();
  };
}

export function requireApiKey(req, _res, next) {
  if (!req.clientId) throw new AppError(401, 'unauthorized', 'A valid X-API-Key header is required');
  next();
}
