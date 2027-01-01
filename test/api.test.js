'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createApp } = require('../src/index');
const { hashApiKey } = require('../src/middleware/auth');
const { toMicroUsdc } = require('../src/middleware/x402');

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

test('GET /api/markdown blocks SSRF bypass vectors, DNS rebinding, and HPP, while allowing public domains', async () => {
  const fetchImpl = async () => new Response(articleHtml, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });
  const lookupImpl = (host, opts, cb) => {
    if (host === 'rebind.evil.test') {
      return cb(null, [{ address: '127.0.0.1', family: 4 }]);
    }
    return cb(null, [{ address: '93.184.216.34', family: 4 }]);
  };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-ssrf-'));

  await withServer({
    fetchImpl,
    lookupImpl,
    apiKeysPath: path.join(tmpDir, 'keys.json'),
    ordersPath: path.join(tmpDir, 'orders.json')
  }, async (baseUrl) => {
    for (const badUrl of [
      'http://127.0.0.1:3000/secret',
      'http://localhost./secret',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.1/cgnat',
      'http://[::1]/admin',
      'http://[::ffff:127.0.0.1]/admin',
      'http://[::ffff:7f00:1]/admin',
      'http://[::ffff:0:127.0.0.1]/admin',
      'http://[64:ff9b::127.0.0.1]/admin',
      'http://rebind.evil.test/secret'
    ]) {
      const res = await fetch(`${baseUrl}/api/markdown?url=${encodeURIComponent(badUrl)}`);
      assert.equal(res.status, 403, `Expected 403 for ${badUrl}`);
    }

    // HPP array param rejected
    const hppRes = await fetch(`${baseUrl}/api/markdown?url=https://example.com&url=https://example.org`);
    assert.equal(hppRes.status, 400);

    // Unknown /api/* returns 404 JSON instead of SPA HTML
    const api404 = await fetch(`${baseUrl}/api/nonexistent`);
    assert.equal(api404.status, 404);

    // Public domain starting with hex-like label fe80.com must NOT false-positive
    const okHexDomain = await fetch(`${baseUrl}/api/markdown?url=https://fe80.com/article`);
    assert.equal(okHexDomain.status, 200);
  });
});

