#!/usr/bin/env node
'use strict';

const readline = require('node:readline');
const { convertUrlToMarkdown } = require('../src/lib/converter');

const SERVER_INFO = {
  name: 'markdownapi-mcp',
  version: '1.1.0'
};

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'convert_url_to_markdown',
    description: 'Fetch a public HTTP/HTTPS webpage and extract clean, LLM-ready Markdown using Mozilla Readability and Turndown. Blocks local/private networks.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Public http:// or https:// URL to convert'
        },
        includeMetadata: {
          type: 'boolean',
          description: 'Include title, excerpt, wordCount, and fetchedAt JSON metadata instead of Markdown text only'
        }
      },
      required: ['url']
    }
  }
];

async function handleJsonRpc(msg, deps = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }

  const hasValidId = msg.id === undefined || typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null;
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !hasValidId) {
    return { jsonrpc: '2.0', id: hasValidId ? (msg.id ?? null) : null, error: { code: -32600, message: 'Invalid Request' } };
  }

  const { id, method, params } = msg;
  if (method === 'notifications/initialized' || id === undefined) {
    return null;
  }

  if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
    return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params' } };
  }

  if (method === 'initialize') {
    const requested = params && params.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : SUPPORTED_PROTOCOL_VERSIONS[0];
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO
      }
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }

  if (method === 'tools/call') {
    const toolName = params && params.name;
    const args = params && params.arguments;
    if (typeof toolName !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params' } };
    }
    if (toolName !== 'convert_url_to_markdown') {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } };
    }
    if (typeof args.url !== 'string' || !args.url.trim()) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing or invalid "url" argument' } };
    }

    try {
      const result = await (deps.convertUrlToMarkdown || convertUrlToMarkdown)(args.url.trim(), {
        fetchImpl: deps.fetchImpl,
        lookupImpl: deps.lookupImpl
      });
      const text = args.includeMetadata
        ? JSON.stringify(result, null, 2)
        : (result.title ? `# ${result.title}\n\n${result.markdown}` : result.markdown);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text }],
          isError: false
        }
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${err.message}` }],
          isError: true
        }
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` }
  };
}

function startStdioServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();

  rl.on('line', (line) => {
    queue = queue.then(async () => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
        return;
      }
      try {
        const resp = await handleJsonRpc(parsed);
        if (resp) {
          process.stdout.write(JSON.stringify(resp) + '\n');
        }
      } catch (err) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: parsed && parsed.id !== undefined ? parsed.id : null, error: { code: -32603, message: 'Internal error' } }) + '\n');
      }
    });
  });
}

if (require.main === module) {
  startStdioServer();
}

module.exports = { handleJsonRpc, TOOLS, SUPPORTED_PROTOCOL_VERSIONS };
