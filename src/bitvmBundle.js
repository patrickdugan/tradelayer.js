const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function normalizeHex(v) {
  return String(v || '').trim().toLowerCase();
}

const MAX_BUNDLE_BYTES = 10 * 1024 * 1024; // 10 MiB

function defaultBundlePath() {
  return process.env.TL_BITVM_BUNDLE_PATH
    || path.resolve(__dirname, '..', 'bitvm3', 'utxo_referee', 'artifacts', 'm1_challenge_bundle_latest.json');
}

function getAllowedBundleDir() {
  return path.resolve(process.env.TL_BITVM_BUNDLE_DIR || path.dirname(defaultBundlePath()));
}

function isPathInsideDir(targetPath, allowedDir) {
  const rel = path.relative(allowedDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function loadBundleFromPath(p) {
  if (typeof p !== 'string' || !p.trim() || p.includes('\0')) {
    throw new Error('Invalid bundle path');
  }
  const abs = path.resolve(p);
  if (path.extname(abs).toLowerCase() !== '.json') {
    throw new Error('Bundle path must point to a .json artifact');
  }
  const allowArbitrary = String(process.env.TL_BITVM_ALLOW_ARBITRARY_BUNDLE_PATH || '').trim() === '1';
  if (!allowArbitrary) {
    const allowedDir = getAllowedBundleDir();
    if (!isPathInsideDir(abs, allowedDir)) {
      throw new Error('Bundle path escapes allowed bundle directory');
    }
  }
  const stat = fs.statSync(abs);
  if (!stat.isFile()) {
    throw new Error('Bundle path must be a regular file');
  }
  if (stat.size > MAX_BUNDLE_BYTES) {
    throw new Error('Bundle artifact exceeds maximum allowed size');
  }
  const raw = fs.readFileSync(abs, 'utf8');
  const parsed = JSON.parse(raw);
  return { abs, parsed };
}

function computeBundleHash(bundleDoc) {
  const copy = { ...(bundleDoc || {}) };
  delete copy.bundleHash;
  return sha256Hex(JSON.stringify(copy));
}

async function verifyBundleHash(expectedBundleHash, explicitPath = '') {
  const want = normalizeHex(expectedBundleHash);
  if (!want || !/^[0-9a-f]{64}$/.test(want)) {
    return { valid: false, reason: 'Missing or invalid bundleHash' };
  }

  const bundlePath = explicitPath || defaultBundlePath();
  try {
    const { abs, parsed } = loadBundleFromPath(bundlePath);
    const declared = normalizeHex(parsed.bundleHash);
    const computed = normalizeHex(computeBundleHash(parsed));

    if (!declared) {
      return { valid: false, reason: 'Bundle has no bundleHash' };
    }
    if (declared !== computed) {
      return { valid: false, reason: 'Bundle hash self-check failed' };
    }
    if (declared !== want) {
      return { valid: false, reason: 'Provided bundleHash does not match artifact' };
    }

    return {
      valid: true,
      bundlePath: abs,
      bundleHash: declared,
      selectedBucketPct: Number(parsed.selectedBucketPct || 0),
      sourceHashes: parsed.sourceHashes || {}
    };
  } catch (e) {
    return { valid: false, reason: `Bundle load/verify failed: ${String(e?.message || e || 'unknown')}` };
  }
}

module.exports = { verifyBundleHash, computeBundleHash };
