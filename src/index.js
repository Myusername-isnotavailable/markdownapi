'use strict';

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const path = require('node:path');

const createMarkdownRouter = require('./routes/markdown');
const { createApiKeyAuth } = require('./middleware/auth');
const { createPaymentRouter } = require('./routes/payment');
const { createX402Middleware } = require('./middleware/x402');

function parseTrustProxy(val) {
  const normalized = typeof val === 'string' ? val.trim().toLowerCase() : val;
  if (normalized === true || normalized === 'true') {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('TRUST_PROXY=true is disallowed in production; specify proxy hop count or trusted IP/CIDR.');
    }
    return true;
  }
  if (normalized === false || normalized === 'false' || normalized === undefined || normalized === '') {
    return 'loopback';
  }
  if (typeof normalized === 'number') {
    if (!Number.isInteger(normalized) || normalized < 0) {
      throw new Error('Invalid TRUST_PROXY numeric hop count');
    }
    return normalized;
  }
  if (/^\d+$/.test(String(val).trim())) {
    return Number.parseInt(String(val).trim(), 10);
  }
  return String(val).trim();
}

function createApp(options = {}) {
  const app = express();
  app.set('trust proxy', parseTrustProxy(options.trustProxy ?? process.env.TRUST_PROXY));

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"]
      }
    }
  }));

  app.use(compression());
  if (process.env.NODE_ENV !== 'test' && !options.disableLogging) {
    app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
  }
  app.use(express.json({ limit: '32kb' }));

  const publicLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: Number.parseInt(process.env.RATE_LIMIT_MAX || '30', 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Use an API key or /api/x402/markdown for higher limits.' }
  });

  const paymentLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: Number.parseInt(process.env.PAYMENT_RATE_LIMIT_MAX || '20', 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many payment requests. Please wait a minute.' }
  });

  const x402Limiter = rateLimit({
    windowMs: 60 * 1000,
    max: Number.parseInt(process.env.X402_RATE_LIMIT_MAX || '60', 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many x402 requests. Please wait a minute.' }
  });

  const apiKeyLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: Number.parseInt(process.env.API_KEY_RATE_LIMIT_MAX || '120', 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many API key requests. Please slow down.' }
  });

  app.get('/api/status', (req, res) => {
    res.json({
      status: 'ok',
      version: process.env.APP_VERSION || '1.1.0',
      uptime: process.uptime(),
      timestamp: new Date().toISOString()
    });
  });

  const apiKeyAuth = createApiKeyAuth({ apiKeysPath: options.apiKeysPath });
  const x402Gate = createX402Middleware(options.x402 || {});
  const markdownRouter = createMarkdownRouter({ fetchImpl: options.fetchImpl, lookupImpl: options.lookupImpl });
  const paymentRouter = createPaymentRouter({
    btcAddress: options.btcAddress,
    apiKeysPath: options.apiKeysPath,
    ordersPath: options.ordersPath,
    btcApiBase: options.btcApiBase,
    minConfirmations: options.minConfirmations,
    fetchImpl: options.fetchImpl
  });

  const x402Cors = cors({
    exposedHeaders: [
      'PAYMENT-REQUIRED',
      'X-402-Version',
      'X-402-Price',
      'X-402-Currency',
      'X-402-Network',
      'X-402-Wallet',
      'X-402-Min-Confirmations',
      'X-402-Max-Age'
    ]
  });

  // Open CORS for machine-callable markdown endpoints; restrict payment routes
  app.use('/api/markdown', cors());
  app.use('/api/x402/markdown', x402Cors, x402Limiter, x402Gate, markdownRouter);
  app.use('/api/payment', paymentLimiter, paymentRouter);

  app.use('/api/markdown', (req, res, next) => {
    if (req.method === 'GET' && !req.headers['x-api-key']) {
      req.rateLimitApplied = true;
      return publicLimiter(req, res, next);
    }
    return apiKeyLimiter(req, res, next);
  }, apiKeyAuth, markdownRouter);

  // Explicit 404 for unknown /api/* routes before SPA fallback
  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.get('/{*path}', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) {
      return next(err);
    }
    if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
      return res.status(400).json({ error: 'Invalid JSON request body' });
    }
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      return res.status(413).json({ error: 'Request body exceeds 32 KB limit' });
    }
    console.error(err.stack);
    return res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  const app = createApp();
  const server = app.listen(PORT, () => {
    console.log(`MarkdownAPI running on port ${PORT}`);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
}

module.exports = { createApp };
