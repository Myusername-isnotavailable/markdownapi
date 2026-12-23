'use strict';

const express = require('express');
const { convertUrlToMarkdown } = require('../lib/converter');

function createMarkdownRouter(options = {}) {
  const router = express.Router();
  const fetchImpl = options.fetchImpl || global.fetch;

  router.get('/', async (req, res) => {
    const url = req.query.url;
    if (!url) {
      return res.status(400).json({
        error: 'Missing "url" query parameter. Usage: GET /api/markdown?url=https://example.com'
      });
    }

    try {
      const result = await convertUrlToMarkdown(url, { fetchImpl });
      return res.json(result);
    } catch (err) {
      const status = err.statusCode || 500;
      return res.status(status).json({ error: err.message });
    }
  });

  return router;
}

module.exports = createMarkdownRouter;
