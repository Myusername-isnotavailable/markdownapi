'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');

const { handleJsonRpc, startStdioServer } = require('../scripts/mcp-server');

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

  const initLatest = await handleJsonRpc({
    jsonrpc: '2.0',
    id: 101,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25' }
  });
  assert.equal(initLatest.result.protocolVersion, '2025-11-25');

  const toolsList = await handleJsonRpc({
    jsonrpc: '2.0',
    id: 102,
    method: 'tools/list'
  });
  assert.equal(toolsList.result.tools[0].annotations.readOnlyHint, true);
  assert.equal(toolsList.result.tools[0].annotations.destructiveHint, false);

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

test('MCP stdio transport handles multi-header Content-Length frames, UTF-8 byte lengths, malformed headers, and chunked NDJSON lines', async () => {
  // 1. Valid mixed stream: multi-header Content-Length (with UTF-8 bytes) + chunked NDJSON + truncated EOF
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', (d) => chunks.push(d.toString('utf8')));

  const srv = startStdioServer(input, output);
  const clReq = JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { note: 'Привет' } });
  const multiHeader = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length:${Buffer.byteLength(clReq, 'utf8')}\r\n\r\n${clReq}`;

  const endPromise = new Promise((resolve) => input.once('end', resolve));
  input.write(multiHeader.slice(0, 18));
  input.write(multiHeader.slice(18));
  input.write('{"jsonrpc":"2.0","id":11,');
  input.write('"method":"tools/list"}\n');
  input.end('Content-Length: 50\r\n\r\n{"jsonrpc":"2.0"');

  await endPromise;
  await srv.waitForIdle();

  const outText = chunks.join('');
  assert.match(outText, /Content-Length: \d+\r\n\r\n\{"jsonrpc":"2\.0","id":10,/);
  assert.match(outText, /\{"jsonrpc":"2\.0","id":11,"result":\{"tools":/);
  assert.match(outText, /"id":null,"error":\{"code":-32700,"message":"Parse error"\}/);

  // 2. Duplicate Content-Length and malformed numeric suffix rejected cleanly
  for (const badFrame of [
    'Content-Length: 2\r\nContent-Length: 5\r\n\r\n{}',
    'Content-Length: 2xyz\r\n\r\n{}'
  ]) {
    const errIn = new PassThrough();
    const errOut = new PassThrough();
    const errChunks = [];
    errOut.on('data', (d) => errChunks.push(d.toString('utf8')));
    const errSrv = startStdioServer(errIn, errOut);
    const ended = new Promise((resolve) => errIn.once('end', resolve));
    errIn.end(badFrame);
    await ended;
    await errSrv.waitForIdle();
    assert.match(errChunks.join(''), /"code":-32700,"message":"Parse error"/);
  }
});
