# MarkdownAPI

MarkdownAPI is an open-source reference implementation for turning readable HTML into clean Markdown with [Mozilla Readability](https://github.com/mozilla/readability) and [Turndown](https://github.com/mixmark-io/turndown).

The historical Express API remains in this repository for reference. It is **not an active hosted service**: do not rely on the old Railway URL, pricing, API-key flow, uptime, or payment pages.

## MarkdownAPI Starter

`MarkdownAPI Starter` is the supported, free local workflow. It converts one public HTML page directly on your machine and writes one Markdown file.

### Requirements

- Node.js 18+
- For the repository checkout: dependencies installed with `npm install`
- For the portable Agensi skill ZIP: enter `skills/markdownapi-starter` and run `npm ci` once; the ZIP includes its own pinned dependency manifest

### Run

```bash
npm run starter -- "https://example.com/article" "./article.md"
```

The output path is optional. Without it, the script writes `markdownapi-<hostname>.md` to the current directory.

### Scope and limits

- One public HTTP/HTTPS URL per run.
- Direct HTML download only; no JavaScript rendering, browser automation, login, CAPTCHA or paywall bypass, proxy rotation, cookies, or API keys.
- Local/private-network URLs and URLs with embedded credentials are rejected.
- Requests time out after 15 seconds; HTML pages are limited to 10 MB.
- The output is one Markdown file. Starter does not batch URLs, create manifests, summaries, citations, or RAG source packs.

The portable skill package is in [`skills/markdownapi-starter`](skills/markdownapi-starter). Its `SKILL.md` documents safe activation and usage for compatible coding agents.

## Test

```bash
npm test
```

Tests use local HTML fixtures and make no network requests.

## Legacy API

For historical code context only, the original service exposed `GET /api/markdown?url=https://example.com`. It is not supported as a production endpoint. Use the local Starter workflow above instead.

## License

MIT
