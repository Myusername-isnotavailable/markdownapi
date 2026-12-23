'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { readJsonStrict, writeJsonAtomic, withFileLock } = require('../lib/store');

const DEFAULT_API_KEYS_PATH = process.env.API_KEYS_PATH || path.join(__dirname, '..', '..', 'data', 'api-keys.json');
const API_KEY_PATTERN = /^md_[0-9a-f]{48}$/;

function hashApiKey(rawKey) {
  return 'sha256:' + crypto.createHash('sha256').update(String(rawKey)).digest('hex');
}

function createApiKeyAuth(options = {}) {
  const apiKeysPath = options.apiKeysPath || DEFAULT_API_KEYS_PATH;

  return async function apiKeyAuth(req, res, next) {
    if (req.rateLimitApplied || req.x402Payment) return next();

    const apiKey = req.headers['x-api-key'];
    if (apiKey === undefined) {
      if ((req.path === '/markdown' || req.path === '/markdown/' || req.path === '/status') && req.method === 'GET') {
        return next();
      }
      return res.status(401).json({
        error: 'API key required. Create a BTC order at POST /api/payment/create-order or pay per request via /api/x402/markdown.'
      });
    }

    if (typeof apiKey !== 'string' || !API_KEY_PATTERN.test(apiKey)) {
      return res.status(403).json({ error: 'Invalid API key' });
    }

    try {
      const outcome = await withFileLock(apiKeysPath, () => {
        const keys = readJsonStrict(apiKeysPath, () => ({}));
        const hashed = hashApiKey(apiKey);
        const lookupKey = Object.hasOwn(keys, hashed)
          ? hashed
          : (Object.hasOwn(keys, apiKey) ? apiKey : null);

        if (!lookupKey) {
          return { status: 403, body: { error: 'Invalid API key' } };
        }

        const keyData = keys[lookupKey];
        const now = Date.now();
        if (keyData.expiresAt && now > keyData.expiresAt) {
          return { status: 403, body: { error: 'API key expired' } };
        }

        const requestsLimit = keyData.requestsLimit ?? keyData.requests ?? null;
        const requestsUsed = keyData.requestsUsed ?? 0;
        if (requestsLimit !== null && requestsUsed >= requestsLimit) {
          return {
            status: 429,
            body: { error: `Plan request quota exceeded (${requestsUsed}/${requestsLimit})` }
          };
        }

        const windowMs = 60_000;
        if (!keyData.windowStart || (now - keyData.windowStart) > windowMs) {
          keyData.windowStart = now;
          keyData.windowCount = 0;
        }
        keyData.windowCount = (keyData.windowCount ?? 0) + 1;
        const rateLimit = keyData.rateLimit ?? 1000000;
        if (keyData.windowCount > rateLimit) {
          return {
            status: 429,
            body: { error: `Rate limit exceeded for your plan (${rateLimit}/min)` }
          };
        }

        keyData.requestsUsed = requestsUsed + 1;
        keyData.lastUsedAt = now;
        writeJsonAtomic(apiKeysPath, keys);
        return { status: 200, keyData };
      });

      if (outcome.status !== 200) {
        return res.status(outcome.status).json(outcome.body);
      }
      req.apiKeyData = outcome.keyData;
      return next();
    } catch (err) {
      console.error('Auth store error:', err.message);
      return res.status(500).json({ error: 'Authentication service unavailable' });
    }
  };
}

module.exports = {
  createApiKeyAuth,
  hashApiKey,
  API_KEY_PATTERN,
  apiKeyAuth: createApiKeyAuth()
};
