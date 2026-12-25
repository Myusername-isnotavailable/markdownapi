'use strict';

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { JSDOM } = require('jsdom');
const { Readability } = require('@mozilla/readability');
const TurndownService = require('turndown');

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MIN_ARTICLE_TEXT_LENGTH = 40;
const PRE_READABILITY_BOILERPLATE_SELECTOR = [
  '[aria-label*="breadcrumb" i]',
  '.breadcrumb',
  '.breadcrumbs',
  '[data-docs-sidebar]'
].join(', ');

const NAV_BOILERPLATE_SELECTOR = [
  'nav',
  '[role="navigation"]',
  PRE_READABILITY_BOILERPLATE_SELECTOR
].join(', ');

/**
 * Remove known breadcrumb/sidebar containers before Readability strips class names,
 * skipping any element that wraps main content containers.
 */
function stripPreReadabilityBoilerplate(document) {
  for (const el of document.querySelectorAll(PRE_READABILITY_BOILERPLATE_SELECTOR)) {
    if (!el.querySelector('article, main, h1')) {
      el.remove();
    }
  }
}

/**
 * Remove residual navigation/sidebar/breadcrumb boilerplate that Readability may keep inside docs containers.
 * Falls back to the original fragment if stripping leaves less than minTextLength characters.
 */
function stripNavigationBoilerplate(contentHtml, urlHref, minTextLength = MIN_ARTICLE_TEXT_LENGTH) {
  const fragmentDom = new JSDOM(contentHtml, { url: urlHref });
  try {
    const { document } = fragmentDom.window;
    const targets = document.querySelectorAll(NAV_BOILERPLATE_SELECTOR);
    if (targets.length === 0) return contentHtml;

    for (const el of targets) {
      if (!el.querySelector('article, main, h1')) {
        el.remove();
      }
    }
    const cleanedText = (document.body.textContent || '').trim();
    if (cleanedText.length < minTextLength) {
      return contentHtml;
    }
    return document.body.innerHTML;
  } finally {
    fragmentDom.window.close();
  }
}

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  emDelimiter: '*'
});

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    val = (val * 256) + n;
  }
  return val >>> 0;
}

function inCidr4(ipInt, baseStr, maskBits) {
  const base = ipv4ToInt(baseStr);
  if (base === null || ipInt === null) return false;
  const mask = maskBits === 0 ? 0 : (0xffffffff << (32 - maskBits)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

function isPrivateIpv4(ip) {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;
  const blocked = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4]
  ];
  return blocked.some(([base, bits]) => inCidr4(ipInt, base, bits));
}

function expandIpv6(ip) {
  const clean = ip.toLowerCase().split('%')[0];
  let work = clean;
  // Handle embedded IPv4 suffix like ::ffff:127.0.0.1 or 64:ff9b::127.0.0.1
  const lastColon = work.lastIndexOf(':');
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4ToInt(work.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const full = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (full.length !== 8) return null;

  const words = [];
  for (const h of full) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    words.push(Number.parseInt(h, 16));
  }
  return words;
}

function wordsToIpv4(hi, lo) {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateIp(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '');
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIpv4(ip);
  if (kind !== 6) return true;

  const w = expandIpv6(ip);
  if (!w) return true;

  const allZeroPrefix5 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
  // ::/128 unspecified, ::1/128 loopback
  if (allZeroPrefix5 && w[5] === 0 && w[6] === 0 && (w[7] === 0 || w[7] === 1)) return true;

  // ::ffff:0:0/96 (IPv4-mapped)
  if (allZeroPrefix5 && w[5] === 0xffff) {
    return isPrivateIpv4(wordsToIpv4(w[6], w[7]));
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
    return isPrivateIpv4(wordsToIpv4(w[6], w[7]));
  }
  // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
  if (w[0] === 0x0064 && w[1] === 0xff9b && (w[2] === 0 || w[2] === 1)) {
    return isPrivateIpv4(wordsToIpv4(w[6], w[7]));
  }
  // 100::/64 discard
  if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;
  // 2001:db8::/32 documentation
  if (w[0] === 0x2001 && w[1] === 0x0db8) return true;
  // fc00::/7 ULA
  if ((w[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((w[0] & 0xffc0) === 0xfe80) return true;
  // ff00::/8 multicast
  if ((w[0] & 0xff00) === 0xff00) return true;

  return false;
}

function isPrivateHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (net.isIP(host)) {
    return isPrivateIp(host);
  }
  return false;
}

function validatePublicHttpUrl(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048) {
    const err = new Error('Invalid URL provided');
    err.statusCode = 400;
    throw err;
  }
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

async function readStreamWithLimit(body, maxBytes) {
  if (!body || typeof body.getReader !== 'function') {
    const text = typeof body === 'string' ? body : '';
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      const err = new Error('HTML page exceeds 10 MB limit');
      err.statusCode = 413;
      throw err;
    }
    return text;
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        const err = new Error('HTML page exceeds 10 MB limit');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function pinnedLookup(lookupImpl = dns.lookup) {
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'object' && options !== null ? { ...options, all: true } : { all: true };
    lookupImpl(hostname, opts, (err, addresses) => {
      if (err) return cb(err);
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }];
      if (list.length === 0) {
        const dnsErr = new Error('DNS resolution returned no addresses');
        dnsErr.statusCode = 502;
        return cb(dnsErr);
      }
      for (const entry of list) {
        if (isPrivateIp(entry.address)) {
          const ssrfErr = new Error('Resolved IP address belongs to a private or reserved network');
          ssrfErr.statusCode = 403;
          return cb(ssrfErr);
        }
      }
      if (typeof options === 'object' && options !== null && options.all) {
        return cb(null, list);
      }
      return cb(null, list[0].address, list[0].family);
    });
  };
}

