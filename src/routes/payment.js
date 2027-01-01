'use strict';

const express = require('express');
const path = require('node:path');
const crypto = require('node:crypto');
const { readJsonStrict, writeJsonAtomic, withFileLock, withKeyLock, assertTrustedEndpointUrl, readBoundedJson, readBoundedText } = require('../lib/store');
const { hashApiKey } = require('../middleware/auth');

const DEFAULT_BTC_ADDRESS = (process.env.BTC_ADDRESS || '').trim();
const DEFAULT_API_KEYS_PATH = process.env.API_KEYS_PATH || path.join(__dirname, '..', '..', 'data', 'api-keys.json');
const DEFAULT_ORDERS_PATH = process.env.ORDERS_PATH || path.join(__dirname, '..', '..', 'data', 'orders.json');
const DEFAULT_BTC_API_BASE = (process.env.BTC_API_BASE || 'https://mempool.space/api').replace(/\/+$/, '');
const RAW_MIN_CONFS = Number.parseInt(process.env.BTC_MIN_CONFIRMATIONS || '1', 10);
const DEFAULT_MIN_CONFIRMATIONS = Number.isInteger(RAW_MIN_CONFS) && RAW_MIN_CONFS >= 1 ? RAW_MIN_CONFS : 1;
const ORDER_TTL_MS = 24 * 60 * 60 * 1000;
const EXPIRED_ORDER_RETENTION_MS = 60 * 60 * 1000;
const MAX_PENDING_ORDERS = 200;
const ORDER_ID_PATTERN = /^[0-9a-f]{16}$/;

const PLANS = {
  pro: { price: 0.00015, priceSats: 15000, requests: 10000, rateLimit: 100, label: 'Pro' },
  business: { price: 0.00048, priceSats: 48000, requests: 100000, rateLimit: 500, label: 'Business' }
};

