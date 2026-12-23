'use strict';

const path = require('node:path');
const { readJsonSafe, writeJsonAtomic } = require('../lib/store');

const DEFAULT_API_KEYS_PATH = process.env.API_KEYS_PATH || path.join(__dirname, '..', '..', 'data', 'api-keys.json');

function createApiKeyAuth(options = {}) {
  const apiKeysPath = options.apiKeysPath || DEFAULT_API_KEYS_PATH;

  return function apiKeyAuth(req, res, next) {
    if (req.rateLimitApplied || req.x402Payment) return next();

    const apiKey = req.headers['x-api-key'];
    if (!apiKey) {
      if ((req.path === '/markdown' || req.path === '/status') && req.method === 'GET') {
        return next();
      }
      return res.status(401).json({
        error: 'API key required. Create a BTC order at POST /api/payment/create-order or pay per request via /api/x402/markdown.'
      });
    }

    const keys = readJsonSafe(apiKeysPath, {});
    const keyData = keys[apiKey];
    if (!keyData) {
      return res.status(403).json({ error: 'Invalid API key' });
    }

    const now = Date.now();
    if (keyData.expiresAt && now > keyData.expiresAt) {
      return res.status(403).json({ error: 'API key expired' });
    }

    const requestsLimit = keyData.requestsLimit || keyData.requests || null;
    const requestsUsed = keyData.requestsUsed || 0;
    if (requestsLimit && requestsUsed >= requestsLimit) {
      return res.status(429).json({
        error: `Plan request quota exceeded (${requestsUsed}/${requestsLimit})`
      });
    }

    const windowMs = 60_000;
    if (!keyData.windowStart || (now - keyData.windowStart) > windowMs) {
      keyData.windowStart = now;
      keyData.windowCount = 0;
    }
    keyData.windowCount = (keyData.windowCount || 0) + 1;
    if (keyData.windowCount > (keyData.rateLimit || 1000000)) {
      return res.status(429).json({
        error: `Rate limit exceeded for your plan (${keyData.rateLimit}/min)`
      });
    }

    keyData.requestsUsed = requestsUsed + 1;
    keyData.lastUsedAt = now;
    req.apiKeyData = keyData;
    writeJsonAtomic(apiKeysPath, keys);
    return next();
  };
}

module.exports = {
  createApiKeyAuth,
  apiKeyAuth: createApiKeyAuth()
};
