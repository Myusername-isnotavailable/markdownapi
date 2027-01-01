---
name: markdownapi-starter
description: Converts one public HTML page into a clean local Markdown file using Mozilla Readability. Use when the user asks to save, clean, or prepare a single public webpage as Markdown for notes, research, or a small RAG input.
---

# MarkdownAPI Starter

Convert exactly one public webpage into one local Markdown file. This is a local Node.js workflow: it does not use hosted MarkdownAPI infrastructure, Agensi tools, API keys, browser automation, or batch processing.

## Requirements

- Node.js 20 or newer and npm.
- The supplied skill directory, including `package.json` and `package-lock.json`.

## Inputs

- One absolute public `http://` or `https://` URL.
- Optional output file path inside the current working directory (pass `--allow-outside` to write outside `cwd`). If omitted, the script writes `markdownapi-<hostname>.md` to the current directory.

## Procedure

1. Confirm that the URL is public and does not require sign-in, a subscription, a paywall, or permission to access it.
2. From the root of the supplied skill directory, install the pinned local dependencies once:

   ```bash
   npm ci
   ```

3. Run:

   ```bash
   node scripts/convert-url.js "https://example.com/article" "./article.md"
   ```

4. Return the generated file path. Do not claim that JavaScript-rendered or bot-protected pages were extracted successfully unless the output file was created and inspected.

## Result

The script writes one UTF-8 Markdown file containing the readable article body. It does not create a manifest, combine pages, make summaries, or add citations.

## Limits and safety

- One URL per run; no batch processing.
- Direct HTML download only; no JavaScript rendering, login flow, CAPTCHA bypass, paywall bypass, cookie injection, or proxy rotation.
- HTTP/HTTPS only; embedded credentials, localhost, private-network URLs, and DNS records resolving to private/reserved IP ranges are rejected.
- Requests disallow redirects, time out after 15 seconds, and enforce a streaming 10 MB HTML response limit.
- Do not pass secrets, session cookies, access tokens, private URLs, or URLs whose access you are not authorized to use.

## Example

```bash
npm start -- "https://example.com" "./example.md"
```