function generateApiKey() {
  return 'md_' + crypto.randomBytes(24).toString('hex');
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function nextUniqueSats(baseSats, existingOrders, now = Date.now()) {
  const activePending = new Set(
    Object.values(existingOrders || {})
      .filter((o) => o && o.status === 'pending' && (!o.expiresAt || o.expiresAt > now) && Number.isFinite(o.expectedSats))
      .map((o) => o.expectedSats)
  );
  let candidate = baseSats;
  while (activePending.has(candidate)) {
    candidate += 1;
  }
  return candidate;
}

async function findMatchingBtcTx({
  address,
  expectedSats,
  orderCreatedAt,
  usedTxIds,
  apiBase = DEFAULT_BTC_API_BASE,
  minConfirmations = DEFAULT_MIN_CONFIRMATIONS,
  nowMs = Date.now(),
  fetchImpl = global.fetch
}) {
  const safeApiBase = assertTrustedEndpointUrl(apiBase, 'btcApiBase');
  if (!Number.isInteger(minConfirmations) || minConfirmations < 1) {
    throw new Error('BTC minConfirmations must be an integer >= 1');
  }
  const res = await fetchImpl(`${safeApiBase}/address/${encodeURIComponent(address)}/txs`, {
    signal: AbortSignal.timeout(10_000),
    headers: { 'User-Agent': 'MarkdownAPI/1.1' }
  });
  if (!res.ok) {
    throw new Error(`BTC explorer returned HTTP ${res.status}`);
  }
  const txs = await readBoundedJson(res, 524_288);
  if (!Array.isArray(txs)) {
    throw new Error('Unexpected BTC explorer payload');
  }

  let tipHeight = null;
  if (minConfirmations > 1) {
    const tipRes = await fetchImpl(`${safeApiBase}/blocks/tip/height`, {
      signal: AbortSignal.timeout(10_000)
    });
    if (!tipRes.ok) {
      throw new Error(`BTC tip height returned HTTP ${tipRes.status}`);
    }
    const parsedTip = Number.parseInt(await readBoundedText(tipRes, 64), 10);
    if (!Number.isInteger(parsedTip) || parsedTip <= 0) {
      throw new Error('Invalid BTC tip height response');
    }
    tipHeight = parsedTip;
  }

  for (const tx of txs) {
    if (!tx || typeof tx.txid !== 'string' || Object.hasOwn(usedTxIds, tx.txid)) continue;
    const confirmed = Boolean(tx.status && tx.status.confirmed);
    if (!confirmed) continue;

    if (minConfirmations > 1) {
      if (!tx.status || !Number.isInteger(tx.status.block_height)) continue;
      const confs = tipHeight - tx.status.block_height + 1;
      if (confs < minConfirmations) continue;
    }

    // Require valid block_time on confirmed transactions so historical txs without block_time cannot slip through
    if (orderCreatedAt) {
      const blockTime = tx.status && tx.status.block_time;
      if (!Number.isFinite(blockTime) || blockTime <= 0) {
        continue;
      }
      const blockTimeMs = blockTime * 1000;
      if (blockTimeMs < (orderCreatedAt - 120_000) || blockTimeMs > (nowMs + 300_000)) {
        continue;
      }
    }

    const vouts = Array.isArray(tx.vout) ? tx.vout : [];
    const receivedSats = vouts
      .filter((v) => v && v.scriptpubkey_address === address)
      .reduce((sum, v) => sum + Number(v.value || 0), 0);

    // Require exact satoshi match to prevent cross-order payment hijacking
    if (receivedSats === expectedSats) {
      return { txid: tx.txid, receivedSats, confirmed };
    }
  }
  return null;
}

function createPaymentRouter(options = {}) {
  const router = express.Router();
  const btcAddress = (options.btcAddress ?? DEFAULT_BTC_ADDRESS).trim();
  const apiKeysPath = options.apiKeysPath || DEFAULT_API_KEYS_PATH;
  const ordersPath = options.ordersPath || DEFAULT_ORDERS_PATH;
  const btcApiBase = assertTrustedEndpointUrl(options.btcApiBase || DEFAULT_BTC_API_BASE, 'btcApiBase');
  const minConfirmations = options.minConfirmations !== undefined
    ? options.minConfirmations
    : DEFAULT_MIN_CONFIRMATIONS;
  if (!Number.isInteger(minConfirmations) || minConfirmations < 1) {
    throw new Error('BTC minConfirmations must be an integer >= 1');
  }
  const fetchImpl = options.fetchImpl || global.fetch;

  router.post('/create-order', async (req, res) => {
    if (!btcAddress) {
      return res.status(503).json({ error: 'BTC checkout is not configured yet (missing BTC_ADDRESS)' });
    }

    const { plan } = req.body || {};
    if (typeof plan !== 'string' || !Object.hasOwn(PLANS, plan)) {
      return res.status(400).json({ error: 'Invalid plan. Choose: pro, business' });
    }

    try {
      const result = await withFileLock(ordersPath, () => {
        const state = readJsonStrict(ordersPath, () => ({ orders: {}, usedTxIds: {} }));
        const orders = state.orders || (state.orders = {});
        state.usedTxIds = state.usedTxIds || {};

        const now = Date.now();
        let activePendingCount = 0;
        for (const [existingId, existing] of Object.entries(orders)) {
          if (!existing || typeof existing !== 'object') {
            delete orders[existingId];
            continue;
          }
          const isStaleExpired = (
            existing.status !== 'paid' &&
            existing.expiresAt &&
            now > (existing.expiresAt + EXPIRED_ORDER_RETENTION_MS)
          );
          if (isStaleExpired) {
            delete orders[existingId];
          } else if (existing.status === 'pending' && (!existing.expiresAt || existing.expiresAt >= now)) {
            activePendingCount += 1;
          }
        }
        if (activePendingCount >= MAX_PENDING_ORDERS) {
          const busyErr = new Error('Too many pending BTC orders; try again later');
          busyErr.statusCode = 503;
          throw busyErr;
        }

        const expectedSats = nextUniqueSats(PLANS[plan].priceSats, orders, now);
        const priceBtc = Number((expectedSats / 100_000_000).toFixed(8));
        const orderId = crypto.randomBytes(8).toString('hex');
        const claimToken = crypto.randomBytes(24).toString('hex');

        orders[orderId] = {
          id: orderId,
          plan,
          priceBtc,
          expectedSats,
          btcAddress,
          status: 'pending',
          claimTokenHash: sha256Hex(claimToken),
          createdAt: now,
          expiresAt: now + ORDER_TTL_MS
        };
        writeJsonAtomic(ordersPath, state);

        return {
          orderId,
          claimToken,
          plan: PLANS[plan].label,
          priceBtc,
          expectedSats,
          btcAddress,
          status: 'pending',
          expiresAt: new Date(now + ORDER_TTL_MS).toISOString(),
          instructions: `Send exactly ${priceBtc} BTC (${expectedSats} sats) to ${btcAddress}, then poll GET /api/payment/check-order/${orderId} with header x-claim-token.`
        };
      });

      return res.json(result);
    } catch (err) {
      if (err && err.statusCode === 503) {
        return res.status(503).json({ error: err.message });
      }
      console.error('Create order error:', err.message);
      return res.status(500).json({ error: 'Failed to create BTC order' });
    }
  });

  router.get('/check-order/:orderId', async (req, res) => {
    const { orderId } = req.params;
    if (!ORDER_ID_PATTERN.test(orderId)) {
      return res.status(400).json({ error: 'Invalid order ID' });
    }

    const claimToken = req.headers['x-claim-token'];
    if (typeof claimToken !== 'string' || !claimToken.trim()) {
      return res.status(401).json({ error: 'Missing x-claim-token header' });
    }

    return withKeyLock(`order:${orderId}`, async () => {
      let snapshot;
      try {
        snapshot = await withFileLock(ordersPath, () => {
          const state = readJsonStrict(ordersPath, () => ({ orders: {}, usedTxIds: {} }));
          const orders = state.orders || {};
          if (!Object.hasOwn(orders, orderId)) return { notFound: true };
          const order = orders[orderId];
          if (order.claimTokenHash && sha256Hex(claimToken.trim()) !== order.claimTokenHash) {
            return { unauthorized: true };
          }
          const now = Date.now();
          if (order.status === 'pending' && order.expiresAt && now > order.expiresAt) {
            order.status = 'expired';
            writeJsonAtomic(ordersPath, state);
          }
          return {
            order: { ...order },
            usedTxIds: { ...(state.usedTxIds || {}) }
          };
        });
      } catch (err) {
        console.error('Order read error:', err.message);
        return res.status(500).json({ error: 'Order store unavailable' });
      }

      if (snapshot.notFound) return res.status(404).json({ error: 'Order not found' });
      if (snapshot.unauthorized) return res.status(403).json({ error: 'Invalid claim token' });

      const { order, usedTxIds } = snapshot;
      if (order.status === 'paid') {
        return res.json({
          status: 'paid',
          apiKey: null,
          claimed: Boolean(order.claimedAt),
          plan: order.plan,
          txid: order.txid || null
        });
      }
      if (order.status === 'expired') {
        return res.json({ status: 'expired', apiKey: null, plan: order.plan });
      }

      let match;
      try {
        match = await findMatchingBtcTx({
          address: order.btcAddress,
          expectedSats: order.expectedSats,
          orderCreatedAt: order.createdAt,
          usedTxIds,
          apiBase: btcApiBase,
          minConfirmations,
          fetchImpl
        });
      } catch (err) {
        console.error('BTC explorer check error:', err.message);
        return res.status(502).json({
          status: order.status,
          plan: order.plan,
          error: 'Could not query BTC blockchain yet'
        });
      }

      if (!match) {
        return res.json({ status: 'pending', apiKey: null, plan: order.plan });
      }

      try {
        const activation = await withFileLock(ordersPath, async () => {
          const state = readJsonStrict(ordersPath, () => ({ orders: {}, usedTxIds: {} }));
          state.usedTxIds = state.usedTxIds || {};
          const liveOrder = state.orders && state.orders[orderId];
          if (!liveOrder || liveOrder.status !== 'pending') {
            return { alreadyProcessed: true, status: liveOrder ? liveOrder.status : 'unknown' };
          }
          const now = Date.now();
          if (liveOrder.expiresAt && now > liveOrder.expiresAt) {
            liveOrder.status = 'expired';
            writeJsonAtomic(ordersPath, state);
            return { expired: true, plan: liveOrder.plan };
          }
          if (Object.hasOwn(state.usedTxIds, match.txid)) {
            return { txAlreadyUsed: true };
          }

          const planSpec = PLANS[liveOrder.plan] || PLANS.pro;
          const apiKey = generateApiKey();

          await withFileLock(apiKeysPath, () => {
            const keys = readJsonStrict(apiKeysPath, () => ({}));
            keys[hashApiKey(apiKey)] = {
              plan: liveOrder.plan,
              rateLimit: planSpec.rateLimit,
              requestsLimit: planSpec.requests,
              requestsUsed: 0,
              createdAt: now,
              expiresAt: now + 30 * 24 * 60 * 60 * 1000,
              orderId: liveOrder.id
            };
            writeJsonAtomic(apiKeysPath, keys);
          });

          liveOrder.status = 'paid';
          liveOrder.txid = match.txid;
          liveOrder.receivedSats = match.receivedSats;
          liveOrder.paidAt = now;
          liveOrder.claimedAt = now;
          state.usedTxIds[match.txid] = liveOrder.id;
          writeJsonAtomic(ordersPath, state);

          return { apiKey, plan: liveOrder.plan, txid: match.txid };
        });

        if (activation.expired) {
          return res.json({ status: 'expired', apiKey: null, plan: activation.plan });
        }
        if (activation.txAlreadyUsed) {
          return res.json({ status: 'pending', apiKey: null, plan: order.plan });
        }
        if (activation.alreadyProcessed) {
          return res.json({ status: activation.status, apiKey: null, plan: order.plan });
        }

        return res.json({
          status: 'paid',
          apiKey: activation.apiKey,
          plan: activation.plan,
          txid: activation.txid
        });
      } catch (err) {
        console.error('Order activation error:', err.message);
        return res.status(500).json({ error: 'Failed to activate API key' });
      }
    });
  });

  return router;
}

module.exports = {
  createPaymentRouter,
  findMatchingBtcTx,
  nextUniqueSats,
  PLANS,
  generateApiKey
};
