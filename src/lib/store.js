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

const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 30_000;
const LOCK_POLL_MS = 15;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireProcessFileLock(filePath, options = {}) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${resolved}.lock`;
  const timeoutMs = Number.isInteger(options.lockTimeoutMs) && options.lockTimeoutMs > 0 ? options.lockTimeoutMs : LOCK_TIMEOUT_MS;
  const staleMs = Number.isInteger(options.staleLockMs) && options.staleLockMs > 0 ? options.staleLockMs : STALE_LOCK_MS;
  const lockToken = `${process.pid}:${crypto.randomUUID()}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, lockToken, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          if (fs.existsSync(lockPath) && fs.readFileSync(lockPath, 'utf8') === lockToken) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // best-effort ownership-verified cleanup
        }
      };
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          const st = fs.statSync(lockPath);
          if ((Date.now() - st.mtimeMs) > staleMs) {
            const retiredPath = `${lockPath}.stale.${crypto.randomUUID()}`;
            try {
              fs.renameSync(lockPath, retiredPath);
              const retiredStat = fs.statSync(retiredPath);
              if ((Date.now() - retiredStat.mtimeMs) <= staleMs) {
                try { fs.linkSync(retiredPath, lockPath); } catch {}
              }
              try { if (fs.existsSync(retiredPath)) fs.unlinkSync(retiredPath); } catch {}
            } catch {
              try {
                if (fs.existsSync(retiredPath)) fs.unlinkSync(retiredPath);
              } catch {
                // ignore cleanup failure
              }
            }
            continue;
          }
        } catch {
          // Lock vanished or unreadable; retry acquire
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for file lock on ${path.basename(resolved)}`);
        }
        await sleep(LOCK_POLL_MS);
        continue;
      }
      throw err;
    }
  }
}

function assertTrustedEndpointUrl(rawUrl, label = 'endpoint') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`Invalid ${label}: URL must be a non-empty string`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid ${label}: malformed URL`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`Unsafe ${label} protocol: require https (or loopback http for local tests)`);
  }
  return parsed.href.replace(/\/+$/, '');
}

function withFileLock(filePath, fn) {
  return runSerialized(fileQueues, path.resolve(filePath), async () => {
    const release = await acquireProcessFileLock(filePath);
    try {
      return await fn();
    } finally {
      release();
    }
  });
}

function withKeyLock(lockKey, fn) {
  return runSerialized(keyQueues, String(lockKey), fn);
}

async function readBoundedText(res, maxBytes = 262_144) {
  const contentLength = res.headers && typeof res.headers.get === 'function'
    ? Number(res.headers.get('content-length'))
    : Number.NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel().catch(() => {});
    }
    throw new Error(`Upstream response exceeds ${maxBytes} byte limit`);
  }
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Upstream response exceeds ${maxBytes} byte limit`);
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
        throw new Error(`Upstream response exceeds ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readBoundedJson(res, maxBytes = 262_144) {
  const text = await readBoundedText(res, maxBytes);
  return JSON.parse(text);
}

module.exports = {
  readJsonStrict,
  writeJsonAtomic,
  withFileLock,
  withKeyLock,
  acquireProcessFileLock,
  assertTrustedEndpointUrl,
  readBoundedText,
  readBoundedJson
};
