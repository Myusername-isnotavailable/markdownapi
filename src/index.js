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

function createApp(options = {}) {
  const app = express();
  app.set('trust proxy', 1);

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors());
  app.use(compression());
  if (process.env.NODE_ENV !== 'test' && !options.disableLogging) {
    app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
  }
  app.use(express.json({ limit: '32kb' }));

  const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: Number.parseInt(process.env.RATE_LIMIT_MAX || '30', 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Use an API key or /api/x402/markdown for higher limits.' }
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
  const markdownRouter = createMarkdownRouter({ fetchImpl: options.fetchImpl });
  const paymentRouter = createPaymentRouter({
    btcAddress: options.btcAddress,
    apiKeysPath: options.apiKeysPath,
    ordersPath: options.ordersPath,
    btcApiBase: options.btcApiBase,
    minConfirmations: options.minConfirmations,
    fetchImpl: options.fetchImpl
  });

  // x402 pay-per-request endpoint (Base USDC verified on-chain)
  app.use('/api/x402/markdown', x402Gate, markdownRouter);

  app.use('/api/', (req, res, next) => {
    if (req.path === '/markdown' && req.method === 'GET' && !req.headers['x-api-key']) {
      req.rateLimitApplied = true;
      return limiter(req, res, next);
    }
    if (req.path.startsWith('/payment/')) {
      return next();
    }
    return next();
  }, (req, res, next) => {
    if (req.path.startsWith('/payment/')) return next();
    return apiKeyAuth(req, res, next);
  });

  app.use('/api/markdown', markdownRouter);
  app.use('/api/payment', paymentRouter);

  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.get('/{*path}', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
  });

  app.use((err, req, res, next) => {
    console.error(err.stack);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  const app = createApp();
  app.listen(PORT, () => {
    console.log(`MarkdownAPI running on port ${PORT}`);
  });
}

module.exports = { createApp };
