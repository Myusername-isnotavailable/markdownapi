'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const monitor = require('../scripts/vps-monitor');

test('monitor sends API down/recovery alerts with cooldown and notifies new BTC/x402 payments once', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-mon-'));
  const statePath = path.join(dataDir, 'monitor-state.json');
  const envFile = path.join(dataDir, 'tg.env');
  fs.writeFileSync(envFile, 'TELEGRAM_BOT_TOKEN="123:test"\nALLOWED_USER_IDS=bad_chat,99999\n');

  let apiUp = false;
  const sentMessages = [];
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/api/status')) {
      return apiUp
        ? new Response(JSON.stringify({ status: 'ok', version: '1.1.0' }), { status: 200 })
        : new Response('Service Unavailable', { status: 503 });
    }
    if (String(url).includes('api.telegram.org')) {
      const body = JSON.parse(init.body);
      if (body.chat_id === 'bad_chat') {
        return new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }), { status: 400 });
      }
      sentMessages.push(body);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  // 1. API down triggers alert
  const r1 = await monitor.runMonitor({ dataDir, statePath, telegramEnvFile: envFile, now: 1_000_000, fetchImpl });
  assert.equal(r1.status.healthy, false);
  assert.deepEqual(r1.alertsSent, ['api_down']);

  // 2. Repeated check within 30 min does not spam
  const r2 = await monitor.runMonitor({ dataDir, statePath, telegramEnvFile: envFile, now: 1_060_000, fetchImpl });
  assert.deepEqual(r2.alertsSent, []);

  // 3. API recovers + new BTC paid order & x402 receipt arrive (matching real store schemas)
  apiUp = true;
  fs.writeFileSync(path.join(dataDir, 'orders.json'), JSON.stringify({
    orders: {
      ord1: { status: 'pending', expectedSats: 15000 },
      ord2: { status: 'paid', plan: 'pro', expectedSats: 15001, txid: 'abcdef1234567890' }
    },
    usedTxIds: { abcdef1234567890: 'ord2' }
  }));
  fs.writeFileSync(path.join(dataDir, 'x402-receipts.json'), JSON.stringify({
    '0xdeadbeef1234567890': { amountMicroUsdc: '10000', url: 'https://example.com' }
  }));

  const r3 = await monitor.runMonitor({ dataDir, statePath, telegramEnvFile: envFile, now: 1_120_000, fetchImpl });
  assert.equal(r3.status.healthy, true);
  assert.deepEqual(r3.alertsSent, ['api_recovered', 'btc:ord2', 'x402:0xdeadbeef1234567890']);
  assert.match(sentMessages[2].text, /tx=abcdef123456/);
  assert.match(sentMessages[3].text, /amount=0\.01 USDC/);

  // 4. Subsequent check does not re-notify same payments
  const r4 = await monitor.runMonitor({ dataDir, statePath, telegramEnvFile: envFile, now: 1_180_000, fetchImpl });
  assert.deepEqual(r4.alertsSent, []);
  assert.equal(sentMessages.length, 4);
  assert.equal(sentMessages[0].chat_id, '99999');
});
