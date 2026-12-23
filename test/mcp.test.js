'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { handleJsonRpc } = require('../scripts/mcp-server');

const articleHtml = fs.readFileSync(path.join(__dirname, 'fixtures', 'article.html'), 'utf8');

test('MCP server validates JSON-RPC 2.0 envelopes and negotiates protocolVersion', async () => {
  const arr = await handleJsonRpc([]);
  assert.equal(arr.error.code, -32600);

  const noVersion = await handleJsonRpc({ id: 1, method: 'ping' });
  assert.equal(noVersion.error.code, -32600);

  const init = await handleJsonRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' }
  });
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(init.result.serverInfo.name, 'markdownapi-mcp');

  const badArgs = await handleJsonRpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'convert_url_to_markdown', arguments: {} }
  });
  assert.equal(badArgs.error.code, -32602);
});

test('MCP server converts public URL and blocks SSRF', async () => {
  const fetchImpl = async () => new Response(articleHtml, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });
  const lookupImpl = (host, opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);

  const ok = await handleJsonRpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'convert_url_to_markdown', arguments: { url: 'https://example.com/article' } }
  }, { fetchImpl, lookupImpl });

  assert.equal(ok.result.isError, false);
  assert.match(ok.result.content[0].text, /# Readable Test Article/);

  const blocked = await handleJsonRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'convert_url_to_markdown', arguments: { url: 'http://127.0.0.1/admin' } }
  }, { fetchImpl, lookupImpl });

  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /Private or local/);
});
