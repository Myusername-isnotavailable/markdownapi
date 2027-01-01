#!/usr/bin/env node
'use strict';

const dns = require('node:dns');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const zlib = require('node:zlib');
const { JSDOM } = require('jsdom');
const { Readability } = require('@mozilla/readability');
const TurndownService = require('turndown');

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MIN_ARTICLE_TEXT_LENGTH = 80;
const MAX_PRESERVED_LINK_TITLE_LENGTH = 40;

const PRE_READABILITY_BOILERPLATE_SELECTOR = [
  'header',
  '[role="banner"]',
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

function stripPreReadabilityBoilerplate(document) {
  for (const el of document.querySelectorAll(PRE_READABILITY_BOILERPLATE_SELECTOR)) {
    if (!el.querySelector('article, main, h1, h2')) {
      el.remove();
    }
  }
}

function shouldStripLinkTitle(link) {
  const title = (link.getAttribute('title') || '').trim();
  if (!title) return true;
  if (link.matches('.glossary-tooltip, [data-tooltip], [data-bs-toggle="tooltip"], [data-toggle="tooltip"]')) {
    return true;
  }
  const text = (link.textContent || '').trim();
  if (text && title.toLowerCase() === text.toLowerCase()) {
    return true;
  }
  return title.length > MAX_PRESERVED_LINK_TITLE_LENGTH;
}

function extractCodeLanguage(pre) {
  const code = pre.querySelector('code');
  const langContainer = pre.closest('[data-language], [data-nb-lang], [data-lang]');
  const rawDataLang =
    pre.getAttribute('data-language') ||
    pre.getAttribute('data-nb-lang') ||
    pre.getAttribute('data-lang') ||
    (code && (code.getAttribute('data-language') || code.getAttribute('data-nb-lang') || code.getAttribute('data-lang'))) ||
    (langContainer && (langContainer.getAttribute('data-language') || langContainer.getAttribute('data-nb-lang') || langContainer.getAttribute('data-lang'))) ||
    '';
  const cleanedData = rawDataLang.trim().toLowerCase();
  if (/^[a-z0-9_+-]+$/.test(cleanedData)) return cleanedData;

  const classHint = `${code ? code.className : ''} ${pre.className || ''} ${langContainer ? langContainer.className : ''}`;
  const match = classHint.match(/(?:^|\s)(?:language|lang)-([a-z0-9_+-]+)/i);
  if (match) return match[1].toLowerCase();

  const ariaContainer = pre.closest('[aria-roledescription="code block"][aria-label]');
  const ariaLabel = ariaContainer ? (ariaContainer.getAttribute('aria-label') || '').trim() : '';
  const ariaMatch = ariaLabel.match(/^([a-z0-9_+-]+)\s*,/i);
  return ariaMatch ? ariaMatch[1].toLowerCase() : '';
}

function isUnsafeUrl(rawValue) {
  if (typeof rawValue !== 'string') return false;
  const normalized = rawValue.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  return (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:text/html') ||
    normalized.startsWith('data:image/svg+xml')
  );
}

function isCodeToolbarChrome(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName;
  if (tag === 'BUTTON' || tag === 'SVG' || el.getAttribute('role') === 'button' || el.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  if (el.querySelector('pre, a[href], p, h1, h2, h3, h4, h5, h6, table, ul, ol, blockquote, article, main')) {
    return false;
  }
  if (el.matches('[data-testid*="copy" i], [aria-label*="copy" i], [class*="copy" i]')) {
    return true;
  }
  return tag === 'DIV' && (el.textContent || '').trim() === '' && Boolean(el.querySelector('button, svg, [role="button"], [aria-hidden="true"]'));
}

function unwrapCodeWrapperDivs(pre) {
  if (pre.closest('nav, [role="navigation"], header, [role="banner"], footer')) return;
  let cur = pre;
  while (
    cur.parentElement &&
    cur.parentElement.tagName === 'DIV' &&
    !cur.parentElement.querySelector('h1, h2, h3, h4, h5, h6, table, ul, ol, blockquote, article, main, p')
  ) {
    const parentDiv = cur.parentElement;
    const clone = parentDiv.cloneNode(true);
    for (const el of clone.querySelectorAll('pre, button, [role="button"], svg, [aria-hidden="true"]')) el.remove();
    const nonPreUiText = (clone.textContent || '').trim();
    if (nonPreUiText.length > 200) break;

    for (const child of [...parentDiv.children]) {
      if (isCodeToolbarChrome(child)) child.remove();
    }
    const keptNodes = [...parentDiv.childNodes].filter((node) => (
      node.nodeType !== 3 || (node.textContent || '').trim().length > 0
    ));
    if (keptNodes.length === 0) break;
    parentDiv.replaceWith(...keptNodes);
  }
}

/**
 * Strip nav/header boilerplate, unsafe link/image URLs, tooltip link noise, and preserve code block formatting through Readability.
 */
function prepareDocumentForReadability(document) {
  stripPreReadabilityBoilerplate(document);
  for (const link of document.querySelectorAll('a[href]')) {
    if (isUnsafeUrl(link.getAttribute('href'))) {
      link.removeAttribute('href');
    }
  }
  for (const img of document.querySelectorAll('img[src]')) {
    if (isUnsafeUrl(img.getAttribute('src'))) {
      img.removeAttribute('src');
    }
  }
  for (const link of document.querySelectorAll('a[title]')) {
    if (shouldStripLinkTitle(link)) {
      link.removeAttribute('title');
    }
  }
  const classesToPreserve = new Set();

  for (const pre of [...document.querySelectorAll('pre')]) {
    for (const gutter of pre.querySelectorAll('.code-line-number, .line-number, [data-line-number], [aria-hidden="true"][class*="line-number" i]')) {
      gutter.remove();
    }
    for (const br of pre.querySelectorAll('br')) {
      br.replaceWith(document.createTextNode('\n'));
    }
    for (const lineEl of pre.querySelectorAll('div, p, span.line')) {
      if (lineEl.closest('pre') !== pre) continue;
      const next = lineEl.nextSibling;
      if (next && !(lineEl.textContent || '').endsWith('\n') && !(next.textContent || '').startsWith('\n')) {
        lineEl.append('\n');
      }
    }
    const lang = extractCodeLanguage(pre);
    if (lang) {
      const token = `language-${lang}`;
      pre.classList.add(token);
      classesToPreserve.add(token);
    }
    const code = pre.querySelector('code');
    if (code) {
      code.textContent = code.textContent;
    } else {
      pre.textContent = pre.textContent;
    }
    unwrapCodeWrapperDivs(pre);
  }

  return { classesToPreserve: [...classesToPreserve] };
}

/**
 * Strip residual docs navigation, sidebars, and breadcrumbs that Readability can leave inside main containers.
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

function escapeTableCell(text) {
  return text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
}

/**
 * Configure Turndown with GFM pipe tables and language-preserving fenced <pre> blocks.
 */
function createTurndownService() {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    emDelimiter: '*'
  });

  service.addRule('preCodeBlock', {
    filter: (node) => node.nodeName === 'PRE',
    replacement: (_content, node) => {
      const codeEl = node.querySelector('code');
      const classHint = `${node.className || ''} ${codeEl ? codeEl.className : ''}`;
      const langMatch = classHint.match(/(?:^|\s)(?:language|lang)-([a-z0-9_+-]+)/i);
      const lang = langMatch ? langMatch[1] : '';
      const raw = (codeEl ? codeEl.textContent : node.textContent) || '';
      const code = raw.replace(/^\n+|\n+$/g, '');
      const longestRun = (code.match(/`+/g) || []).reduce((m, s) => Math.max(m, s.length), 0);
      const fence = '`'.repeat(Math.max(3, longestRun + 1));
      return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`;
    }
  });

  service.addRule('gfmTable', {
    filter: (node) => node.nodeName === 'TABLE',
    replacement: (_content, node) => {
      const parsedRows = Array.from(node.querySelectorAll('tr'))
        .filter((tr) => tr.closest('table') === node)
        .map((tr) => ({
          isHeader:
            tr.parentElement?.nodeName === 'THEAD' ||
            Array.from(tr.children).some((el) => el.nodeName === 'TH'),
          cells: Array.from(tr.children)
            .filter((el) => el.nodeName === 'TH' || el.nodeName === 'TD')
            .map((cell) => escapeTableCell(service.turndown(cell.innerHTML)))
        }))
        .filter((row) => row.cells.length > 0 && row.cells.some((c) => c.length > 0));

      if (parsedRows.length === 0) return '';
      const colCount = parsedRows.reduce((max, r) => Math.max(max, r.cells.length), 0);
      const formatRow = (cells) => {
        const padded = Array.from({ length: colCount }, (_, i) => cells[i] || '');
        return `| ${padded.join(' | ')} |`;
      };
      const separator = `| ${Array(colCount).fill('---').join(' | ')} |`;
      const hasExplicitHeader = parsedRows[0].isHeader;
      const header = hasExplicitHeader ? parsedRows[0].cells : Array(colCount).fill('');
      const body = hasExplicitHeader ? parsedRows.slice(1).map((r) => r.cells) : parsedRows.map((r) => r.cells);
      return `\n\n${[formatRow(header), separator, ...body.map(formatRow)].join('\n')}\n\n`;
    }
  });

  return service;
}

const turndown = createTurndownService();

function usage() {
  return [
    'Usage: node scripts/convert-url.js [--allow-outside] <public-http-url> [output-file]',
    '',
    'Fetches one public HTML page and writes clean Markdown.',
    'The optional output-file defaults to markdownapi-<hostname>.md in the current directory',
    'and must stay inside cwd unless --allow-outside is provided.'
  ].join('\n');
}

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
  // ::/96 unspecified (::), loopback (::1), and IPv4-compatible IPv6 (e.g. ::127.0.0.1)
  if (allZeroPrefix5 && w[5] === 0) return isPrivateIpv4(wordsToIpv4(w[6], w[7]));
  if (allZeroPrefix5 && w[5] === 0xffff) return isPrivateIpv4(wordsToIpv4(w[6], w[7]));
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
    return isPrivateIpv4(wordsToIpv4(w[6], w[7]));
  }
  if (w[0] === 0x0064 && w[1] === 0xff9b && (w[2] === 0 || w[2] === 1)) {
    return isPrivateIpv4(wordsToIpv4(w[6], w[7]));
  }
  if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;
  if (w[0] === 0x2001 && w[1] === 0x0db8) return true;
  if ((w[0] & 0xfe00) === 0xfc00) return true;
  if ((w[0] & 0xffc0) === 0xfe80) return true;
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
    const err = new Error('URL must be a valid absolute HTTP or HTTPS URL.');
    err.statusCode = 400;
    throw err;
  }
  let url;
  try {
    url = new URL(input);
  } catch {
    const err = new Error('URL must be a valid absolute HTTP or HTTPS URL.');
    err.statusCode = 400;
    throw err;
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    const err = new Error('Only HTTP and HTTPS URLs are supported.');
    err.statusCode = 400;
    throw err;
  }
  if (url.username || url.password) {
    const err = new Error('URLs with embedded credentials are not supported.');
    err.statusCode = 400;
    throw err;
  }
  if (isPrivateHostname(url.hostname)) {
    const err = new Error('Only public URLs are supported. Private or local network URLs are not allowed.');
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

function readHttpResponseWithLimit(res, maxBytes = MAX_RESPONSE_BYTES) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };

    const encoding = String((res.headers && res.headers['content-encoding']) || '').trim().toLowerCase();
    let decoder = null;
    if (encoding && encoding !== 'identity') {
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        decoder = zlib.createGunzip();
      } else if (encoding === 'deflate') {
        decoder = zlib.createInflate();
      } else if (encoding === 'br' && typeof zlib.createBrotliDecompress === 'function') {
        decoder = zlib.createBrotliDecompress();
      } else {
        if (typeof res.resume === 'function') res.resume();
        const err = new Error(`Unsupported Content-Encoding: ${encoding}`);
        err.statusCode = 415;
        return done(reject, err);
      }
    }

    const contentLength = Number(res.headers && res.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      if (typeof res.destroy === 'function') res.destroy();
      const err = new Error('HTML page exceeds 10 MB limit');
      err.statusCode = 413;
      return done(reject, err);
    }

    const rawChunks = [];
    let rawTotal = 0;
    let decodedTotal = 0;
    const targetStream = decoder || res;

    res.on('data', (chunk) => {
      rawTotal += chunk.length;
      if (rawTotal > maxBytes) {
        if (typeof res.destroy === 'function') res.destroy();
        if (decoder) decoder.destroy();
        const err = new Error('HTML page exceeds 10 MB limit');
        err.statusCode = 413;
        return done(reject, err);
      }
    });

    targetStream.on('data', (chunk) => {
      decodedTotal += chunk.length;
      if (decodedTotal > maxBytes) {
        if (typeof res.destroy === 'function') res.destroy();
        if (decoder) decoder.destroy();
        const err = new Error('HTML page exceeds 10 MB limit');
        err.statusCode = 413;
        return done(reject, err);
      }
      rawChunks.push(chunk);
    });
    targetStream.on('end', () => {
      done(resolve, Buffer.concat(rawChunks).toString('utf8'));
    });
    targetStream.on('error', (err) => {
      if (typeof res.destroy === 'function') res.destroy();
      if (!err.statusCode) err.statusCode = 502;
      done(reject, err);
    });
    res.on('error', (err) => {
      if (decoder) decoder.destroy();
      if (!err.statusCode) err.statusCode = 502;
      done(reject, err);
    });
    if (decoder) {
      res.pipe(decoder);
    }
  });
}

function fetchViaPinnedHttp(url, lookupImpl, userAgent = 'MarkdownAPI-Starter/1.0.4') {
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
        'User-Agent': userAgent,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Encoding': 'identity'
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
        const err = new Error('URL did not return an HTML document.');
        err.statusCode = 400;
        return done(reject, err);
      }
      readHttpResponseWithLimit(res, MAX_RESPONSE_BYTES).then(
        (html) => done(resolve, { url: url.href, html }),
        (err) => done(reject, err)
      );
    });

    req.on('timeout', () => {
      req.destroy();
      const err = new Error('Request timed out after 15 seconds.');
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
  const url = validatePublicHttpUrl(urlInput instanceof URL ? urlInput.href : urlInput);
  const fetchImpl = typeof options === 'function' ? options : options.fetchImpl;
  const lookupImpl = typeof options === 'object' && options !== null ? options.lookupImpl : undefined;
  const userAgent = (typeof options === 'object' && options !== null && options.userAgent)
    || 'MarkdownAPI-Starter/1.0.4';

  if (!fetchImpl) {
    return fetchViaPinnedHttp(url, lookupImpl, userAgent);
  }
  if (process.env.NODE_ENV === 'production') {
    const err = new Error('Custom fetchImpl is disallowed in production because it cannot enforce socket-level IP pinning.');
    err.statusCode = 500;
    throw err;
  }

  // Always enforce DNS IP validation before calling an injected fetch implementation.
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!net.isIP(host)) {
    await new Promise((resolve, reject) => {
      pinnedLookup(lookupImpl || dns.lookup)(host, {}, (err) => (err ? reject(err) : resolve()));
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetchImpl(url.href, {
      signal: controller.signal,
      redirect: 'error',
      headers: { 'User-Agent': userAgent }
    });
    if (!response.ok) {
      const err = new Error(`Failed to fetch URL: ${response.status} ${response.statusText || ''}`.trim());
      err.statusCode = 502;
      throw err;
    }
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('text/') && !contentType.includes('application/xhtml+xml')) {
      const err = new Error('URL did not return an HTML document.');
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
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutErr = new Error('Request timed out after 15 seconds.');
      timeoutErr.statusCode = 504;
      throw timeoutErr;
    }
    if (!error.statusCode && error.name === 'TypeError') {
      error.statusCode = 502;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchHtml(url, options = {}) {
  const { html } = await fetchPublicHtml(url, options);
  return html;
}

function defaultOutputPath(url, cwd = process.cwd()) {
  const safeHost = url.hostname.replace(/[^a-z0-9.-]/gi, '-').replace(/^-+|-+$/g, '') || 'page';
  return path.join(cwd, `markdownapi-${safeHost}.md`);
}

function convertHtml(url, html) {
  const dom = new JSDOM(html, { url: url.href });
  try {
    const { classesToPreserve } = prepareDocumentForReadability(dom.window.document);
    const article = new Readability(dom.window.document, { classesToPreserve }).parse();
    if (!article || !article.content || article.textContent.trim().length < MIN_ARTICLE_TEXT_LENGTH) {
      throw new Error('Could not extract readable article content from this page.');
    }

    const cleanedHtml = stripNavigationBoilerplate(article.content, url.href, MIN_ARTICLE_TEXT_LENGTH);
    const markdown = turndown.turndown(cleanedHtml).trim();
    if (!markdown) {
      throw new Error('Could not produce Markdown from this page.');
    }
    const title = String(article.title || '').replace(/[\r\n]+/g, ' ').trim();
    const titledMarkdown = title ? `# ${title}\n\n${markdown}` : markdown;
    return { title, markdown: `${titledMarkdown}\n` };
  } finally {
    dom.window.close();
  }
}

function isInsideBaseDir(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveRealAncestor(targetPath) {
  let probe = targetPath;
  while (true) {
    try {
      return { exists: true, realPath: fsSync.realpathSync(probe) };
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) throw err;
      const parent = path.dirname(probe);
      if (parent === probe) return { exists: false, realPath: probe };
      probe = parent;
    }
  }
}

function resolveSafeOutputPath(cwd, targetArg, url, allowOutside = false) {
  const resolvedCwd = path.resolve(cwd);
  const outputPath = path.resolve(resolvedCwd, targetArg || defaultOutputPath(url, resolvedCwd));
  if (!allowOutside) {
    if (!isInsideBaseDir(resolvedCwd, outputPath)) {
      throw new Error('Output path must stay inside the current working directory (pass --allow-outside to override).');
    }
    const realCwd = fsSync.realpathSync(resolvedCwd);
    const parentCheck = resolveRealAncestor(path.dirname(outputPath));
    if (!parentCheck.exists || !isInsideBaseDir(realCwd, parentCheck.realPath)) {
      throw new Error('Output path resolves outside the current working directory via symlink/junction (pass --allow-outside to override).');
    }
    try {
      const targetStat = fsSync.lstatSync(outputPath);
      if (targetStat.isSymbolicLink() || !isInsideBaseDir(realCwd, fsSync.realpathSync(outputPath))) {
        throw new Error('Output path resolves outside the current working directory via symlink/junction (pass --allow-outside to override).');
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
  }
  return outputPath;
}

async function run(argv = process.argv.slice(2), options = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    const text = usage();
    (options.log || console.log)(text);
    return { help: true, text };
  }

  let allowOutside = Boolean(options.allowOutsideCwd);
  const positional = [];
  for (const arg of argv) {
    if (arg === '--allow-outside') {
      allowOutside = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}\n\n${usage()}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length < 1 || positional.length > 2) {
    throw new Error(usage());
  }
  const url = validatePublicHttpUrl(positional[0]);
  const cwd = options.cwd || process.cwd();
  const outputPath = resolveSafeOutputPath(cwd, positional[1], url, allowOutside);
  const html = await fetchHtml(url, {
    fetchImpl: options.fetchImpl,
    lookupImpl: options.lookupImpl
  });
  const result = convertHtml(url, html);
  await (options.writeFile || fs.writeFile)(outputPath, result.markdown, 'utf8');
  return { ...result, outputPath };
}

if (require.main === module) {
  run().then(
    (res) => {
      if (res && res.help) return;
      console.log(`Wrote${res.title ? ` “${res.title}”` : ''} to ${res.outputPath}`);
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    }
  );
}

module.exports = {
  MAX_RESPONSE_BYTES,
  MIN_ARTICLE_TEXT_LENGTH,
  convertHtml,
  createTurndownService,
  defaultOutputPath,
  fetchHtml,
  fetchPublicHtml,
  readHttpResponseWithLimit,
  isPrivateHostname,
  isPrivateIp,
  isPrivateIpv4,
  pinnedLookup,
  prepareDocumentForReadability,
  run,
  stripNavigationBoilerplate,
  usage,
  validatePublicHttpUrl
};