test('API key middleware rejects prototype properties and enforces quota atomically', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-auth-'));
  const apiKeysPath = path.join(tmpDir, 'keys.json');
  const rawKey = 'md_' + 'a'.repeat(48);
  fs.writeFileSync(apiKeysPath, JSON.stringify({
    [hashApiKey(rawKey)]: {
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
  const lookupImpl = (host, opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);

  await withServer({
    fetchImpl,
    lookupImpl,
    apiKeysPath,
    ordersPath: path.join(tmpDir, 'orders.json')
  }, async (baseUrl) => {
    for (const protoKey of ['constructor', 'toString', 'valueOf', 'md_wrong']) {
      const bad = await fetch(`${baseUrl}/api/markdown?url=https://example.com`, {
        headers: { 'x-api-key': protoKey }
      });
      assert.equal(bad.status, 403, `Expected 403 for ${protoKey}`);
    }

    // Concurrent quota race check: only 1 of 2 requests should succeed
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/markdown?url=https://example.com`, { headers: { 'x-api-key': rawKey } }),
      fetch(`${baseUrl}/api/markdown?url=https://example.com`, { headers: { 'x-api-key': rawKey } })
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 429]);
  });
});

test('BTC checkout enforces claimToken, exact satoshi match, block_time, and anti-replay', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-btc-'));
  const apiKeysPath = path.join(tmpDir, 'keys.json');
  const ordersPath = path.join(tmpDir, 'orders.json');
  const btcAddress = '1TestBtcAddress111111111111111111';

  const nowSec = Math.floor(Date.now() / 1000);
  const fetchImpl = async (url) => {
    if (String(url).includes('/txs')) {
      return new Response(JSON.stringify([
        // Historical tx before order creation must be ignored
        {
          txid: 'old_tx_before_order',
          status: { confirmed: true, block_height: 840000, block_time: nowSec - 3600 },
          vout: [{ scriptpubkey_address: btcAddress, value: 15000 }]
        },
        // Recent exact tx for order 2 (15001 sats) must NOT be hijacked by order 1 (15000 sats)
        {
          txid: 'tx_15001_sats',
          status: { confirmed: true, block_height: 850000, block_time: nowSec + 5 },
          vout: [{ scriptpubkey_address: btcAddress, value: 15001 }]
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
    const o1 = await (await fetch(`${baseUrl}/api/payment/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' })
    })).json();

    const o2 = await (await fetch(`${baseUrl}/api/payment/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' })
    })).json();

    assert.equal(o1.expectedSats, 15000);
    assert.equal(o2.expectedSats, 15001);
    assert.ok(o1.claimToken);

    // Missing or wrong claim token rejected
    const unauth = await fetch(`${baseUrl}/api/payment/check-order/${o1.orderId}`);
    assert.equal(unauth.status, 401);

    // Order 1 (15000 sats) stays pending (does not steal old tx or 15001 tx)
    const c1 = await (await fetch(`${baseUrl}/api/payment/check-order/${o1.orderId}`, {
      headers: { 'x-claim-token': o1.claimToken }
    })).json();
    assert.equal(c1.status, 'pending');

    // Order 2 (15001 sats) activates once
    const c2 = await (await fetch(`${baseUrl}/api/payment/check-order/${o2.orderId}`, {
      headers: { 'x-claim-token': o2.claimToken }
    })).json();
    assert.equal(c2.status, 'paid');
    assert.match(c2.apiKey, /^md_[0-9a-f]{48}$/);

    // Subsequent poll does not re-expose plaintext apiKey
    const c2Again = await (await fetch(`${baseUrl}/api/payment/check-order/${o2.orderId}`, {
      headers: { 'x-claim-token': o2.claimToken }
    })).json();
    assert.equal(c2Again.status, 'paid');
    assert.equal(c2Again.apiKey, null);
    assert.equal(c2Again.claimed, true);
  });
});

test('x402 validates decimals, chainId, Transfer log, and blocks concurrent replay', async () => {
  assert.throws(() => toMicroUsdc('0'), /greater than 0/);
  assert.throws(() => toMicroUsdc('-0.01'), /Invalid USDC/);
  assert.throws(() => toMicroUsdc('0.0000001'), /Invalid USDC/);
  assert.equal(toMicroUsdc('0.01'), 10000n);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-x402-'));
  const wallet = '0x1111111111111111111111111111111111111111';
  const txHash = '0x' + 'a'.repeat(64);
  const staleTxHash = '0x' + 'b'.repeat(64);
  const lowConfTxHash = '0x' + 'c'.repeat(64);
  const nowSec = Math.floor(Date.now() / 1000);

  const validTransferLog = {
    address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    topics: [
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
      '0x0000000000000000000000002222222222222222222222222222222222222222',
      '0x0000000000000000000000001111111111111111111111111111111111111111'
    ],
    data: '0x' + (10000).toString(16).padStart(64, '0')
  };

  const fetchImpl = async (url, init) => {
    if (init && init.method === 'POST') {
      const rpcReq = JSON.parse(init.body);
      if (rpcReq.method === 'eth_chainId') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x2105' }), { status: 200 });
      }
      if (rpcReq.method === 'eth_blockNumber') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x12' }), { status: 200 });
      }
      if (rpcReq.method === 'eth_getBlockByNumber') {
        const blockHex = rpcReq.params && rpcReq.params[0];
        const ts = blockHex === '0x05' ? nowSec - 7200 : nowSec - 30;
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { timestamp: '0x' + ts.toString(16) }
        }), { status: 200 });
      }
      if (rpcReq.method === 'eth_getTransactionReceipt') {
        const requestedHash = rpcReq.params && rpcReq.params[0];
        const blockNumber = requestedHash === staleTxHash
          ? '0x05'
          : (requestedHash === lowConfTxHash ? '0x12' : '0x10');
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            status: '0x1',
            blockNumber,
            logs: [validTransferLog]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response(articleHtml, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' }
    });
  };
  const lookupImpl = (host, opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);

  await withServer({
    fetchImpl,
    lookupImpl,
    apiKeysPath: path.join(tmpDir, 'keys.json'),
    ordersPath: path.join(tmpDir, 'orders.json'),
    x402: {
      walletAddress: wallet,
      priceUsdc: '0.01',
      minConfirmations: 2,
      maxTxAgeSec: 3600,
      receiptsPath: path.join(tmpDir, 'x402.json'),
      fetchImpl
    }
  }, async (baseUrl) => {
    const unpaid = await fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`);
    assert.equal(unpaid.status, 402);
    const challenge = await unpaid.json();
    assert.equal(challenge.minConfirmations, 2);
    assert.equal(challenge.maxTxAgeSeconds, 3600);

    const lowConf = await fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`, {
      headers: { 'x-pay': lowConfTxHash }
    });
    assert.equal(lowConf.status, 402);
    assert.match((await lowConf.json()).reason, /Awaiting 2 confirmations/);

    const stale = await fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`, {
      headers: { 'x-pay': staleTxHash }
    });
    assert.equal(stale.status, 402);
    assert.match((await stale.json()).reason, /expired/i);

    // Concurrent replay with same txHash: only 1 succeeds
    const [p1, p2] = await Promise.all([
      fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`, { headers: { 'x-pay': txHash } }),
      fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`, { headers: { 'x-pay': txHash } })
    ]);
    assert.deepEqual([p1.status, p2.status].sort(), [200, 402]);
  });
});

test('BTC checkout rejects order activation if expiresAt elapses mid-flight before lock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-btc-exp-'));
  const apiKeysPath = path.join(tmpDir, 'keys.json');
  const ordersPath = path.join(tmpDir, 'orders.json');
  const btcAddress = '1TestBtcAddress222222222222222222';
  const nowSec = Math.floor(Date.now() / 1000);
  let forceExpireRef = null;

  const fetchImpl = async (url) => {
    if (String(url).includes('/txs')) {
      // Simulate expiration happening while blockchain query was in flight
      if (forceExpireRef) forceExpireRef();
      return new Response(JSON.stringify([
        {
          txid: 'tx_after_expiry',
          status: { confirmed: true, block_height: 850000, block_time: nowSec + 10 },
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
    const order = await (await fetch(`${baseUrl}/api/payment/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' })
    })).json();

    forceExpireRef = () => {
      const store = JSON.parse(fs.readFileSync(ordersPath, 'utf8'));
      store.orders[order.orderId].expiresAt = Date.now() - 1000;
      fs.writeFileSync(ordersPath, JSON.stringify(store));
    };

    const checked = await (await fetch(`${baseUrl}/api/payment/check-order/${order.orderId}`, {
      headers: { 'x-claim-token': order.claimToken }
    })).json();

    assert.equal(checked.status, 'expired');
    assert.equal(checked.apiKey, null);
    assert.equal(fs.existsSync(apiKeysPath), false);
  });
});

