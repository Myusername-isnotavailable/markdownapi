'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const skillRoot = path.join(__dirname, '..', 'skills', 'markdownapi-starter');

test('portable Starter skill declares exactly the runtime dependencies its CLI imports', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(skillRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.engines.node, '>=18');
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    '@mozilla/readability',
    'jsdom',
    'turndown'
  ]);
  assert.ok(fs.existsSync(path.join(skillRoot, 'package-lock.json')), 'package-lock.json must be shipped for npm ci');
});
