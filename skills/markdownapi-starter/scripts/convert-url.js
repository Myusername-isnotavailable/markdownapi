#!/usr/bin/env node
'use strict';

const fs = require('fs/promises');
const path = require('path');
const { JSDOM } = require('jsdom');
const { Readability } = require('@mozilla/readability');
const TurndownService = require('turndown');

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MIN_ARTICLE_TEXT_LENGTH = 80;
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

function extractCodeLanguage(pre) {
  const code = pre.querySelector('code');
  const rawDataLang =
    pre.getAttribute('data-language') ||
    pre.getAttribute('data-nb-lang') ||
    pre.getAttribute('data-lang') ||
    (code && (code.getAttribute('data-language') || code.getAttribute('data-nb-lang') || code.getAttribute('data-lang'))) ||
    '';
  const cleanedData = rawDataLang.trim().toLowerCase();
  if (/^[a-z0-9_+-]+$/.test(cleanedData)) return cleanedData;

  const classHint = `${code ? code.className : ''} ${pre.className || ''}`;
  const match = classHint.match(/(?:^|\s)(?:language|lang)-([a-z0-9_+-]+)/i);
  return match ? match[1].toLowerCase() : '';
}

/**
 * Strip nav/header boilerplate and preserve code block line breaks and language classes through Readability.
 */
function prepareDocumentForReadability(document) {
  stripPreReadabilityBoilerplate(document);
  for (const link of document.querySelectorAll('a[title]')) {
    link.removeAttribute('title');
  }
  const classesToPreserve = new Set();

  for (const pre of document.querySelectorAll('pre')) {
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
    'Usage: node scripts/convert-url.js <public-http-url> [output-file]',
    '',
    'Fetches one public HTML page and writes clean Markdown.',
    'The optional output-file defaults to markdownapi-<hostname>.md in the current directory.'
  ].join('\n');
}

function validatePublicHttpUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('URL must be a valid absolute HTTP or HTTPS URL.');
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Only HTTP and HTTPS URLs are supported.');
  }
  if (url.username || url.password) {
    throw new Error('URLs with embedded credentials are not supported.');
  }
  if (isPrivateHostname(url.hostname)) {
    throw new Error('Only public URLs are supported.');
  }
  return url;
}

function isPrivateHostname(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::' || host === '::1' || host.endsWith('.localhost')) return true;
  if (isPrivateIpv4(host)) return true;
  if (host.startsWith('::ffff:')) return isPrivateIpv4(mappedIpv4(host.slice('::ffff:'.length)));
  if (host.startsWith('::')) return isPrivateIpv4(mappedIpv4(host.slice(2)));

  const firstSegment = Number.parseInt(host.split(':', 1)[0], 16);
  if (Number.isFinite(firstSegment) && firstSegment >= 0xfc00 && firstSegment <= 0xfdff) return true;
  return Number.isFinite(firstSegment) && firstSegment >= 0xfe80 && firstSegment <= 0xfebf;
}

function isPrivateIpv4(host) {
  if (/^127\./.test(host) || /^0\./.test(host) || /^10\./.test(host) || /^169\.254\./.test(host) || /^192\.168\./.test(host)) return true;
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

function defaultOutputPath(url, cwd = process.cwd()) {
  const safeHost = url.hostname.replace(/[^a-z0-9.-]/gi, '-').replace(/^-+|-+$/g, '') || 'page';
  return path.join(cwd, `markdownapi-${safeHost}.md`);
}

function convertHtml(url, html) {
  const dom = new JSDOM(html, { url: url.href });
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
  const title = article.title || '';
  const titledMarkdown = title ? `# ${title}\n\n${markdown}` : markdown;
  return { title, markdown: `${titledMarkdown}\n` };
}

async function fetchHtml(url, fetchImpl = global.fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      redirect: 'error',
      headers: { 'User-Agent': 'MarkdownAPI-Starter/1.0' }
    });
    if (!response.ok) {
      throw new Error(`Request failed with HTTP ${response.status}.`);
    }
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
      throw new Error('URL did not return an HTML document.');
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
      throw new Error('Page is larger than the 10 MB Starter limit.');
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_RESPONSE_BYTES) {
      throw new Error('Page is larger than the 10 MB Starter limit.');
    }
    return Buffer.from(buffer).toString('utf8');
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Request timed out after 15 seconds.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function run(argv = process.argv.slice(2), options = {}) {
  if (argv.length < 1 || argv.length > 2 || argv[0] === '--help' || argv[0] === '-h') {
    throw new Error(usage());
  }
  const url = validatePublicHttpUrl(argv[0]);
  const cwd = options.cwd || process.cwd();
  const outputPath = path.resolve(cwd, argv[1] || defaultOutputPath(url, cwd));
  const html = await fetchHtml(url, options.fetchImpl);
  const result = convertHtml(url, html);
  await (options.writeFile || fs.writeFile)(outputPath, result.markdown, 'utf8');
  return { ...result, outputPath };
}

if (require.main === module) {
  run().then(
    ({ title, outputPath }) => console.log(`Wrote${title ? ` “${title}”` : ''} to ${outputPath}`),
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
  isPrivateHostname,
  isPrivateIpv4,
  mappedIpv4,
  prepareDocumentForReadability,
  run,
  stripNavigationBoilerplate,
  usage,
  validatePublicHttpUrl
};