function fetchViaPinnedHttp(url, lookupImpl) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };

    const req = client.request(url, {
      method: 'GET',
      timeout: REQUEST_TIMEOUT_MS,
      lookup: pinnedLookup(lookupImpl),
      headers: {
        'User-Agent': 'MarkdownAPI/1.1 (+https://github.com/Myusername-isnotavailable/markdownapi)',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        const err = new Error('Redirects are not allowed');
        err.statusCode = 400;
        return done(reject, err);
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        const err = new Error(`Failed to fetch URL: HTTP ${res.statusCode}`);
        err.statusCode = 502;
        return done(reject, err);
      }
      const contentType = String(res.headers['content-type'] || '').toLowerCase();
      if (!contentType.includes('text/') && !contentType.includes('application/xhtml+xml')) {
        res.resume();
        const err = new Error('URL does not point to a text/html resource');
        err.statusCode = 400;
        return done(reject, err);
      }
      const contentLength = Number(res.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
        res.destroy();
        const err = new Error('HTML page exceeds 10 MB limit');
        err.statusCode = 413;
        return done(reject, err);
      }

      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          res.destroy();
          const err = new Error('HTML page exceeds 10 MB limit');
          err.statusCode = 413;
          return done(reject, err);
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        done(resolve, { url: url.href, html: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', (err) => {
        if (!err.statusCode) err.statusCode = 502;
        done(reject, err);
      });
    });

    req.on('timeout', () => {
      req.destroy();
      const err = new Error('Request timed out fetching the URL');
      err.statusCode = 504;
      done(reject, err);
    });
    req.on('error', (err) => {
      if (!err.statusCode) err.statusCode = 502;
      done(reject, err);
    });
    req.end();
  });
}

async function fetchPublicHtml(urlInput, options = {}) {
  const url = validatePublicHttpUrl(urlInput);
  const fetchImpl = typeof options === 'function' ? options : options.fetchImpl;
  const lookupImpl = typeof options === 'object' && options !== null ? options.lookupImpl : undefined;

  if (!fetchImpl) {
    return fetchViaPinnedHttp(url, lookupImpl);
  }

  // When a custom fetchImpl is injected (e.g. tests), still enforce DNS check if lookupImpl provided
  if (lookupImpl && !net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    await new Promise((resolve, reject) => {
      pinnedLookup(lookupImpl)(url.hostname, {}, (err) => (err ? reject(err) : resolve()));
    });
  }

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

    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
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

    const html = await readStreamWithLimit(response.body, MAX_RESPONSE_BYTES);
    return { url: url.href, html };
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutErr = new Error('Request timed out fetching the URL');
      timeoutErr.statusCode = 504;
      throw timeoutErr;
    }
    if (!err.statusCode && err.name === 'TypeError') {
      err.statusCode = 502;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

function htmlToMarkdown(urlHref, html) {
  const dom = new JSDOM(html, { url: urlHref });
  stripPreReadabilityBoilerplate(dom.window.document);
  const article = new Readability(dom.window.document).parse();
  if (!article || !article.content || article.textContent.trim().length < MIN_ARTICLE_TEXT_LENGTH) {
    const err = new Error('Could not extract content from this page');
    err.statusCode = 422;
    throw err;
  }

  const cleanedHtml = stripNavigationBoilerplate(article.content, urlHref, MIN_ARTICLE_TEXT_LENGTH);
  const markdown = turndown.turndown(cleanedHtml).trim();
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
  const { url, html } = await fetchPublicHtml(urlInput, options);
  return htmlToMarkdown(url, html);
}

module.exports = {
  validatePublicHttpUrl,
  isPrivateHostname,
  isPrivateIp,
  pinnedLookup,
  stripNavigationBoilerplate,
  htmlToMarkdown,
  fetchPublicHtml,
  convertUrlToMarkdown
};
