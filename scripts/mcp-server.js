#!/usr/bin/env node
'use strict';

const { convertUrlToMarkdown } = require('../src/lib/converter');

const MAX_MCP_MESSAGE_BYTES = 1024 * 1024;
const MAX_HEADER_BYTES = 4096;

const SERVER_INFO = {
  name: 'markdownapi-mcp',
  version: '1.1.0'
};

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'convert_url_to_markdown',
    description: 'Fetch a public HTTP/HTTPS webpage and extract clean, LLM-ready Markdown using Mozilla Readability and Turndown. Blocks local/private networks.',
    annotations: {
      title: 'Convert URL to Markdown',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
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

function formatMcpMessage(payload, useContentLength) {
  const json = JSON.stringify(payload);
  if (useContentLength) {
    return `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

function startStdioServer(input = process.stdin, output = process.stdout) {
  let buffer = Buffer.alloc(0);
  let queue = Promise.resolve();

  const enqueueFrame = (rawText, useContentLength) => {
    queue = queue.then(async () => {
      const trimmed = rawText.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        output.write(formatMcpMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, useContentLength));
        return;
      }
      try {
        const resp = await handleJsonRpc(parsed);
        if (resp) {
          output.write(formatMcpMessage(resp, useContentLength));
        }
      } catch {
        output.write(formatMcpMessage({ jsonrpc: '2.0', id: parsed && parsed.id !== undefined ? parsed.id : null, error: { code: -32603, message: 'Internal error' } }, useContentLength));
      }
    });
  };

  const parseHeaderBlock = (headerText) => {
    const lines = headerText.split(/\r?\n/);
    const contentLengths = [];
    for (const line of lines) {
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) return null;
      const name = line.slice(0, colonIdx);
      if (!/^[A-Za-z0-9-]+$/.test(name)) return null;
      if (name.toLowerCase() === 'content-length') {
        contentLengths.push(line.slice(colonIdx + 1).trim());
      }
    }
    if (contentLengths.length !== 1) return null;
    if (!/^\d+$/.test(contentLengths[0])) return null;
    const contentLen = Number.parseInt(contentLengths[0], 10);
    if (!Number.isSafeInteger(contentLen) || contentLen < 0 || contentLen > MAX_MCP_MESSAGE_BYTES) {
      return null;
    }
    return contentLen;
  };

  const drainBuffer = (isEnd = false) => {
    while (buffer.length > 0) {
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
        if (buffer.length === 0) break;
      }

      const previewLen = Math.min(buffer.length, MAX_HEADER_BYTES);
      const preview = buffer.subarray(0, previewLen).toString('utf8');
      const firstLineEnd = preview.search(/\r?\n/);
      const firstLine = firstLineEnd === -1 ? preview : preview.slice(0, firstLineEnd);
      const looksLikeHeaderFrame = /^[A-Za-z0-9-]+:/.test(firstLine);

      if (looksLikeHeaderFrame) {
        let headerEnd = -1;
        let sepLen = 0;
        const crlfIdx = buffer.indexOf('\r\n\r\n');
        const lfIdx = buffer.indexOf('\n\n');
        if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
          headerEnd = crlfIdx;
          sepLen = 4;
        } else if (lfIdx !== -1) {
          headerEnd = lfIdx;
          sepLen = 2;
        }

        if (headerEnd === -1) {
          if (buffer.length > MAX_HEADER_BYTES || isEnd) {
            buffer = Buffer.alloc(0);
            enqueueFrame('INVALID_HEADER', true);
          }
          break;
        }
        if (headerEnd > MAX_HEADER_BYTES) {
          buffer = buffer.subarray(headerEnd + sepLen);
          enqueueFrame('INVALID_HEADER', true);
          continue;
        }

        const headerText = buffer.subarray(0, headerEnd).toString('ascii');
        const contentLen = parseHeaderBlock(headerText);
        if (contentLen === null) {
          buffer = Buffer.alloc(0);
          enqueueFrame('INVALID_LENGTH', true);
          break;
        }

        const bodyStart = headerEnd + sepLen;
        if (buffer.length < bodyStart + contentLen) {
          if (isEnd) {
            buffer = Buffer.alloc(0);
            enqueueFrame('TRUNCATED_BODY', true);
          }
          break;
        }

        const bodyText = buffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLen);
        enqueueFrame(bodyText, true);
        continue;
      }

      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) {
        if (buffer.length > MAX_MCP_MESSAGE_BYTES) {
          buffer = Buffer.alloc(0);
          enqueueFrame('OVERSIZED_LINE', false);
          break;
        }
        if (isEnd && buffer.length > 0) {
          const tail = buffer.toString('utf8');
          buffer = Buffer.alloc(0);
          enqueueFrame(tail, false);
        }
        break;
      }

      const lineBuffer = buffer.subarray(0, nlIdx);
      buffer = buffer.subarray(nlIdx + 1);
      if (lineBuffer.length > MAX_MCP_MESSAGE_BYTES) {
        enqueueFrame('OVERSIZED_LINE', false);
        continue;
      }
      enqueueFrame(lineBuffer.toString('utf8'), false);
    }
  };

  input.on('data', (chunk) => {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (buffer.length + bufChunk.length > MAX_MCP_MESSAGE_BYTES + MAX_HEADER_BYTES) {
      buffer = Buffer.alloc(0);
      enqueueFrame('OVERSIZED_BUFFER', false);
      return;
    }
    buffer = Buffer.concat([buffer, bufChunk]);
    drainBuffer(false);
  });

  input.on('end', () => {
    drainBuffer(true);
  });

  return { waitForIdle: () => queue };
}

if (require.main === module) {
  startStdioServer();
}

module.exports = { handleJsonRpc, startStdioServer, formatMcpMessage, TOOLS, SUPPORTED_PROTOCOL_VERSIONS };
