#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJsonStrict, writeJsonAtomic } = require('../src/lib/store');

const DOWN_ALERT_COOLDOWN_MS = 30 * 60 * 1000;
const DEFAULT_STATUS_URL = process.env.MONITOR_STATUS_URL || 'http://127.0.0.1:3010/api/status';
const DEFAULT_DATA_DIR = process.env.MONITOR_DATA_DIR || '/opt/apps/MarkdownAPI/data';
const DEFAULT_TELEGRAM_ENV = process.env.MONITOR_TELEGRAM_ENV || '/opt/secrets/opsinbox.env';

function parseEnvText(raw) {
  const map = Object.create(null);
  for (const line of String(raw || '').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    map[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return map;
}

function resolveTelegramConfig(env = process.env, envFile = DEFAULT_TELEGRAM_ENV) {
  const fileVars = envFile && fs.existsSync(envFile)
    ? parseEnvText(fs.readFileSync(envFile, 'utf8'))
    : Object.create(null);

  const botToken = (env.TELEGRAM_BOT_TOKEN || fileVars.TELEGRAM_BOT_TOKEN || '').trim();
  const rawIds = (env.TELEGRAM_CHAT_ID || env.ALLOWED_USER_IDS || fileVars.TELEGRAM_CHAT_ID || fileVars.ALLOWED_USER_IDS || '').trim();
  const chatIds = rawIds.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  return { botToken, chatIds, chatId: chatIds[0] || '' };
}

async function checkApiStatus(statusUrl, fetchImpl = global.fetch) {
  try {
    const res = await fetchImpl(statusUrl, {
      signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': 'MarkdownAPI-Monitor/1.0' }
    });
    if (!res.ok) {
      return { healthy: false, reason: `HTTP ${res.status}` };
    }
    const payload = await res.json().catch(() => null);
    if (!payload || payload.status !== 'ok') {
      return { healthy: false, reason: 'Unexpected /api/status payload' };
    }
    return { healthy: true, version: payload.version || 'unknown' };
  } catch (err) {
    return { healthy: false, reason: err.message || 'request failed' };
  }
}

function safeReadStore(filePath) {
  try {
    return { ok: true, data: readJsonStrict(filePath, () => Object.create(null)) };
  } catch (err) {
    return { ok: false, error: err.message || 'invalid JSON', data: Object.create(null) };
  }
}

function collectNewPayments(dataDir, state) {
  const notifiedOrders = new Set(Array.isArray(state.notifiedOrders) ? state.notifiedOrders : []);
  const notifiedX402 = new Set(Array.isArray(state.notifiedX402) ? state.notifiedX402 : []);
  const events = [];

  const ordersRes = safeReadStore(path.join(dataDir, 'orders.json'));
  if (ordersRes.ok) {
    const ordersMap = ordersRes.data && typeof ordersRes.data.orders === 'object' && ordersRes.data.orders !== null
      ? ordersRes.data.orders
      : ordersRes.data;
    for (const [orderId, order] of Object.entries(ordersMap || {})) {
      if (!order || order.status !== 'paid' || notifiedOrders.has(orderId)) continue;
      const shortTx = typeof order.txid === 'string' ? order.txid.slice(0, 12) : 'n/a';
      events.push({
        kind: 'btc',
        id: orderId,
        message: `[MarkdownAPI] BTC payment confirmed: order=${orderId}, plan=${order.plan || 'pro'}, sats=${order.expectedSats || '?'}, tx=${shortTx}`
      });
    }
  }

  const x402Res = safeReadStore(path.join(dataDir, 'x402-receipts.json'));
  if (x402Res.ok) {
    for (const [txHash, receipt] of Object.entries(x402Res.data || {})) {
      if (!receipt || notifiedX402.has(txHash)) continue;
      const rawMicro = receipt.amountMicroUsdc ?? receipt.microUsdc;
      const usdc = rawMicro ? (Number(rawMicro) / 1_000_000).toFixed(4).replace(/0+$/, '').replace(/\.$/, '') : '?';
      events.push({
        kind: 'x402',
        id: txHash,
        message: `[MarkdownAPI] x402 Base USDC payment: amount=${usdc} USDC, tx=${txHash.slice(0, 14)}...`
      });
    }
  }

  return {
    events,
    corruptFiles: [
      !ordersRes.ok ? 'orders.json' : null,
      !x402Res.ok ? 'x402-receipts.json' : null
    ].filter(Boolean)
  };
}

async function sendTelegramAlert(botToken, chatIdOrList, text, fetchImpl = global.fetch) {
  const candidates = Array.isArray(chatIdOrList)
    ? chatIdOrList.filter(Boolean)
    : (chatIdOrList ? [chatIdOrList] : []);
  if (!botToken || candidates.length === 0) {
    return { ok: false, skipped: true, reason: 'Telegram credentials not configured' };
  }
  let lastReason = 'Telegram request failed';
  for (const chatId of candidates) {
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true
        })
      });
      if (!res.ok) {
        lastReason = `Telegram HTTP ${res.status}`;
        continue;
      }
      const payload = await res.json().catch(() => null);
      if (!payload || !payload.ok) {
        lastReason = (payload && payload.description) || 'Telegram API error';
        continue;
      }
      return { ok: true };
    } catch (err) {
      lastReason = err.message || 'Telegram request failed';
    }
  }
  return { ok: false, reason: lastReason };
}

