export function loadConfig(env = process.env) {
  const apiKeys = (env.API_KEYS ?? '').split(',').map((k) => k.trim()).filter(Boolean);
  if (apiKeys.length === 0) {
    throw new Error('API_KEYS is required (comma-separated list). See .env.example.');
  }
  if (env.NODE_ENV === 'production' && !env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required in production.');
  }
  return {
    apiKeys,
    databaseUrl: env.DATABASE_URL || null,
    port: positiveInt(env, 'PORT', 3000),
    trustProxy: positiveInt(env, 'TRUST_PROXY_HOPS', 0),
    rateLimit: {
      capacity: positiveInt(env, 'RATE_LIMIT_BURST', 30),
      refillPerMinute: positiveInt(env, 'RATE_LIMIT_PER_MINUTE', 30),
    },
  };
}

function positiveInt(env, name, fallback) {
  if (env[name] === undefined || env[name] === '') return fallback;
  const value = Number(env[name]);
  const min = name === 'TRUST_PROXY_HOPS' ? 0 : 1;
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
  return value;
}
