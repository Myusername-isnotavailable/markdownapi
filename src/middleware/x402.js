'use strict';

const path = require('node:path');
const { readJsonStrict, writeJsonAtomic, withFileLock, withKeyLock, assertTrustedEndpointUrl, readBoundedJson } = require('../lib/store');

const BASE_USDC_CONTRACT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const BASE_USDC_CHECKSUM = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const BASE_CAIP2_NETWORK = 'eip155:8453';
const TRANSFER_EVENT_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const BASE_MAINNET_CHAIN_ID = '0x2105';
const DEFAULT_RPC_URL = process.env.BASE_RPC_URL || 'https://mainnet.base.org';
const DEFAULT_PRICE_USDC = process.env.X402_PRICE_USDC || '0.01';
const DEFAULT_MIN_CONFIRMATIONS = Number.parseInt(process.env.X402_MIN_CONFIRMATIONS || '2', 10);
const DEFAULT_MAX_TX_AGE_SEC = Number.parseInt(process.env.X402_MAX_TX_AGE_SEC || '3600', 10);
const MAX_FUTURE_CLOCK_SKEW_SEC = 120;
const RPC_CHAIN_CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_TX_CACHE_TTL_MS = 5000;
const MAX_NEGATIVE_TX_CACHE = 500;
const DEFAULT_RECEIPTS_PATH = process.env.X402_RECEIPTS_PATH || path.join(__dirname, '..', '..', 'data', 'x402-receipts.json');
const liveChainIdCache = new Map();

function buildPaymentRequiredHeader({ amountMicroUsdc, payTo }) {
  const payload = {
    x402Version: 2,
    accepts: [
      {
        scheme: 'exact',
        network: BASE_CAIP2_NETWORK,
        asset: BASE_USDC_CHECKSUM,
        amount: String(amountMicroUsdc),
        payTo
      }
    ]
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function toMicroUsdc(decimalString) {
  const s = String(decimalString ?? '').trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(s)) {
    throw new Error(`Invalid USDC decimal amount: ${decimalString}`);
  }
  const [whole, frac = ''] = s.split('.');
  const padded = (frac + '000000').slice(0, 6);
  const micro = BigInt(whole) * 1_000_000n + BigInt(padded);
  if (micro <= 0n) {
    throw new Error('USDC price must be greater than 0');
  }
  return micro;
}

function padTopicAddress(address) {
  const clean = String(address || '').toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(clean)) return '';
  return '0x' + clean.padStart(64, '0');
}

function parsePaymentHeader(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
    return { txHash: trimmed.toLowerCase() };
  }
  try {
    const decoded = JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'));
    if (decoded && typeof decoded.txHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(decoded.txHash.trim())) {
      return { txHash: decoded.txHash.trim().toLowerCase() };
    }
  } catch {
    return null;
  }
  return null;
}

async function rpcCall(rpcUrl, method, params, fetchImpl) {
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  if (!res.ok) {
    throw new Error(`Base RPC HTTP ${res.status}`);
  }
  const payload = await readBoundedJson(res, 262_144);
  if (payload && payload.error) {
    throw new Error(`Base RPC error: ${payload.error.message || 'unknown'}`);
  }
  return payload ? payload.result : null;
}

function validateMinConfirmations(value, fallback = 2) {
  if (value === undefined) {
    if (!Number.isInteger(fallback) || fallback < 1) {
      throw new Error('X402_MIN_CONFIRMATIONS must be an integer >= 1');
    }
    return fallback;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error('x402 minConfirmations must be an integer >= 1');
  }
  return value;
}