test('htmlToMarkdown strips docs nav/breadcrumbs boilerplate while preserving main article content', () => {
  const { htmlToMarkdown, stripNavigationBoilerplate } = require('../src/lib/converter');
  const docsHtml = `<!doctype html>
  <html><head><title>Getting Started</title></head>
  <body>
    <main id="docs-content">
      <nav aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li><li>Workers</li></ol></nav>
      <div class="breadcrumb"><p>BreadCrumbOnlyText</p></div>
      <div data-docs-sidebar="true"><p>SidebarTextWithoutNavTag</p></div>
      <nav aria-labelledby="main-nav-title" data-docs-sidebar="true">
        <p><span id="main-nav-title">Main menu</span></p>
        <ul><li><a href="/kb">Knowledge base</a></li></ul>
      </nav>
      <article>
        <h1>Getting Started</h1>
        <p>Build serverless workflows with deterministic Markdown output and clean code blocks.</p>
        <p>Keep all core headings and guides intact after removing navigation chrome.</p>
      </article>
    </main>
  </body></html>`;

  const out = htmlToMarkdown('https://docs.example.test/start', docsHtml);
  assert.doesNotMatch(out.markdown, /Main menu/);
  assert.doesNotMatch(out.markdown, /Knowledge base/);
  assert.doesNotMatch(out.markdown, /BreadCrumbOnlyText/);
  assert.doesNotMatch(out.markdown, /SidebarTextWithoutNavTag/);
  assert.doesNotMatch(out.markdown, /Home/);
  assert.match(out.markdown, /Build serverless workflows/);

  // Preservation guard: wrappers containing main content must not be stripped even with extra text outside
  const wrappedMain = '<div role="navigation"><article><h1>Core Title</h1><p>Essential body text preserved.</p></article></div><p>Auxiliary footer paragraph with more than forty characters.</p>';
  const preserved = stripNavigationBoilerplate(wrappedMain, 'https://docs.example.test', 40);
  assert.match(preserved, /Essential body text preserved/);

  // Pre-Readability preservation guard: .breadcrumbs wrapping main/article/h1 is kept
  const wrappedPreHtml = `<!doctype html><html><head><title>Wrapped</title></head><body><div class="breadcrumbs"><article><h1>Core</h1><p>Important wrapped content that must survive pre-Readability pass.</p></article></div></body></html>`;
  const wrappedOut = htmlToMarkdown('https://docs.example.test/wrapped', wrappedPreHtml);
  assert.match(wrappedOut.markdown, /Important wrapped content/);

  // Fail-safe: if stripping leaves too little text, preserve original fragment
  const navOnly = '<nav>Navigation links long enough for fallback check</nav><p>Short</p>';
  assert.equal(stripNavigationBoilerplate(navOnly, 'https://docs.example.test', 40), navOnly);
});

