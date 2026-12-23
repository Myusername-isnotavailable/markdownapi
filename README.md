# MarkdownAPI

MarkdownAPI turns readable public HTML into clean Markdown using [Mozilla Readability](https://github.com/mozilla/readability) and [Turndown](https://github.com/mixmark-io/turndown).

It ships three ways to run:
1. **MarkdownAPI Starter** (`skills/markdownapi-starter`) — free local CLI & portable `SKILL.md` for one public URL.
2. **Local MCP Server** (`npm run mcp`) — stdio MCP server exposing `convert_url_to_markdown` to Claude Code, Codex, Cursor, and other MCP clients.
3. **Self-Hosted Express API** (`src/index.js`) — SSRF-hardened REST service with API key quotas, `x402` Base USDC verification (`/api/x402/markdown`), and BTC Mempool/Blockstream order verification (`/api/payment/*`). *(Not hosted at the old `markdownapi.com` or Railway URLs.)*

## MarkdownAPI Starter (Local CLI / Skill)

```bash
npm run starter -- "https://example.com/article" "./article.md"
```

- One public `http://` or `https://` URL per run (no JS rendering, login, CAPTCHA, or paywall bypass).
- Local/private-network URLs and embedded credentials are rejected.
- 15-second timeout and 10 MB HTML limit.
- Published on Agensi: [MarkdownAPI Starter](https://www.agensi.io/skills/markdownapi-starter) (Free) and [MarkdownAPI Source Pack](https://www.agensi.io/skills/markdownapi-source-pack) ($12).

## Local MCP Server

Add to any MCP client supporting stdio:

```json
{
  "mcpServers": {
    "markdownapi": {
      "command": "node",
      "args": ["scripts/mcp-server.js"]
    }
  }
}
```

Exposes `convert_url_to_markdown` (`url`, optional `includeMetadata`).

## Self-Hosted Express API

Configure `.env` from [`.env.example`](.env.example), then start:

```bash
npm start
```

Endpoints:
- `GET /api/status` — health check.
- `GET /api/markdown?url=https://example.com` — public rate-limited conversion, or higher limits + quota tracking with `x-api-key`.
- `GET /api/x402/markdown?url=https://example.com` — returns `402 Payment Required` (`USDC` on `base`) and verifies on-chain `Transfer` logs via Base RPC when `X-Pay` is supplied (with anti-replay tracking).
- `POST /api/payment/create-order` & `GET /api/payment/check-order/:orderId` — creates a unique-satoshi BTC order and verifies payment via Mempool/Blockstream REST API before issuing an API key.

## Test

```bash
npm test
```

All tests use local HTML fixtures and mocked RPC/explorer responses (no live network calls).

## License

MIT
