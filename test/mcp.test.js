'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { handleJsonRpc } = require('../scripts/mcp-server');

const articleHtml = fs.readFileSync(path.join(__dirname, 'fixtures', 'article.html'), 'utf8');

test('MCP server handles initialize and tools/list', async () => {
  const init = await handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'markdownapi-mcp');

  const list = await handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.result.tools.length, 1);
  assert.equal(list.result.tools[0].name, 'convert_url_to_markdown');
});

test('MCP server converts public URL and blocks SSRF', async () => {
  const fetchImpl = async () => new Response(articleHtml, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });

  const ok = await handleJsonRpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'convert_url_to_markdown', arguments: { url: 'https://example.com/article' } }
  }, { fetchImpl });

  assert.equal(ok.result.isError, false);
  assert.match(ok.result.content[0].text, /# Readable Test Article/);

  const blocked = await handleJsonRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'convert_url_to_markdown', arguments: { url: 'http://127.0.0.1/admin' } }
  }, { fetchImpl });

  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /Private or local/);
});