test('htmlToMarkdown preserves GFM pipe tables and nested backticks inside fenced code blocks', () => {
  const { htmlToMarkdown } = require('../src/lib/converter');
  const html = `<!doctype html>
  <html><head><title>API Table Guide</title></head>
  <body><article>
    <h1>API Table Guide</h1>
    <p>Detailed endpoint parameters and sample snippet for automated LLM clients.</p>
    <table>
      <thead><tr><th>Header</th><th>Required</th></tr></thead>
      <tbody><tr><td><code>X-Pay</code></td><td>Yes</td></tr></tbody>
    </table>
    <pre><code class="language-md">\`\`\`txt
nested
\`\`\`</code></pre>
  </article></body></html>`;

  const out = htmlToMarkdown('https://docs.example.test/api', html);
  assert.match(out.markdown, /\| Header \| Required \|/);
  assert.match(out.markdown, /\| --- \| --- \|/);
  assert.match(out.markdown, /\| `X-Pay` \| Yes \|/);
  assert.match(out.markdown, /````md\n```txt\nnested\n```\n````/);
});

test('htmlToMarkdown strips glossary tooltip titles while keeping short descriptive titles', () => {
  const { htmlToMarkdown } = require('../src/lib/converter');
  const html = `<!doctype html>
  <html><head><title>Link Tooltips</title></head>
  <body><article>
    <h1>Link Tooltips</h1>
    <p>Read the <a href="https://example.test/pod" title="Verbose glossary tooltip noise that bloats RAG vector chunks unnecessarily">Pod</a> documentation and <a href="https://example.test/spec" title="Open spec">specification</a> carefully before deploying workloads to a Kubernetes cluster.</p>
    <p>Each pod encapsulates one or more tightly coupled containers along with shared storage resources, a unique cluster IP address, and runtime configuration.</p>
  </article></body></html>`;

  const out = htmlToMarkdown('https://docs.example.test/pods', html);
  assert.match(out.markdown, /\[Pod\]\(https:\/\/example\.test\/pod\)/);
  assert.doesNotMatch(out.markdown, /Verbose glossary tooltip noise/);
  assert.match(out.markdown, /\[specification\]\(https:\/\/example\.test\/spec "Open spec"\)/);
});

