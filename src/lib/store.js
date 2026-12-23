'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const fileQueues = new Map();
const keyQueues = new Map();

function readJsonStrict(filePath, fallbackFactory = () => ({})) {
  if (!fs.existsSync(filePath)) {
    return fallbackFactory();
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) {
    return fallbackFactory();
  }
  return JSON.parse(raw);
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup
      }
    }
  }
}

function runSerialized(map, key, fn) {
  const prev = map.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => {
      if (map.get(key) === tail) map.delete(key);
    },
    () => {
      if (map.get(key) === tail) map.delete(key);
    }
  );
  map.set(key, tail);
  return next;
}

function withFileLock(filePath, fn) {
  return runSerialized(fileQueues, path.resolve(filePath), fn);
}

function withKeyLock(lockKey, fn) {
  return runSerialized(keyQueues, String(lockKey), fn);
}

module.exports = {
  readJsonStrict,
  writeJsonAtomic,
  withFileLock,
  withKeyLock
};
