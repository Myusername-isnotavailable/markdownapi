'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const starter = require('../skills/markdownapi-starter/scripts/convert-url');

const fixture = (name) => fs.readFile(path.join(__dirname, 'fixtures', name), 'utf8');

test('converts a readable fixture into clean Markdown', async () => {
  const result = starter.convertHtml(
    new URL('https://example.com/articles/readable'),
    await fixture('article.html')
  );

  assert.equal(result.title, 'Readable Test Article');
  assert.match(result.markdown, /# Readable Test Article/);
  assert.match(result.markdown, /\*\*useful detail\*\*/);
  assert.doesNotMatch(result.markdown, /Ignore this navigation/);
  assert.match(result.markdown, /(?:- |\*\s+)First point/);
});

test('rejects a page without readable article content', async () => {
  const html = await fixture('empty.html');
  assert.throws(
    () => starter.convertHtml(new URL('https://example.com/empty'), html),
    /Could not extract readable article content/
  );
});

test('rejects non-public or invalid URLs without fetching them', () => {
  assert.throws(() => starter.validatePublicHttpUrl('not a URL'), /valid absolute HTTP/);
  assert.throws(() => starter.validatePublicHttpUrl('ftp://example.com/file'), /Only HTTP and HTTPS/);
  assert.throws(() => starter.validatePublicHttpUrl('http://localhost:3000'), /Only public URLs/);
  assert.throws(() => starter.validatePublicHttpUrl('http://127.0.0.1/admin'), /Only public URLs/);
  assert.throws(() => starter.validatePublicHttpUrl('http://169.254.169.254/latest/meta-data'), /Only public URLs/);
});

test('rejects private IPv6 literals without fetching them', () => {
  for (const url of [
    'http://[::1]/admin',
    'http://[::]/admin',
    'http://[::127.0.0.1]/admin',
    'http://[::ffff:127.0.0.1]/admin',
    'http://[::ffff:7f00:1]/admin',
    'http://[fc00::1]/admin',
    'http://[fd12:3456::1]/admin',
    'http://[fe80::1]/admin',
    'http://[febf::1]/admin'
  ]) {
    assert.throws(() => starter.validatePublicHttpUrl(url), /Only public URLs/, url);
  }
});

test('writes exactly one output file using an injected fixed HTML response', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownapi-starter-'));
  const outputPath = path.join(tempDir, 'article.md');
  const html = await fixture('article.html');
  const fetchImpl = async () => new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });

  const result = await starter.run(['https://example.com/articles/readable', outputPath], { fetchImpl });
  assert.equal(result.outputPath, outputPath);
  assert.match(await fs.readFile(outputPath, 'utf8'), /Readable Test Article/);
  assert.deepEqual((await fs.readdir(tempDir)).sort(), ['article.md']);
});