test('htmlToMarkdown preserves nested Next.js/Tailwind Shiki code blocks through Readability', () => {
  const { htmlToMarkdown } = require('../src/lib/converter');
  const html = `<!doctype html>
  <html><head><title>Next.js Setup</title></head>
  <body><article>
    <h1>Installation</h1>
    <p>Create a new Next.js application using the official interactive CLI starter template below.</p>
    <div class="prose">
      <div class="not-prose">
        <div class="my-4 rounded-lg group/copy relative overflow-hidden">
          <button type="button">Copy code</button>
          <div class="border-gray-400 border-x">
            <pre><code><span class="line"><span>pnpm create next-app@latest</span></span>
<span class="line"><span>pnpm dev</span></span></code></pre>
          </div>
        </div>
      </div>
    </div>
    <p>Follow the interactive prompts to configure TypeScript, ESLint, and Tailwind CSS support automatically.</p>
  </article></body></html>`;

  const out = htmlToMarkdown('https://nextjs.org/docs/install', html);
  assert.match(out.markdown, /```\npnpm create next-app@latest\npnpm dev\n```/);
});

test('enforces x402/BTC endpoint validation, minConfirmations >= 1, missing BTC block_time rejection, and cross-process file lock cleanup', async () => {
  const { withFileLock, assertTrustedEndpointUrl } = require('../src/lib/store');
  const { createX402Middleware, verifyBaseUsdcTx } = require('../src/middleware/x402');
  const { createPaymentRouter, findMatchingBtcTx } = require('../src/routes/payment');

  assert.throws(() => assertTrustedEndpointUrl('http://evil.example/rpc', 'rpcUrl'), /Unsafe rpcUrl protocol/);
  assert.equal(assertTrustedEndpointUrl('http://127.0.0.1:8545/', 'rpcUrl'), 'http://127.0.0.1:8545');
  assert.throws(() => createX402Middleware({ walletAddress: '0x1111111111111111111111111111111111111111', minConfirmations: 0 }), /integer >= 1/);
  assert.throws(() => createX402Middleware({ walletAddress: '0x1111111111111111111111111111111111111111', rpcUrl: 'http://insecure.test' }), /Unsafe rpcUrl protocol/);
  assert.throws(() => createPaymentRouter({ btcAddress: '1Test', minConfirmations: 0 }), /integer >= 1/);
  assert.throws(() => createPaymentRouter({ btcAddress: '1Test', btcApiBase: 'ftp://bad.test' }), /Unsafe btcApiBase protocol/);

  // x402 minConfirmations: 1 still requires blockNumber depth check
  const noBlockResult = await verifyBaseUsdcTx({
    txHash: '0x' + 'd'.repeat(64),
    walletAddress: '0x1111111111111111111111111111111111111111',
    minMicroUsdc: 10000n,
    minConfirmations: 1,
    maxTxAgeSec: 0,
    fetchImpl: async (_url, init) => {
      const m = JSON.parse(init.body).method;
      if (m === 'eth_chainId') return new Response(JSON.stringify({ result: '0x2105' }), { status: 200 });
      if (m === 'eth_getTransactionReceipt') return new Response(JSON.stringify({ result: { status: '0x1', logs: [] } }), { status: 200 });
      if (m === 'eth_blockNumber') return new Response(JSON.stringify({ result: '0x10' }), { status: 200 });
      return new Response(JSON.stringify({ result: null }), { status: 200 });
    }
  });
  assert.equal(noBlockResult.valid, false);
  assert.match(noBlockResult.reason, /block depth/i);

  // Confirmed BTC tx missing block_time or with far-future block_time must be rejected
  const btcAddr = '1TestBtcAddress333333333333333333';
  const nowMs = Date.now();
  const missingTimeMatch = await findMatchingBtcTx({
    address: btcAddr,
    expectedSats: 15000,
    orderCreatedAt: nowMs - 10_000,
    usedTxIds: {},
    minConfirmations: 1,
    nowMs,
    fetchImpl: async () => new Response(JSON.stringify([
      {
        txid: 'tx_no_block_time',
        status: { confirmed: true, block_height: 850000 },
        vout: [{ scriptpubkey_address: btcAddr, value: 15000 }]
      },
      {
        txid: 'tx_future_block_time',
        status: { confirmed: true, block_height: 850001, block_time: Math.floor(nowMs / 1000) + 3600 },
        vout: [{ scriptpubkey_address: btcAddr, value: 15000 }]
      }
    ]), { status: 200 })
  });
  assert.equal(missingTimeMatch, null);

  // Stale lock recovery & clean lock release
  const lockTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-lock-'));
  const targetFile = path.join(lockTmp, 'state.json');
  const staleLock = `${targetFile}.lock`;
  fs.writeFileSync(staleLock, '999999:0', 'utf8');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(staleLock, past, past);
  const val = await withFileLock(targetFile, () => 'acquired');
  assert.equal(val, 'acquired');
  assert.equal(fs.existsSync(staleLock), false);

  // Ownership check: releasing an expired lock must NOT delete another owner's newly acquired lock
  const { acquireProcessFileLock } = require('../src/lib/store');
  const releaseFirst = await acquireProcessFileLock(targetFile);
  fs.writeFileSync(staleLock, '99999:other-owner-token', 'utf8');
  releaseFirst();
  assert.equal(fs.existsSync(staleLock), true);
  assert.equal(fs.readFileSync(staleLock, 'utf8'), '99999:other-owner-token');
  fs.unlinkSync(staleLock);

  // Real cross-process contention: two separate Node child processes incrementing shared JSON under withFileLock
  const { spawn } = require('node:child_process');
  const counterFile = path.join(lockTmp, 'counter.json');
  fs.writeFileSync(counterFile, JSON.stringify({ count: 0 }), 'utf8');
  const workerScript = `
    const { withFileLock, readJsonStrict, writeJsonAtomic } = require(${JSON.stringify(path.resolve(__dirname, '../src/lib/store.js'))});
    (async () => {
      for (let i = 0; i < 10; i++) {
        await withFileLock(${JSON.stringify(counterFile)}, () => {
          const data = readJsonStrict(${JSON.stringify(counterFile)}, () => ({ count: 0 }));
          data.count += 1;
          writeJsonAtomic(${JSON.stringify(counterFile)}, data);
        });
      }
    })();
  `;
  await Promise.all([0, 1].map(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', workerScript], { stdio: 'inherit' });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Worker exited ${code}`))));
  })));
  assert.equal(JSON.parse(fs.readFileSync(counterFile, 'utf8')).count, 20);

  // Malformed JSON and oversized JSON must return 400 / 413 instead of 500
  await withServer({
    btcAddress: '1QATestAddress9999999999999999999',
    apiKeysPath: path.join(lockTmp, 'keys.json'),
    ordersPath: path.join(lockTmp, 'orders.json')
  }, async (baseUrl) => {
    const badJsonRes = await fetch(`${baseUrl}/api/payment/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json'
    });
    assert.equal(badJsonRes.status, 400);
    assert.match((await badJsonRes.json()).error, /Invalid JSON/);

    const largeRes = await fetch(`${baseUrl}/api/payment/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro', junk: 'x'.repeat(40000) })
    });
    assert.equal(largeRes.status, 413);
    assert.match((await largeRes.json()).error, /exceeds 32 KB limit/);
  });
});