async function runMonitor(options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const statusUrl = options.statusUrl || DEFAULT_STATUS_URL;
  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const statePath = options.statePath || path.join(dataDir, 'monitor-state.json');
  const fetchImpl = options.fetchImpl || global.fetch;
  const telegram = options.telegram || resolveTelegramConfig(options.env, options.telegramEnvFile);

  const prevState = safeReadStore(statePath).data;
  const nextState = {
    lastHealthy: prevState.lastHealthy !== false,
    lastDownAlertAt: Number.isFinite(prevState.lastDownAlertAt) ? prevState.lastDownAlertAt : 0,
    notifiedOrders: Array.isArray(prevState.notifiedOrders) ? [...prevState.notifiedOrders] : [],
    notifiedX402: Array.isArray(prevState.notifiedX402) ? [...prevState.notifiedX402] : [],
    corruptAlerted: Array.isArray(prevState.corruptAlerted) ? [...prevState.corruptAlerted] : [],
    lastCheckedAt: new Date(now).toISOString()
  };

  const alertsSent = [];
  const chatTargets = telegram.chatIds && telegram.chatIds.length ? telegram.chatIds : telegram.chatId;
  const status = await checkApiStatus(statusUrl, fetchImpl);

  if (!status.healthy) {
    const due = !prevState.lastDownAlertAt || (now - prevState.lastDownAlertAt) >= DOWN_ALERT_COOLDOWN_MS;
    if (due) {
      const sent = await sendTelegramAlert(
        telegram.botToken,
        chatTargets,
        `[MarkdownAPI] API DOWN (${status.reason}) at ${nextState.lastCheckedAt}`,
        fetchImpl
      );
      if (sent.ok) {
        nextState.lastDownAlertAt = now;
        alertsSent.push('api_down');
      }
    }
    nextState.lastHealthy = false;
  } else {
    if (prevState.lastHealthy === false) {
      const sent = await sendTelegramAlert(
        telegram.botToken,
        chatTargets,
        `[MarkdownAPI] API RECOVERED (v${status.version}) at ${nextState.lastCheckedAt}`,
        fetchImpl
      );
      if (sent.ok) alertsSent.push('api_recovered');
    }
    nextState.lastHealthy = true;
    nextState.lastDownAlertAt = 0;
  }

  const { events, corruptFiles } = collectNewPayments(dataDir, nextState);
  for (const ev of events) {
    const sent = await sendTelegramAlert(telegram.botToken, chatTargets, ev.message, fetchImpl);
    if (sent.ok) {
      if (ev.kind === 'btc') nextState.notifiedOrders.push(ev.id);
      if (ev.kind === 'x402') nextState.notifiedX402.push(ev.id);
      alertsSent.push(`${ev.kind}:${ev.id}`);
    }
  }

  for (const fileName of corruptFiles) {
    if (!nextState.corruptAlerted.includes(fileName)) {
      const sent = await sendTelegramAlert(
        telegram.botToken,
        chatTargets,
        `[MarkdownAPI] Corrupt store JSON detected: ${fileName}`,
        fetchImpl
      );
      if (sent.ok) {
        nextState.corruptAlerted.push(fileName);
        alertsSent.push(`corrupt:${fileName}`);
      }
    }
  }

  writeJsonAtomic(statePath, nextState);
  return { status, alertsSent, statePath };
}

if (require.main === module) {
  runMonitor().then(
    ({ status, alertsSent }) => {
      console.log(`status=${status.healthy ? 'ok' : 'down'} alerts=${alertsSent.length}`);
      if (!status.healthy) process.exitCode = 1;
    },
    (err) => {
      console.error('Monitor execution error:', err.message);
      process.exitCode = 1;
    }
  );
}

module.exports = {
  DOWN_ALERT_COOLDOWN_MS,
  checkApiStatus,
  collectNewPayments,
  parseEnvText,
  resolveTelegramConfig,
  runMonitor,
  sendTelegramAlert
};