async function verifyBaseUsdcTx({
  txHash,
  walletAddress,
  minMicroUsdc,
  rpcUrl = DEFAULT_RPC_URL,
  expectedChainId = BASE_MAINNET_CHAIN_ID,
  minConfirmations = DEFAULT_MIN_CONFIRMATIONS,
  maxTxAgeSec = DEFAULT_MAX_TX_AGE_SEC,
  nowMs = Date.now(),
  fetchImpl = global.fetch
}) {
  const safeRpcUrl = assertTrustedEndpointUrl(rpcUrl, 'rpcUrl');
  const requiredConfirmations = validateMinConfirmations(minConfirmations);

  const expectedToTopic = padTopicAddress(walletAddress);
  if (!expectedToTopic) {
    return { valid: false, reason: 'Server x402 wallet not configured' };
  }

  if (expectedChainId) {
    const cacheKey = `${safeRpcUrl}::${expectedChainId.toLowerCase()}`;
    const cached = fetchImpl === global.fetch ? liveChainIdCache.get(cacheKey) : null;
    if (!cached || Date.now() >= cached.expiresAt) {
      const chainId = await rpcCall(safeRpcUrl, 'eth_chainId', [], fetchImpl);
      if (String(chainId || '').toLowerCase() !== expectedChainId.toLowerCase()) {
        return { valid: false, reason: 'RPC endpoint is not on expected Base chain' };
      }
      if (fetchImpl === global.fetch) {
        liveChainIdCache.set(cacheKey, { expiresAt: Date.now() + RPC_CHAIN_CACHE_TTL_MS });
      }
    }
  }

  const receipt = await rpcCall(safeRpcUrl, 'eth_getTransactionReceipt', [txHash], fetchImpl);
  if (!receipt) {
    return { valid: false, reason: 'Transaction receipt not found yet on Base' };
  }
  if (receipt.status !== '0x1') {
    return { valid: false, reason: 'Transaction failed on-chain' };
  }

  const latestHex = await rpcCall(safeRpcUrl, 'eth_blockNumber', [], fetchImpl);
  if (typeof latestHex !== 'string' || typeof receipt.blockNumber !== 'string') {
    return { valid: false, reason: 'Unable to confirm block depth' };
  }
  const confs = (BigInt(latestHex) - BigInt(receipt.blockNumber)) + 1n;
  if (confs < BigInt(requiredConfirmations)) {
    return { valid: false, reason: `Awaiting ${requiredConfirmations} confirmations` };
  }

  let blockTimestamp = null;
  if (maxTxAgeSec > 0) {
    if (typeof receipt.blockNumber !== 'string') {
      return { valid: false, reason: 'Transaction block number missing for freshness check' };
    }
    const block = await rpcCall(safeRpcUrl, 'eth_getBlockByNumber', [receipt.blockNumber, false], fetchImpl);
    if (!block || typeof block.timestamp !== 'string') {
      return { valid: false, reason: 'Unable to verify payment transaction timestamp' };
    }
    blockTimestamp = Number(BigInt(block.timestamp));
    const nowSec = Math.floor(nowMs / 1000);
    if (blockTimestamp > nowSec + MAX_FUTURE_CLOCK_SKEW_SEC) {
      return { valid: false, reason: 'Transaction block timestamp is in the future' };
    }
    if ((nowSec - blockTimestamp) > maxTxAgeSec) {
      return { valid: false, reason: `Payment transaction expired (older than ${maxTxAgeSec}s freshness window)` };
    }
  }

  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  for (const log of logs) {
    const addr = String(log.address || '').toLowerCase();
    const topics = Array.isArray(log.topics) ? log.topics.map((t) => String(t).toLowerCase()) : [];
    if (addr !== BASE_USDC_CONTRACT) continue;
    if (topics.length !== 3 || topics[0] !== TRANSFER_EVENT_TOPIC) continue;
    if (topics[2] !== expectedToTopic) continue;
    if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) continue;
    const transferred = BigInt(log.data);
    if (transferred >= minMicroUsdc) {
      return {
        valid: true,
        amountMicroUsdc: transferred.toString(),
        txHash,
        blockNumber: receipt.blockNumber || null,
        blockTimestamp
      };
    }
  }

  return { valid: false, reason: 'No matching USDC transfer to configured wallet found in transaction' };
}