test('emits x402 v2 PAYMENT-REQUIRED header, caches negative txs, bounds RPC JSON, prunes stale orders, and blocks TRUST_PROXY=true in production', async () => {
  const { createApp } = require('../src/index');
  const { readBoundedJson } = require('../src/lib/store');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdapi-hive-sec-'));
  const ordersPath = path.join(tmpDir, 'orders.json');
  const wallet = '0xe08598ee88b7670de2570d6d8fac9d854f1086db';

  // Seed a stale expired order (>2h past expiresAt) AND existing usedTxIds to verify pruning keeps usedTxIds intact
  const now = Date.now();
  fs.writeFileSync(ordersPath, JSON.stringify({
    orders: {
      stale_old_order: { id: 'stale_old_order', plan: 'pro', expectedSats: 15000, status: 'pending', createdAt: now - 100000000, expiresAt: now - 7200000 }
    },
    usedTxIds: { already_redeemed_tx: 'paid_order_1' }
  }));

  let rpcCalls = 0;
  const x402Fetch = async () => {
    rpcCalls += 1;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x2105' }), { status: 200 });
  };

  const btcAddr = '1QATestAddressHive402111111111111';
  await withServer({
    btcAddress: btcAddr,
    apiKeysPath: path.join(tmpDir, 'keys.json'),
    ordersPath,
    minConfirmations: 1,
    fetchImpl: async (url) => {
      if (String(url).includes('/txs')) {
        return new Response(JSON.stringify([
          {
            txid: 'already_redeemed_tx',
            status: { confirmed: true, block_height: 850000, block_time: Math.floor(Date.now() / 1000) },
            vout: [{ scriptpubkey_address: btcAddr, value: 15000 }]
          }
        ]), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    },
    x402: {
      walletAddress: wallet,
      priceUsdc: '0.01',
      minConfirmations: 2,
      receiptsPath: path.join(tmpDir, 'x402.json'),
      fetchImpl: x402Fetch
    }
  }, async (baseUrl) => {
    const unpaid = await fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`);
    assert.equal(unpaid.status, 402);
    const prHeader = unpaid.headers.get('payment-required');
    assert.ok(prHeader, 'Expected PAYMENT-REQUIRED header on 402');
    const decoded = JSON.parse(Buffer.from(prHeader, 'base64').toString('utf8'));
    assert.deepEqual(decoded, {
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:8453',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          amount: '10000',
          payTo: wallet
        }
      ]
    });

    // Negative tx cache suppresses repeated RPC hits for the same unconfirmed/missing txHash
    const badTx = '0x' + 'f'.repeat(64);
    const r1 = await fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`, { headers: { 'x-pay': badTx } });
    assert.equal(r1.status, 402);
    const callsAfterFirst = rpcCalls;
    const r2 = await fetch(`${baseUrl}/api/x402/markdown?url=https://example.com`, { headers: { 'x-pay': badTx } });
    assert.equal(r2.status, 402);
    assert.equal(rpcCalls, callsAfterFirst, 'Repeated invalid txHash should hit negative cache');

    // Creating a new BTC order prunes stale expired orders
    const created = await (await fetch(`${baseUrl}/api/payment/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'pro' })
    })).json();
    assert.equal(created.expectedSats, 15000);
    const stored = JSON.parse(fs.readFileSync(ordersPath, 'utf8'));
    assert.equal(Object.hasOwn(stored.orders, 'stale_old_order'), false);
    assert.equal(stored.usedTxIds.already_redeemed_tx, 'paid_order_1');

    // Redeemed BTC txid cannot be replayed against a newly created order of exact same amount
    const replayCheck = await (await fetch(`${baseUrl}/api/payment/check-order/${created.orderId}`, {
      headers: { 'x-claim-token': created.claimToken }
    })).json();
    assert.equal(replayCheck.status, 'pending');
    assert.equal(replayCheck.apiKey, null);
  });

  // Bounded JSON rejects oversized upstream responses and cancels stream when Content-Length exceeds cap
  const bigRes = new Response('{"data":"' + 'x'.repeat(300_000) + '"}', { status: 200 });
  await assert.rejects(() => readBoundedJson(bigRes, 262_144), /exceeds 262144 byte limit/);

  let canceled = false;
  await assert.rejects(() => readBoundedJson({
    headers: new Headers({ 'content-length': '999999' }),
    body: { cancel: async () => { canceled = true; } }
  }, 262_144), /exceeds 262144 byte limit/);
  assert.equal(canceled, true);

  // TRUST_PROXY=true (string/boolean/uppercase) rejected in production
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => createApp({ trustProxy: 'true' }), /TRUST_PROXY=true is disallowed in production/);
    assert.throws(() => createApp({ trustProxy: true }), /TRUST_PROXY=true is disallowed in production/);
    assert.throws(() => createApp({ trustProxy: ' TRUE ' }), /TRUST_PROXY=true is disallowed in production/);
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
