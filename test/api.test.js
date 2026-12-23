'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createApp } = require('../src/index');

const articleHtml = fs.readFileSync(path.join(__dirname, 'fixtures', 'article.html'), 'utf8');

async function withServer(options, fn) {
  const app = createApp({ disableLogging: true, ...options });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /api/markdown blocks SSRF targets and converts public fixture', async () => {
  const fetchImpl = async () => new Response(articleHtml, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-ssrf-'));

  await withServer({
    fetchImpl,
    apiKeysPath: path.join(tmpDir, 'keys.json'),
    ordersPath: path.join(tmpDir, 'orders.json')
  }, async (baseUrl) => {
    const ssrf1 = await fetch(`${baseUrl}/api/markdown?url=http://127.0.0.1:3000/secret`);
    assert.equal(ssrf1.status, 403);

    const ssrf2 = await fetch(`${baseUrl}/api/markdown?url=http://169.254.169.254/latest/meta-data`);
    assert.equal(ssrf2.status, 403);

    const ssrf3 = await fetch(`${baseUrl}/api/markdown?url=http://[::1]/admin`);
    assert.equal(ssrf3.status, 403);

    const okRes = await fetch(`${baseUrl}/api/markdown?url=https://example.com/articles/readable`);
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.title, 'Readable Test Article');
    assert.match(body.markdown, /\*\*useful detail\*\*/);
  });
});

test('API key middleware enforces monthly quota and rejects invalid keys', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-auth-'));
  const apiKeysPath = path.join(tmpDir, 'keys.json');
  fs.writeFileSync(apiKeysPath, JSON.stringify({
    md_test_key: {
      plan: 'pro',
      rateLimit: 100,
      requestsLimit: 1,
      requestsUsed: 0,
      expiresAt: Date.now() + 60_000
    }
  }));

  const fetchImpl = async () => new Response(articleHtml, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });

  await withServer({
    fetchImpl,
    apiKeysPath,
    ordersPath: path.join(tmpDir, 'orders.json')
  }, async (baseUrl) => {
    const bad = await fetch(`${baseUrl}/api/markdown?url=https://example.com`, {
      headers: { 'x-api-key': 'md_wrong' }
    });
    assert.equal(bad.status, 403);

    const first = await fetch(`${baseUrl}/api/markdown?url=https://example.com`, {
      headers: { 'x-api-key': 'md_test_key' }
    });
    assert.equal(first.status, 200);

    const second = await fetch(`${baseUrl}/api/markdown?url=https://example.com`, {
      headers: { 'x-api-key': 'md_test_key' }
    });
    assert.equal(second.status, 429);
  });
});

test('BTC order creation and blockchain verification issue API key once and block replay', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-btc-'));
  const apiKeysPath = path.join(tmpDir, 'keys.json');
  const ordersPath = path.join(tmpDir, 'orders.json');
  const btcAddress = '1TestBtcAddress111111111111111111';

  const fetchImpl = async (url) => {
    if (String(url).includes('/txs')) {
      return new Response(JSON.stringify([
        {
          txid: 'abc123txid',
          status: { confirmed: true, block_height: 850000 },
          vout: [{ scriptpubkey_address: btcAddress, value: 15000 }]
        }
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('Not found', { status: 404 });
  };

  await withServer({
    btcAddress,
    apiKeysPath,
    ordersPath,
    minConfirmations: 1,
    fetchImpl
  }, async (baseUrl) => {
    const create1 = await fetch(`${baseUrl}/api/payment/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' })
    });
    assert.equal(create1.status, 200);
    const o1 = await create1.json();
    assert.equal(o1.expectedSats, 15000);

    // Concurrent pending order gets unique satoshi amount
    const create2 = await fetch(`${baseUrl}/api/payment/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' })
    });
    const o2 = await create2.json();
    assert.equal(o2.expectedSats, 15001);

    // Verify order 1 activates API key
    const check1 = await fetch(`${baseUrl}/api/payment/check-order/${o1.orderId}`);
    assert.equal(check1.status, 200);
    const c1 = await check1.json();
    assert.equal(c1.status, 'paid');
    assert.match(c1.apiKey, /^md_/);

    // Verify order 2 does NOT reuse abc123txid
    const check2 = await fetch(`${baseUrl}/api/payment/check-order/${o2.orderId}`);
    const c2 = await check2.json();
    assert.equal(c2.status, 'pending');
    assert.equal(c2.apiKey, null);
  });
});

test('x402 endpoint requires 402 payment, verifies Base USDC Transfer log, and blocks replay', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-x402-'));
  const wallet = '0x1111111111111111111111111111111111111111';
  const txHash = '0x' + 'a'.repeat(64);

  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          status: '0x1',
          logs: [
            {
              address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
              topics: [
                '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                '0x0000000000000000000000002222222222222222222222222222222222222222',
                '0x0000000000000000000000001111111111111111111111111111111111111111'
              ],
              data: '0x2710' // 10000 microUSDC = 0.01 USDC
            }
          ]
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(articleHtml, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' }
    });
  };

  await withServer({
    fetchImpl,
    apiKeysPath: path.join(tmpDir, 'keys.json'),
    ordersPath: path.join(tmpDir, 'orders.json'),
    x402: {
      walletAddress: wallet,
      priceUsdc: '0.01',
      receiptsPath: path.join(tmpDir, 'x402.json'),
      fetchImpl
    }
  }, async (baseUrl) => {
    const unpaid = await fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`);
    assert.equal(unpaid.status, 402);
    assert.equal(unpaid.headers.get('x-402-currency'), 'USDC');

    const paid = await fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`, {
      headers: { 'x-pay': txHash }
    });
    assert.equal(paid.status, 200);
    const body = await paid.json();
    assert.equal(body.title, 'Readable Test Article');

    const replay = await fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`, {
      headers: { 'x-pay': txHash }
    });
    assert.equal(replay.status, 402);
  });
});
