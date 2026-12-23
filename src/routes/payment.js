'use strict';

const express = require('express');
const path = require('node:path');
const crypto = require('node:crypto');
const { readJsonSafe, writeJsonAtomic } = require('../lib/store');

const DEFAULT_BTC_ADDRESS = (process.env.BTC_ADDRESS || '').trim();
const DEFAULT_API_KEYS_PATH = process.env.API_KEYS_PATH || path.join(__dirname, '..', '..', 'data', 'api-keys.json');
const DEFAULT_ORDERS_PATH = process.env.ORDERS_PATH || path.join(__dirname, '..', '..', 'data', 'orders.json');
const DEFAULT_BTC_API_BASE = (process.env.BTC_API_BASE || 'https://mempool.space/api').replace(/\/+$/, '');
const MIN_CONFIRMATIONS = Number.parseInt(process.env.BTC_MIN_CONFIRMATIONS || '1', 10);

const PLANS = {
  pro: { price: 0.00015, priceSats: 15000, requests: 10000, rateLimit: 100, label: 'Pro' },
  business: { price: 0.00048, priceSats: 48000, requests: 100000, rateLimit: 500, label: 'Business' }
};

function generateApiKey() {
  return 'md_' + crypto.randomBytes(24).toString('hex');
}

function nextUniqueSats(baseSats, existingOrders) {
  const activePending = new Set(
    Object.values(existingOrders || {})
      .filter((o) => o && o.status === 'pending' && Number.isFinite(o.expectedSats))
      .map((o) => o.expectedSats)
  );
  let candidate = baseSats;
  while (activePending.has(candidate)) {
    candidate += 1;
  }
  return candidate;
}

async function findMatchingBtcTx({ address, expectedSats, usedTxIds, apiBase = DEFAULT_BTC_API_BASE, minConfirmations = MIN_CONFIRMATIONS, fetchImpl = global.fetch }) {
  const res = await fetchImpl(`${apiBase}/address/${encodeURIComponent(address)}/txs`, {
    headers: { 'User-Agent': 'MarkdownAPI/1.1' }
  });
  if (!res.ok) {
    throw new Error(`BTC explorer returned HTTP ${res.status}`);
  }
  const txs = await res.json();
  if (!Array.isArray(txs)) return null;

  let tipHeight = null;
  if (minConfirmations > 1) {
    const tipRes = await fetchImpl(`${apiBase}/blocks/tip/height`);
    if (tipRes.ok) {
      tipHeight = Number.parseInt(await tipRes.text(), 10);
    }
  }

  for (const tx of txs) {
    if (!tx || !tx.txid || usedTxIds[tx.txid]) continue;
    const confirmed = Boolean(tx.status && tx.status.confirmed);
    if (minConfirmations > 0 && !confirmed) continue;
    if (minConfirmations > 1 && tipHeight !== null && tx.status && Number.isFinite(tx.status.block_height)) {
      const confs = tipHeight - tx.status.block_height + 1;
      if (confs < minConfirmations) continue;
    }

    const vouts = Array.isArray(tx.vout) ? tx.vout : [];
    const receivedSats = vouts
      .filter((v) => v && v.scriptpubkey_address === address)
      .reduce((sum, v) => sum + Number(v.value || 0), 0);

    if (receivedSats >= expectedSats) {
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
  const btcApiBase = options.btcApiBase || DEFAULT_BTC_API_BASE;
  const minConfirmations = options.minConfirmations ?? MIN_CONFIRMATIONS;
  const fetchImpl = options.fetchImpl || global.fetch;

  router.post('/create-order', (req, res) => {
    if (!btcAddress) {
      return res.status(503).json({ error: 'BTC checkout is not configured yet (missing BTC_ADDRESS)' });
    }

    const { plan } = req.body || {};
    if (!plan || !PLANS[plan]) {
      return res.status(400).json({ error: 'Invalid plan. Choose: pro, business' });
    }

    const state = readJsonSafe(ordersPath, { orders: {}, usedTxIds: {} });
    const orders = state.orders || (state.orders = {});
    state.usedTxIds = state.usedTxIds || {};

    const expectedSats = nextUniqueSats(PLANS[plan].priceSats, orders);
    const priceBtc = Number((expectedSats / 100_000_000).toFixed(8));
    const orderId = crypto.randomBytes(8).toString('hex');

    const order = {
      id: orderId,
      plan,
      priceBtc,
      expectedSats,
      btcAddress,
      status: 'pending',
      createdAt: Date.now()
    };

    orders[orderId] = order;
    writeJsonAtomic(ordersPath, state);

    return res.json({
      orderId,
      plan: PLANS[plan].label,
      priceBtc,
      expectedSats,
      btcAddress,
      status: 'pending',
      instructions: `Send at least ${priceBtc} BTC (${expectedSats} sats) to ${btcAddress}, then poll GET /api/payment/check-order/${orderId} for automatic activation.`
    });
  });

  router.get('/check-order/:orderId', async (req, res) => {
    const state = readJsonSafe(ordersPath, { orders: {}, usedTxIds: {} });
    const orders = state.orders || {};
    state.usedTxIds = state.usedTxIds || {};
    const order = orders[req.params.orderId];

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status === 'paid' && order.apiKey) {
      return res.json({
        status: order.status,
        apiKey: order.apiKey,
        plan: order.plan,
        txid: order.txid || null
      });
    }

    try {
      const match = await findMatchingBtcTx({
        address: order.btcAddress,
        expectedSats: order.expectedSats,
        usedTxIds: state.usedTxIds,
        apiBase: btcApiBase,
        minConfirmations,
        fetchImpl
      });

      if (match) {
        const planSpec = PLANS[order.plan] || PLANS.pro;
        const apiKey = generateApiKey();
        const now = Date.now();
        const keys = readJsonSafe(apiKeysPath, {});
        keys[apiKey] = {
          plan: order.plan,
          rateLimit: planSpec.rateLimit,
          requestsLimit: planSpec.requests,
          requestsUsed: 0,
          createdAt: now,
          expiresAt: now + 30 * 24 * 60 * 60 * 1000,
          orderId: order.id
        };
        writeJsonAtomic(apiKeysPath, keys);

        order.status = 'paid';
        order.apiKey = apiKey;
        order.txid = match.txid;
        order.receivedSats = match.receivedSats;
        order.paidAt = now;
        state.usedTxIds[match.txid] = order.id;
        writeJsonAtomic(ordersPath, state);
      }
    } catch (err) {
      return res.status(502).json({
        status: order.status,
        plan: order.plan,
        error: `Could not query BTC blockchain yet: ${err.message}`
      });
    }

    return res.json({
      status: order.status,
      apiKey: order.apiKey || null,
      plan: order.plan,
      txid: order.txid || null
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
