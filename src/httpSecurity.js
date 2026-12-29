const crypto = require('crypto');

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Recursively inspect an input value for MongoDB/NeDB query operator injection
 * (keys starting with '$') or prototype-pollution keys.
 */
function hasUnsafeQueryKeys(value, depth = 0) {
  if (depth > 16 || value === null || value === undefined || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasUnsafeQueryKeys(item, depth + 1));
  }
  for (const key of Object.keys(value)) {
    if (key.startsWith('$') || FORBIDDEN_KEYS.has(key)) {
      return true;
    }
    if (hasUnsafeQueryKeys(value[key], depth + 1)) {
      return true;
    }
  }
  return false;
}

/**
 * Constant-time token comparison.
 */
function safeTokenEquals(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Defensive HTTP response headers for internal/wallet RPC API servers.
 */
function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  next();
}

/**
 * Reject request bodies/queries containing NeDB/Mongo operators or prototype-polluting keys.
 */
function noSqlInjectionGuardMiddleware(req, res, next) {
  if (hasUnsafeQueryKeys(req.body) || hasUnsafeQueryKeys(req.query) || hasUnsafeQueryKeys(req.params)) {
    return res.status(400).json({ error: 'Rejected unsafe query operator or reserved key' });
  }
  return next();
}

/**
 * Optional API token authentication middleware.
 * Active whenever process.env[envVarName] is set to a non-empty secret.
 * Accepts Authorization: Bearer <token> or X-API-Key: <token>.
 */
function optionalAuthMiddleware(envVarName = 'TL_RPC_API_TOKEN') {
  return (req, res, next) => {
    const expected = String(process.env[envVarName] || '').trim();
    if (!expected) {
      return next();
    }
    const authHeader = String(req.headers['authorization'] || '');
    const bearer = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const apiKey = String(req.headers['x-api-key'] || '').trim();
    const provided = bearer || apiKey;
    if (!provided || !safeTokenEquals(provided, expected)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return next();
  };
}

/**
 * Encode a single URL path segment safely (neutralizing '.' and '..' dot segments).
 */
function encodePathSegment(value) {
  if (value === null || value === undefined) return '';
  const s = String(value).trim();
  if (s === '.') return '%2E';
  if (s === '..') return '%2E%2E';
  return encodeURIComponent(s);
}

/**
 * Resolve listener bind host, defaulting to loopback (127.0.0.1) rather than 0.0.0.0.
 */
function resolveListenerHost() {
  const host = String(process.env.TL_LISTENER_HOST || '127.0.0.1').trim();
  return host || '127.0.0.1';
}

module.exports = {
  hasUnsafeQueryKeys,
  safeTokenEquals,
  securityHeadersMiddleware,
  noSqlInjectionGuardMiddleware,
  optionalAuthMiddleware,
  encodePathSegment,
  resolveListenerHost
};