function createX402Middleware(options = {}) {
  const walletAddress = (options.walletAddress ?? process.env.X402_WALLET_ADDRESS ?? '').trim();
  const priceUsdc = String(options.priceUsdc ?? DEFAULT_PRICE_USDC);
  const minMicroUsdc = toMicroUsdc(priceUsdc);
  const receiptsPath = options.receiptsPath || DEFAULT_RECEIPTS_PATH;
  const rpcUrl = assertTrustedEndpointUrl(options.rpcUrl || DEFAULT_RPC_URL, 'rpcUrl');
  const expectedChainId = options.expectedChainId === undefined ? BASE_MAINNET_CHAIN_ID : options.expectedChainId;
  if (expectedChainId !== null && (typeof expectedChainId !== 'string' || !/^0x[0-9a-f]+$/i.test(expectedChainId))) {
    throw new Error('x402 expectedChainId must be a hex chain ID (e.g. 0x2105)');
  }
  const minConfirmations = validateMinConfirmations(options.minConfirmations, DEFAULT_MIN_CONFIRMATIONS);
  const maxTxAgeSec = Number.isInteger(options.maxTxAgeSec) && options.maxTxAgeSec >= 0
    ? options.maxTxAgeSec
    : (Number.isInteger(DEFAULT_MAX_TX_AGE_SEC) && DEFAULT_MAX_TX_AGE_SEC >= 0 ? DEFAULT_MAX_TX_AGE_SEC : 3600);
  const fetchImpl = options.fetchImpl || global.fetch;
  const negativeTxCache = new Map();
  const paymentRequiredHeader = walletAddress
    ? buildPaymentRequiredHeader({ amountMicroUsdc: minMicroUsdc, payTo: walletAddress })
    : '';

  return async function x402Gate(req, res, next) {
    if (!walletAddress) {
      return res.status(503).json({ error: 'x402 payment endpoint is not configured yet (missing X402_WALLET_ADDRESS)' });
    }

    const header = req.headers['x-pay'] || req.headers['x-payment'];
    if (!header) {
      res.setHeader('PAYMENT-REQUIRED', paymentRequiredHeader);
      res.setHeader('X-402-Version', '1');
      res.setHeader('X-402-Price', priceUsdc);
      res.setHeader('X-402-Currency', 'USDC');
      res.setHeader('X-402-Network', 'base');
      res.setHeader('X-402-Wallet', walletAddress);
      res.setHeader('X-402-Min-Confirmations', String(minConfirmations));
      res.setHeader('X-402-Max-Age', String(maxTxAgeSec));
      return res.status(402).json({
        error: 'Payment required',
        version: '1',
        price: priceUsdc,
        currency: 'USDC',
        network: 'base',
        tokenContract: BASE_USDC_CONTRACT,
        wallet: walletAddress,
        minConfirmations,
        maxTxAgeSeconds: maxTxAgeSec,
        instructions: `Send fresh Base USDC transfer (within ${maxTxAgeSec}s, single-use per txHash) to wallet and retry with X-Pay: <base64({txHash}) or 0x-txHash>`
      });
    }

    const parsed = parsePaymentHeader(header);
    if (!parsed) {
      return res.status(402).json({ error: 'Invalid X-Pay header format. Expected 0x txHash or base64 JSON { txHash }.' });
    }

    return withKeyLock(`x402:${parsed.txHash}`, async () => {
      try {
        const alreadyUsed = await withFileLock(receiptsPath, () => {
          const used = readJsonStrict(receiptsPath, () => ({}));
          return Object.hasOwn(used, parsed.txHash);
        });
        if (alreadyUsed) {
          return res.status(402).json({ error: 'Payment transaction already redeemed (anti-replay)' });
        }

        const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
        const negCached = negativeTxCache.get(parsed.txHash);
        if (negCached && Date.now() < negCached.expiresAt) {
          return res.status(402).json({ error: 'Payment verification failed', reason: negCached.reason });
        }

        const check = await verifyBaseUsdcTx({
          txHash: parsed.txHash,
          walletAddress,
          minMicroUsdc,
          rpcUrl,
          expectedChainId,
          minConfirmations,
          maxTxAgeSec,
          nowMs,
          fetchImpl
        });
        if (!check.valid) {
          if (negativeTxCache.size >= MAX_NEGATIVE_TX_CACHE) {
            const firstKey = negativeTxCache.keys().next().value;
            if (firstKey !== undefined) negativeTxCache.delete(firstKey);
          }
          negativeTxCache.set(parsed.txHash, {
            reason: check.reason,
            expiresAt: Date.now() + NEGATIVE_TX_CACHE_TTL_MS
          });
          return res.status(402).json({ error: 'Payment verification failed', reason: check.reason });
        }

        await withFileLock(receiptsPath, () => {
          const used = readJsonStrict(receiptsPath, () => ({}));
          if (Object.hasOwn(used, parsed.txHash)) {
            const err = new Error('REPLAY');
            err.isReplay = true;
            throw err;
          }
          used[parsed.txHash] = {
            redeemedAt: new Date().toISOString(),
            amountMicroUsdc: check.amountMicroUsdc,
            blockNumber: check.blockNumber,
            url: typeof req.query.url === 'string' ? req.query.url.slice(0, 512) : ''
          };
          writeJsonAtomic(receiptsPath, used);
        });

        req.x402Payment = check;
        return next();
      } catch (err) {
        if (err && err.isReplay) {
          return res.status(402).json({ error: 'Payment transaction already redeemed (anti-replay)' });
        }
        console.error('x402 verification error:', err.message);
        return res.status(502).json({ error: 'Failed to verify Base payment on-chain' });
      }
    });
  };
}

module.exports = {
  createX402Middleware,
  verifyBaseUsdcTx,
  parsePaymentHeader,
  toMicroUsdc,
  buildPaymentRequiredHeader
};
