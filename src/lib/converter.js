'use strict';

const { JSDOM } = require('jsdom');
const { Readability } = require('@mozilla/readability');
const TurndownService = require('turndown');

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MIN_ARTICLE_TEXT_LENGTH = 40;

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  emDelimiter: '*'
});

function isPrivateIpv4(host) {
  if (/^127\./.test(host) || /^0\./.test(host) || /^10\./.test(host) || /^169\.254\./.test(host) || /^192\.168\./.test(host)) {
    return true;
  }
  const match = host.match(/^172\.(\d+)\./);
  return Boolean(match && Number(match[1]) >= 16 && Number(match[1]) <= 31);
}

function mappedIpv4(words) {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(words)) return words;
  const parts = words.split(':');
  if (parts.length !== 2 || parts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) return '';
  const value = (Number.parseInt(parts[0], 16) * 0x10000) + Number.parseInt(parts[1], 16);
  return [
    Math.floor(value / 0x1000000) % 0x100,
    Math.floor(value / 0x10000) % 0x100,
    Math.floor(value / 0x100) % 0x100,
    value % 0x100
  ].join('.');
}

function isPrivateHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host === '::' || host === '::1' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }
  if (isPrivateIpv4(host)) return true;
  if (host.startsWith('::ffff:')) return isPrivateIpv4(mappedIpv4(host.slice('::ffff:'.length)));
  if (host.startsWith('::')) return isPrivateIpv4(mappedIpv4(host.slice(2)));

  const firstSegment = Number.parseInt(host.split(':', 1)[0], 16);
  if (Number.isFinite(firstSegment) && firstSegment >= 0xfc00 && firstSegment <= 0xfdff) return true;
  return Number.isFinite(firstSegment) && firstSegment >= 0xfe80 && firstSegment <= 0xfebf;
}

function validatePublicHttpUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    const err = new Error('Invalid URL provided');
    err.statusCode = 400;
    throw err;
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    const err = new Error('Only HTTP and HTTPS URLs are supported');
    err.statusCode = 400;
    throw err;
  }
  if (url.username || url.password) {
    const err = new Error('URLs with embedded credentials are not supported');
    err.statusCode = 400;
    throw err;
  }
  if (isPrivateHostname(url.hostname)) {
    const err = new Error('Private or local network URLs are not allowed');
    err.statusCode = 403;
    throw err;
  }
  return url;
}

async function fetchPublicHtml(urlInput, fetchImpl = global.fetch) {
  const url = validatePublicHttpUrl(urlInput);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetchImpl(url.href, {
      signal: controller.signal,
      redirect: 'error',
      headers: {
        'User-Agent': 'MarkdownAPI/1.1 (+https://github.com/Myusername-isnotavailable/markdownapi)'
      }
    });

    if (!response.ok) {
      const err = new Error(`Failed to fetch URL: ${response.status} ${response.statusText}`);
      err.statusCode = 502;
      throw err;
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/') && !contentType.includes('application/xhtml+xml')) {
      const err = new Error('URL does not point to a text/html resource');
      err.statusCode = 400;
      throw err;
    }

    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
      const err = new Error('HTML page exceeds 10 MB limit');
      err.statusCode = 413;
      throw err;
    }

    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_RESPONSE_BYTES) {
      const err = new Error('HTML page exceeds 10 MB limit');
      err.statusCode = 413;
      throw err;
    }

    return { url: url.href, html: Buffer.from(buffer).toString('utf8') };
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutErr = new Error('Request timed out fetching the URL');
      timeoutErr.statusCode = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

function htmlToMarkdown(urlHref, html) {
  const dom = new JSDOM(html, { url: urlHref });
  const article = new Readability(dom.window.document).parse();
  if (!article || !article.content || article.textContent.trim().length < MIN_ARTICLE_TEXT_LENGTH) {
    const err = new Error('Could not extract content from this page');
    err.statusCode = 422;
    throw err;
  }

  const markdown = turndown.turndown(article.content).trim();
  const wordCount = markdown.split(/\s+/).filter(Boolean).length;
  return {
    url: urlHref,
    title: article.title || '',
    excerpt: article.excerpt || '',
    wordCount,
    markdown,
    contentLength: markdown.length,
    fetchedAt: new Date().toISOString()
  };
}

async function convertUrlToMarkdown(urlInput, options = {}) {
  const { url, html } = await fetchPublicHtml(urlInput, options.fetchImpl);
  return htmlToMarkdown(url, html);
}

module.exports = {
  validatePublicHttpUrl,
  isPrivateHostname,
  htmlToMarkdown,
  fetchPublicHtml,
  convertUrlToMarkdown
};
