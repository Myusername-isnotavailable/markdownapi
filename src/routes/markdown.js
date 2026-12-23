'use strict';

const express = require('express');
const { convertUrlToMarkdown } = require('../lib/converter');

function createMarkdownRouter(options = {}) {
  const router = express.Router();
  const fetchImpl = options.fetchImpl;
  const lookupImpl = options.lookupImpl;

  router.get('/', async (req, res) => {
    const url = req.query.url;
    if (typeof url !== 'string' || !url.trim()) {
      return res.status(400).json({
        error: 'Missing or invalid "url" query parameter. Usage: GET /api/markdown?url=https://example.com'
      });
    }

    try {
      const result = await convertUrlToMarkdown(url.trim(), { fetchImpl, lookupImpl });
      return res.json(result);
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) {
        console.error('Markdown conversion failed:', err.message);
        return res.status(status).json({ error: 'Failed to convert URL to markdown' });
      }
      return res.status(status).json({ error: err.message });
    }
  });

  return router;
}

module.exports = createMarkdownRouter;
