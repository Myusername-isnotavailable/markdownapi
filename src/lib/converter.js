'use strict';

const { JSDOM } = require('jsdom');
const { Readability } = require('@mozilla/readability');
const {
  createTurndownService,
  fetchPublicHtml: starterFetchPublicHtml,
  isPrivateHostname,
  isPrivateIp,
  pinnedLookup,
  prepareDocumentForReadability,
  stripNavigationBoilerplate,
  validatePublicHttpUrl
} = require('../../skills/markdownapi-starter/scripts/convert-url');

const MIN_ARTICLE_TEXT_LENGTH = 40;
const API_USER_AGENT = 'MarkdownAPI/1.1 (+https://github.com/Myusername-isnotavailable/markdownapi)';
const MAX_CONCURRENT_CONVERSIONS = Math.max(1, Number.parseInt(process.env.MAX_CONCURRENT_CONVERSIONS || '4', 10) || 4);
const MAX_QUEUED_CONVERSIONS = Math.max(1, Number.parseInt(process.env.MAX_QUEUED_CONVERSIONS || '12', 10) || 12);

let activeConversions = 0;
const conversionWaiters = [];

function acquireConversionSlot() {
  if (activeConversions < MAX_CONCURRENT_CONVERSIONS) {
    activeConversions += 1;
    return Promise.resolve();
  }
  if (conversionWaiters.length >= MAX_QUEUED_CONVERSIONS) {
    const err = new Error('Server busy, too many concurrent conversions');
    err.statusCode = 503;
    return Promise.reject(err);
  }
  return new Promise((resolve) => conversionWaiters.push(resolve));
}

function releaseConversionSlot() {
  const next = conversionWaiters.shift();
  if (next) {
    next();
  } else if (activeConversions > 0) {
    activeConversions -= 1;
  }
}

const turndown = createTurndownService();

async function fetchPublicHtml(urlInput, options = {}) {
  const normalized = typeof options === 'function' ? { fetchImpl: options } : options;
  return starterFetchPublicHtml(urlInput, {
    ...normalized,
    userAgent: API_USER_AGENT
  });
}

function htmlToMarkdown(urlHref, html) {
  const dom = new JSDOM(html, { url: urlHref });
  try {
    const { classesToPreserve } = prepareDocumentForReadability(dom.window.document);
    const article = new Readability(dom.window.document, { classesToPreserve }).parse();
    if (!article || !article.content || article.textContent.trim().length < MIN_ARTICLE_TEXT_LENGTH) {
      const err = new Error('Could not extract content from this page');
      err.statusCode = 422;
      throw err;
    }

    const cleanedHtml = stripNavigationBoilerplate(article.content, urlHref, MIN_ARTICLE_TEXT_LENGTH);
    const markdown = turndown.turndown(cleanedHtml).trim();
    const wordCount = markdown.split(/\s+/).filter(Boolean).length;
    const title = String(article.title || '').replace(/[\r\n]+/g, ' ').trim();
    return {
      url: urlHref,
      title,
      excerpt: article.excerpt || '',
      wordCount,
      markdown,
      contentLength: markdown.length,
      fetchedAt: new Date().toISOString()
    };
  } finally {
    dom.window.close();
  }
}

async function convertUrlToMarkdown(urlInput, options = {}) {
  await acquireConversionSlot();
  try {
    const { url, html } = await fetchPublicHtml(urlInput, options);
    return htmlToMarkdown(url, html);
  } finally {
    releaseConversionSlot();
  }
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
