'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const BigNumber = require('bignumber.js');
const db = require('./db.js');
const {
  DEFAULT_VERIFY_TIMEOUT_MS,
  DEFAULT_MAGIC_ASCII,
  DEFAULT_VOCAB_BITS,
  sha256Hex,
  normalizeHex64,
  parseReqBytes,
  parseYBytes,
  decodeSettlementHeaderTokens,
  runCpVerify,
} = require('./flashproveVerifier.js');

const TX_TYPE_INF_ESCROW_CREATE = 36; // 0x24
const TX_TYPE_INF_SETTLE = 37; // 0x25
const BINARY_FRAME_VERSION = 0x01;
const MARKER_BYTES = Buffer.from('tl', 'ascii'); // 0x74 0x6c

const SLOT_ID_FLASHPROVE = 1;
const POLICY_MODE_FIXED = 1;
const POLICY_MODE_PROMPT_BOUND = 2;

const MAX_OP_RETURN_BYTES = 80;
const INF_ESCROW_CREATE_FRAME_LEN = 50; // "tl"(2) + ver(1) + type(1) + prop(4) + amt(8) + slot(1) + mode(1) + policyHash(32)
const INF_SETTLE_FRAME_LEN = 76; // "tl"(2) + ver(1) + type(1) + escrowId(32) + nonce(8) + bundleHash(32)

const SATS_PER_TOKEN = 100_000_000n;
const MAX_U64 = (1n << 64n) - 1n;
const MAX_PAYOUTS = 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024; // 1 MiB
const MAX_POLICY_BYTES = 256 * 1024; // 256 KiB
const MAX_REQ_BYTES = 1024 * 1024; // 1 MiB
const MAX_PROOF_BYTES = 256 * 1024 * 1024; // 256 MiB

const ESCROW_DB_PREFIX = 'inf_escrow:';
const ESCROW_ID_DOMAIN = Buffer.from('TL-INF-ESCROW-V1\0', 'ascii');

/**
 * Deterministic recursive canonical JSON stringification (sorted object keys, no whitespace).
 */
function canonicalizeValue(value) {
  if (value === null) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Non-finite number in canonical JSON');
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'bigint') {
    return value.toString(10);
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).sort();
    for (const k of keys) {
      if (value[k] === undefined) continue;
      out[k] = canonicalizeValue(value[k]);
    }
    return out;
  }
  throw new Error(`Unsupported value type in canonical JSON: ${typeof value}`);
}

function canonicalJsonString(value) {
  return JSON.stringify(canonicalizeValue(value));
}

function canonicalJsonBytes(value) {
  return Buffer.from(canonicalJsonString(value), 'utf8');
}

/**
 * Convert a positive token amount (number or decimal string, <= 8 decimal places)
 * into exact integer satoshis (`BigInt`) with strict uint64 overflow protection.
 */
function toExactSats(amount) {
  if (typeof amount === 'bigint') {
    if (amount <= 0n || amount > MAX_U64) {
      throw new Error(`Amount out of range: ${amount}`);
    }
    return amount;
  }
  if (typeof amount !== 'number' && typeof amount !== 'string') {
    throw new Error(`Invalid amount type: ${typeof amount}`);
  }
  if (typeof amount === 'number' && (!Number.isFinite(amount) || amount <= 0)) {
    throw new Error(`Invalid numeric amount: ${amount}`);
  }
  const str = typeof amount === 'number' ? new BigNumber(amount).toFixed() : amount.trim();
  if (!/^[0-9]+(?:\.[0-9]{1,8})?$/.test(str)) {
    throw new Error(`Amount must be positive with at most 8 decimal places: ${amount}`);
  }
  const [wholePart, fracPart = ''] = str.split('.');
  const paddedFrac = fracPart.padEnd(8, '0');
  const sats = BigInt(wholePart) * SATS_PER_TOKEN + BigInt(paddedFrac);
  if (sats <= 0n || sats > MAX_U64) {
    throw new Error(`Amount satoshis out of uint64 bounds: ${amount}`);
  }
  return sats;
}

/**
 * Convert exact BigInt satoshis back into a JavaScript token number (<= 8 decimal places).
 */
function fromExactSats(satsBig) {
  const s = typeof satsBig === 'bigint' ? satsBig : BigInt(satsBig);
  if (s < 0n || s > MAX_U64) {
    throw new Error(`Sats out of uint64 bounds: ${satsBig}`);
  }
  const whole = s / SATS_PER_TOKEN;
  const frac = s % SATS_PER_TOKEN;
  if (frac === 0n) {
    return Number(whole);
  }
  const fracStr = frac.toString(10).padStart(8, '0').replace(/0+$/, '');
  return Number(`${whole.toString(10)}.${fracStr}`);
}

/**
 * Validate and normalize canonical sorted `payouts` array (`[{ address, amount }, ...]`).
 * Rejects unsorted arrays, duplicate addresses, extra keys, non-positive amounts, or u64 overflow.
 */
function parseAndValidatePayouts(payouts, { requireSorted = true } = {}) {
  if (!Array.isArray(payouts) || payouts.length === 0) {
    return { valid: false, reason: 'manifest.payouts must be a non-empty array' };
  }
  if (payouts.length > MAX_PAYOUTS) {
    return { valid: false, reason: `manifest.payouts exceeds max count ${MAX_PAYOUTS}` };
  }

  const normalized = [];
  const seen = new Set();
  let totalSats = 0n;

  for (let i = 0; i < payouts.length; i++) {
    const entry = payouts[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { valid: false, reason: `payout[${i}] must be an object` };
    }
    const keys = Object.keys(entry);
    if (keys.length !== 2 || !Object.prototype.hasOwnProperty.call(entry, 'address') || !Object.prototype.hasOwnProperty.call(entry, 'amount')) {
      return { valid: false, reason: `payout[${i}] must have exact keys {address, amount}` };
    }
    const addr = entry.address;
    if (typeof addr !== 'string' || addr.length < 4 || addr.length > 128 || /[\s\x00-\x1f\x7f]/.test(addr)) {
      return { valid: false, reason: `payout[${i}] has invalid address` };
    }
    if (seen.has(addr)) {
      return { valid: false, reason: `Duplicate payout address: ${addr}` };
    }
    seen.add(addr);

    if (requireSorted && i > 0 && !(normalized[i - 1].address < addr)) {
      return {
        valid: false,
        reason: `manifest.payouts is not canonically sorted ascending by address at index ${i}`,
      };
    }

    let amountSats;
    try {
      amountSats = toExactSats(entry.amount);
    } catch (err) {
      return { valid: false, reason: `payout[${i}] invalid amount: ${err.message}` };
    }

    if (totalSats > MAX_U64 - amountSats) {
      return { valid: false, reason: 'Integer overflow summing payout amounts' };
    }
    totalSats += amountSats;

    normalized.push({
      address: addr,
      amount: fromExactSats(amountSats),
      amount_sats: amountSats,
    });
  }

  if (!requireSorted) {
    normalized.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  }

  const canonicalItems = normalized.map(({ address, amount }) => ({ address, amount }));
  const canonicalBytes = Buffer.from(JSON.stringify(canonicalItems), 'utf8');
  const payoutCommitment = sha256Hex(canonicalBytes);

  return {
    valid: true,
    payouts: normalized,
    canonicalItems,
    canonicalBytes,
    payoutCommitment,
    totalSats,
    totalAmount: fromExactSats(totalSats),
  };
}

function canonicalPayoutsBytes(payouts) {
  const parsed = parseAndValidatePayouts(payouts, { requireSorted: false });
  if (!parsed.valid) {
    throw new Error(parsed.reason);
  }
  return parsed.canonicalBytes;
}

function computePayoutCommitment(payouts) {
  return sha256Hex(canonicalPayoutsBytes(payouts));
}

function computePolicyHash(policyBytesOrObj) {
  const buf = Buffer.isBuffer(policyBytesOrObj)
    ? policyBytesOrObj
    : canonicalJsonBytes(policyBytesOrObj);
  return sha256Hex(buf);
}

function computeBundleHash(manifestBytesOrObj) {
  const buf = Buffer.isBuffer(manifestBytesOrObj)
    ? manifestBytesOrObj
    : canonicalJsonBytes(manifestBytesOrObj);
  return sha256Hex(buf);
}

function computeReqNullifier(reqBytes, yBytes) {
  if (!Buffer.isBuffer(reqBytes) || !Buffer.isBuffer(yBytes)) {
    throw new Error('reqBytes and yBytes must be Buffers');
  }
  return sha256Hex(Buffer.concat([reqBytes, yBytes]));
}

/**
 * Deterministic 32-byte escrow_id from on-chain INF_ESCROW_CREATE fields.
 */
function computeEscrowId({
  txid,
  sender,
  property_id,
  amount_sats,
  slot_id = SLOT_ID_FLASHPROVE,
  policy_mode,
  escrow_policy_hash,
}) {
  if (typeof txid !== 'string' || txid.length === 0) {
    throw new Error('txid is required to compute deterministic escrow_id');
  }
  if (typeof sender !== 'string' || sender.length === 0) {
    throw new Error('sender is required to compute deterministic escrow_id');
  }
  const policyHashHex = normalizeHex64(escrow_policy_hash);
  if (!policyHashHex) {
    throw new Error('escrow_policy_hash must be 64-char hex');
  }
  const sats = typeof amount_sats === 'bigint' ? amount_sats : BigInt(amount_sats);
  const fixed = Buffer.alloc(4 + 8 + 1 + 1 + 32);
  fixed.writeUInt32BE(Number(property_id) >>> 0, 0);
  fixed.writeBigUInt64BE(sats, 4);
  fixed.writeUInt8(Number(slot_id) & 0xff, 12);
  fixed.writeUInt8(Number(policy_mode) & 0xff, 13);
  Buffer.from(policyHashHex, 'hex').copy(fixed, 14);

  const hash = crypto.createHash('sha256');
  hash.update(ESCROW_ID_DOMAIN);
  hash.update(Buffer.from(txid.toLowerCase(), 'utf8'));
  hash.update(Buffer.from([0]));
  hash.update(Buffer.from(sender, 'utf8'));
  hash.update(Buffer.from([0]));
  hash.update(fixed);
  return hash.digest('hex');
}

/**
 * Encode `INF_ESCROW_CREATE` (type 36 / 0x24) as a 50-byte binary OP_RETURN push (`<= 80` B).
 * Layout:
 *   "tl"(2) || 0x01(1) || 0x24(1) || property_id(u32be) || amount_sats(u64be) || slot_id(u8) || policy_mode(u8) || escrow_policy_hash(32)
 */
function encodeInfEscrowCreate(params) {
  const propertyId = Number(params.property_id ?? params.propertyId);
  if (!Number.isInteger(propertyId) || propertyId <= 0 || propertyId > 0xffffffff) {
    throw new Error(`Invalid property_id: ${params.property_id ?? params.propertyId}`);
  }
  const amountSats =
    params.amount_sats !== undefined
      ? BigInt(params.amount_sats)
      : toExactSats(params.amount);
  if (amountSats <= 0n || amountSats > MAX_U64) {
    throw new Error(`Invalid escrow amount_sats: ${amountSats}`);
  }
  const slotId = Number(params.slot_id ?? params.slotId ?? SLOT_ID_FLASHPROVE);
  if (!Number.isInteger(slotId) || slotId < 0 || slotId > 0xff) {
    throw new Error(`Invalid slot_id: ${slotId}`);
  }
  const policyMode = Number(params.policy_mode ?? params.policyMode);
  if (policyMode !== POLICY_MODE_FIXED && policyMode !== POLICY_MODE_PROMPT_BOUND) {
    throw new Error(`Invalid policy_mode: ${policyMode} (expected 1 or 2)`);
  }
  const policyHashHex = normalizeHex64(params.escrow_policy_hash ?? params.escrowPolicyHash);
  if (!policyHashHex) {
    throw new Error('escrow_policy_hash must be a 64-char hex SHA-256 digest');
  }

  const buf = Buffer.alloc(INF_ESCROW_CREATE_FRAME_LEN);
  MARKER_BYTES.copy(buf, 0);
  buf.writeUInt8(BINARY_FRAME_VERSION, 2);
  buf.writeUInt8(TX_TYPE_INF_ESCROW_CREATE, 3);
  buf.writeUInt32BE(propertyId >>> 0, 4);
  buf.writeBigUInt64BE(amountSats, 8);
  buf.writeUInt8(slotId & 0xff, 16);
  buf.writeUInt8(policyMode & 0xff, 17);
  Buffer.from(policyHashHex, 'hex').copy(buf, 18);

  if (buf.length > MAX_OP_RETURN_BYTES) {
    throw new Error(`INF_ESCROW_CREATE exceeds 80-byte OP_RETURN limit (${buf.length} bytes)`);
  }
  return buf;
}

function stripBinPrefix(input) {
  if (Buffer.isBuffer(input)) {
    if (input.length >= 2 && input[0] === 0x74 && input[1] === 0x6c) {
      return input.subarray(2);
    }
    return input;
  }
  if (typeof input === 'string') {
    const hex = input.startsWith('bin:') ? input.slice(4) : input;
    if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) {
      throw new Error('Invalid hex payload for binary frame');
    }
    const buf = Buffer.from(hex, 'hex');
    if (buf.length >= 2 && buf[0] === 0x74 && buf[1] === 0x6c) {
      return buf.subarray(2);
    }
    return buf;
  }
  throw new Error('Unsupported binary payload input type');
}

function decodeInfEscrowCreate(input) {
  try {
    const body = stripBinPrefix(input);
    const expectedBodyLen = INF_ESCROW_CREATE_FRAME_LEN - 2; // 48 bytes after "tl"
    if (body.length !== expectedBodyLen) {
      return {
        malformed: true,
        reason: `INF_ESCROW_CREATE payload length ${body.length} != expected ${expectedBodyLen}`,
      };
    }
    const version = body.readUInt8(0);
    const txType = body.readUInt8(1);
    if (version !== BINARY_FRAME_VERSION || txType !== TX_TYPE_INF_ESCROW_CREATE) {
      return {
        malformed: true,
        reason: `INF_ESCROW_CREATE header mismatch (version=${version}, txType=${txType})`,
      };
    }
    const property_id = body.readUInt32BE(2);
    const amount_sats = body.readBigUInt64BE(6);
    const slot_id = body.readUInt8(14);
    const policy_mode = body.readUInt8(15);
    const escrow_policy_hash = body.subarray(16, 48).toString('hex');

    return {
      malformed: false,
      version,
      txType,
      property_id,
      propertyId: property_id,
      amount_sats: amount_sats.toString(10),
      amount: fromExactSats(amount_sats),
      slot_id,
      policy_mode,
      escrow_policy_hash,
    };
  } catch (err) {
    return { malformed: true, reason: err.message };
  }
}

/**
 * Encode `INF_SETTLE` (type 37 / 0x25) as a 76-byte binary OP_RETURN push (`<= 80` B).
 * Layout:
 *   "tl"(2) || 0x01(1) || 0x25(1) || escrow_id(32) || nonce(u64be) || bundle_hash(32)
 */
function encodeInfSettle(params) {
  const escrowIdHex = normalizeHex64(params.escrow_id ?? params.escrowId);
  if (!escrowIdHex) {
    throw new Error('escrow_id must be a 64-char hex digest');
  }
  const nonceBig =
    typeof params.nonce === 'bigint' ? params.nonce : BigInt(params.nonce);
  if (nonceBig <= 0n || nonceBig > MAX_U64) {
    throw new Error(`Invalid INF_SETTLE nonce: ${params.nonce}`);
  }
  const bundleHashHex = normalizeHex64(params.bundle_hash ?? params.bundleHash);
  if (!bundleHashHex) {
    throw new Error('bundle_hash must be a 64-char hex SHA-256 digest');
  }

  const buf = Buffer.alloc(INF_SETTLE_FRAME_LEN);
  MARKER_BYTES.copy(buf, 0);
  buf.writeUInt8(BINARY_FRAME_VERSION, 2);
  buf.writeUInt8(TX_TYPE_INF_SETTLE, 3);
  Buffer.from(escrowIdHex, 'hex').copy(buf, 4);
  buf.writeBigUInt64BE(nonceBig, 36);
  Buffer.from(bundleHashHex, 'hex').copy(buf, 44);

  if (buf.length > MAX_OP_RETURN_BYTES) {
    throw new Error(`INF_SETTLE exceeds 80-byte OP_RETURN limit (${buf.length} bytes)`);
  }
  return buf;
}

function decodeInfSettle(input) {
  try {
    const body = stripBinPrefix(input);
    const expectedBodyLen = INF_SETTLE_FRAME_LEN - 2; // 74 bytes after "tl"
    if (body.length !== expectedBodyLen) {
      return {
        malformed: true,
        reason: `INF_SETTLE payload length ${body.length} != expected ${expectedBodyLen}`,
      };
    }
    const version = body.readUInt8(0);
    const txType = body.readUInt8(1);
    if (version !== BINARY_FRAME_VERSION || txType !== TX_TYPE_INF_SETTLE) {
      return {
        malformed: true,
        reason: `INF_SETTLE header mismatch (version=${version}, txType=${txType})`,
      };
    }
    const escrow_id = body.subarray(2, 34).toString('hex');
    const nonceBig = body.readBigUInt64BE(34);
    const bundle_hash = body.subarray(42, 74).toString('hex');

    return {
      malformed: false,
      version,
      txType,
      escrow_id,
      nonce: nonceBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(nonceBig) : nonceBig.toString(10),
      nonce_str: nonceBig.toString(10),
      bundle_hash,
    };
  } catch (err) {
    return { malformed: true, reason: err.message };
  }
}

/**
 * Wrap a raw data buffer in a standard Bitcoin OP_RETURN scriptPubKey (`<= 80` B push).
 */
function buildOpReturnScriptHex(dataBuf) {
  if (!Buffer.isBuffer(dataBuf)) {
    throw new Error('dataBuf must be a Buffer');
  }
  if (dataBuf.length === 0 || dataBuf.length > MAX_OP_RETURN_BYTES) {
    throw new Error(`OP_RETURN data length ${dataBuf.length} must be in 1..${MAX_OP_RETURN_BYTES}`);
  }
  if (dataBuf.length <= 75) {
    return Buffer.concat([Buffer.from([0x6a, dataBuf.length]), dataBuf]).toString('hex');
  }
  return Buffer.concat([Buffer.from([0x6a, 0x4c, dataBuf.length]), dataBuf]).toString('hex');
}

function getDefaultSidecarDir() {
  return process.env.TL_INF_SIDECAR_DIR || path.join(__dirname, '..', 'sidecar-bundles');
}

function getDefaultCpVerifyBin() {
  return (
    process.env.TL_FLASHPROVE_CP_VERIFY_BIN ||
    path.join(__dirname, '..', 'deps', 'FlashProve', 'bin', 'cp_verify')
  );
}

function safeReadRegularFile(filePath, maxBytes, label) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return { ok: false, reason: `Missing sidecar ${label}` };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { ok: false, reason: `Sidecar ${label} must be a regular non-symlink file` };
  }
  if (stat.size > maxBytes) {
    return { ok: false, reason: `Sidecar ${label} exceeds max size ${maxBytes} bytes` };
  }
  try {
    return { ok: true, data: fs.readFileSync(filePath) };
  } catch (err) {
    return { ok: false, reason: `Unreadable sidecar ${label}: ${err.message}` };
  }
}

function safeCheckDirectory(dirPath, label) {
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch {
    return { ok: false, reason: `Missing sidecar ${label} directory` };
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return { ok: false, reason: `Sidecar ${label} must be a regular non-symlink directory` };
  }
  return { ok: true };
}

/**
 * Consensus DB persistence for Slot 0x01 inference escrows.
 */
async function getEscrow(escrowId) {
  const id = normalizeHex64(escrowId);
  if (!id) return null;
  const consensusDb = await db.getDatabase('consensus');
  const doc = await consensusDb.findOneAsync({ _id: `${ESCROW_DB_PREFIX}${id}` });
  return doc || null;
}

async function saveEscrow(escrow) {
  const id = normalizeHex64(escrow.escrow_id);
  if (!id) throw new Error('Invalid escrow_id');
  const consensusDb = await db.getDatabase('consensus');
  const sortedSpent = {};
  const spentKeys = Object.keys(escrow.spent_req_hashes || {}).sort();
  for (const k of spentKeys) {
    sortedSpent[k] = escrow.spent_req_hashes[k];
  }
  const record = {
    _id: `${ESCROW_DB_PREFIX}${id}`,
    recordType: 'inf_escrow',
    escrow_id: id,
    creator: String(escrow.creator),
    property_id: Number(escrow.property_id),
    balance: fromExactSats(BigInt(escrow.balance_sats)),
    balance_sats: BigInt(escrow.balance_sats).toString(10),
    slot_id: Number(escrow.slot_id),
    policy_mode: Number(escrow.policy_mode),
    escrow_policy_hash: normalizeHex64(escrow.escrow_policy_hash),
    nonce: Number(escrow.nonce),
    nonce_str: BigInt(escrow.nonce_str ?? escrow.nonce).toString(10),
    spent_req_hashes: sortedSpent,
    created_block: Number(escrow.created_block || 0),
    created_txid: String(escrow.created_txid || ''),
    last_settled_block: escrow.last_settled_block ?? null,
    last_settled_txid: escrow.last_settled_txid ?? null,
  };
  await consensusDb.updateAsync({ _id: record._id }, record, { upsert: true });
  return record;
}

async function getAllEscrowsSorted() {
  const consensusDb = await db.getDatabase('consensus');
  const docs = await consensusDb.findAsync({ recordType: 'inf_escrow' });
  return docs
    .map((d) => {
      const sortedSpent = {};
      for (const k of Object.keys(d.spent_req_hashes || {}).sort()) {
        sortedSpent[k] = d.spent_req_hashes[k];
      }
      return {
        escrow_id: d.escrow_id,
        creator: d.creator,
        property_id: d.property_id,
        balance: d.balance,
        balance_sats: d.balance_sats,
        slot_id: d.slot_id,
        policy_mode: d.policy_mode,
        escrow_policy_hash: d.escrow_policy_hash,
        nonce: d.nonce,
        nonce_str: d.nonce_str,
        spent_req_hashes: sortedSpent,
        created_block: d.created_block,
        created_txid: d.created_txid,
        last_settled_block: d.last_settled_block ?? null,
        last_settled_txid: d.last_settled_txid ?? null,
      };
    })
    .sort((a, b) => (a.escrow_id < b.escrow_id ? -1 : a.escrow_id > b.escrow_id ? 1 : 0));
}

/**
 * Full deterministic validation of an `INF_SETTLE` transaction and its sidecar bundle.
 * Never throws; any failure returns `{ valid: false, reason }` so tx deterministically no-ops.
 */
async function validateInferenceSettlement({
  escrow,
  nonce,
  nonce_str,
  bundle_hash,
  sidecarDir = getDefaultSidecarDir(),
  cpVerifyBin = getDefaultCpVerifyBin(),
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  verifierFn = runCpVerify,
}) {
  try {
    // (a) Escrow existence, slot_id === 1, sequential nonce === escrow.nonce + 1
    if (!escrow) {
      return { valid: false, reason: 'Escrow does not exist' };
    }
    if (escrow.slot_id !== SLOT_ID_FLASHPROVE) {
      return { valid: false, reason: `Unsupported slot_id=${escrow.slot_id}, expected 1` };
    }
    const txNonce = BigInt(nonce_str ?? nonce);
    const expectedNonce = BigInt(escrow.nonce_str ?? escrow.nonce) + 1n;
    if (txNonce !== expectedNonce) {
      return {
        valid: false,
        reason: `Nonce mismatch: expected ${expectedNonce.toString(10)}, got ${txNonce.toString(10)}`,
      };
    }

    const bundleHashHex = normalizeHex64(bundle_hash);
    if (!bundleHashHex) {
      return { valid: false, reason: 'Invalid bundle_hash (must be 64 lowercase hex chars)' };
    }

    // Resolve sidecar directory strictly under <SIDECAR_DIR>/<bundle_hash>/
    const baseDir = path.resolve(sidecarDir);
    const bundleDir = path.resolve(baseDir, bundleHashHex);
    if (path.dirname(bundleDir) !== baseDir) {
      return { valid: false, reason: 'Invalid sidecar bundle path traversal' };
    }

    const bundleDirCheck = safeCheckDirectory(bundleDir, 'bundle');
    if (!bundleDirCheck.ok) {
      return { valid: false, reason: bundleDirCheck.reason };
    }

    const configDir = path.join(bundleDir, 'config');
    const ivkDir = path.join(bundleDir, 'ivk');
    const manifestPath = path.join(bundleDir, 'manifest.json');
    const policyPath = path.join(bundleDir, 'policy.json');
    const reqPath = path.join(bundleDir, 'req');
    const yPath = path.join(bundleDir, 'y');
    const proofPath = path.join(bundleDir, 'proof');

    for (const [d, lbl] of [
      [configDir, 'config'],
      [ivkDir, 'ivk'],
    ]) {
      const check = safeCheckDirectory(d, lbl);
      if (!check.ok) return { valid: false, reason: check.reason };
    }

    const manifestRes = safeReadRegularFile(manifestPath, MAX_MANIFEST_BYTES, 'manifest.json');
    if (!manifestRes.ok) return { valid: false, reason: manifestRes.reason };

    const policyRes = safeReadRegularFile(policyPath, MAX_POLICY_BYTES, 'policy.json');
    if (!policyRes.ok) return { valid: false, reason: policyRes.reason };

    const reqRes = safeReadRegularFile(reqPath, MAX_REQ_BYTES, 'req');
    if (!reqRes.ok) return { valid: false, reason: reqRes.reason };

    const yRes = safeReadRegularFile(yPath, 4, 'y');
    if (!yRes.ok) return { valid: false, reason: yRes.reason };

    const proofRes = safeReadRegularFile(proofPath, MAX_PROOF_BYTES, 'proof');
    if (!proofRes.ok) return { valid: false, reason: proofRes.reason };

    // (b) Cryptographic hash binding: manifest.json, policy.json, req, y, proof
    const computedBundleHash = sha256Hex(manifestRes.data);
    if (computedBundleHash !== bundleHashHex) {
      return {
        valid: false,
        reason: `manifest.json sha256 (${computedBundleHash}) !== bundle_hash (${bundleHashHex})`,
      };
    }

    const computedPolicyHash = sha256Hex(policyRes.data);
    if (computedPolicyHash !== escrow.escrow_policy_hash) {
      return {
        valid: false,
        reason: `policy.json sha256 (${computedPolicyHash}) !== escrow.escrow_policy_hash (${escrow.escrow_policy_hash})`,
      };
    }

    let manifest;
    let policy;
    try {
      manifest = JSON.parse(manifestRes.data.toString('utf8'));
    } catch (err) {
      return { valid: false, reason: `Invalid JSON in manifest.json: ${err.message}` };
    }
    try {
      policy = JSON.parse(policyRes.data.toString('utf8'));
    } catch (err) {
      return { valid: false, reason: `Invalid JSON in policy.json: ${err.message}` };
    }

    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      return { valid: false, reason: 'manifest.json must be a JSON object' };
    }
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
      return { valid: false, reason: 'policy.json must be a JSON object' };
    }

    if (policy.slot_id !== undefined && policy.slot_id !== SLOT_ID_FLASHPROVE) {
      return { valid: false, reason: `policy.slot_id=${policy.slot_id} !== 1` };
    }
    if (policy.policy_mode !== escrow.policy_mode) {
      return {
        valid: false,
        reason: `policy.policy_mode (${policy.policy_mode}) !== escrow.policy_mode (${escrow.policy_mode})`,
      };
    }

    const trustedModelId = normalizeHex64(policy.model_commitment_id);
    if (!trustedModelId) {
      return { valid: false, reason: 'policy.model_commitment_id missing or invalid 64-hex digest' };
    }

    const declaredReqHash = normalizeHex64(manifest.req_sha256 ?? manifest.digests?.req);
    const declaredYHash = normalizeHex64(manifest.y_sha256 ?? manifest.digests?.y);
    const declaredProofHash = normalizeHex64(manifest.proof_sha256 ?? manifest.digests?.proof);

    if (!declaredReqHash || !declaredYHash || !declaredProofHash) {
      return { valid: false, reason: 'manifest.json must include req_sha256, y_sha256, and proof_sha256' };
    }

    const actualReqHash = sha256Hex(reqRes.data);
    const actualYHash = sha256Hex(yRes.data);
    const actualProofHash = sha256Hex(proofRes.data);

    if (actualReqHash !== declaredReqHash) {
      return { valid: false, reason: 'Sidecar req digest does not match manifest.json' };
    }
    if (actualYHash !== declaredYHash) {
      return { valid: false, reason: 'Sidecar y digest does not match manifest.json' };
    }
    if (actualProofHash !== declaredProofHash) {
      return { valid: false, reason: 'Sidecar proof digest does not match manifest.json' };
    }

    // (c) Compute req_nullifier = sha256(req_bytes || y_bytes) and reject replays
    const reqNullifier = computeReqNullifier(reqRes.data, yRes.data);
    if (escrow.spent_req_hashes && Object.prototype.hasOwnProperty.call(escrow.spent_req_hashes, reqNullifier)) {
      return {
        valid: false,
        reason: `Replay detected: req_nullifier ${reqNullifier} already spent`,
      };
    }

    // (d) Parse canonical sorted payouts, verify >0, no integer overflow, sum <= escrow.balance
    const payoutCheck = parseAndValidatePayouts(manifest.payouts, { requireSorted: true });
    if (!payoutCheck.valid) {
      return { valid: false, reason: payoutCheck.reason };
    }
    const escrowBalanceSats = BigInt(escrow.balance_sats);
    if (payoutCheck.totalSats > escrowBalanceSats) {
      return {
        valid: false,
        reason: `Total payout (${payoutCheck.totalAmount}) exceeds escrow balance (${escrow.balance})`,
      };
    }
    const payoutCommitment = payoutCheck.payoutCommitment;

    // Parse .req and .y binary layout (32-bit little-endian uint32 words)
    let parsedReq;
    let parsedY;
    try {
      parsedReq = parseReqBytes(reqRes.data);
      parsedY = parseYBytes(yRes.data);
    } catch (err) {
      return { valid: false, reason: `Malformed FlashProve req/y binary: ${err.message}` };
    }
    if (!parsedReq.yIncluded && parsedY !== 0) {
      return { valid: false, reason: `When e < T, y file must hold 0, got ${parsedY}` };
    }

    // Optional min_reply_tokens applies whenever declared in policy (and is mandatory for Mode 2)
    if (policy.min_reply_tokens !== undefined) {
      if (!Number.isInteger(policy.min_reply_tokens) || policy.min_reply_tokens < 1) {
        return { valid: false, reason: `Invalid policy.min_reply_tokens: ${policy.min_reply_tokens}` };
      }
      if (parsedReq.e - parsedReq.r < policy.min_reply_tokens) {
        return {
          valid: false,
          reason: `Checked reply tokens (e - r = ${parsedReq.e - parsedReq.r}) < policy.min_reply_tokens (${policy.min_reply_tokens})`,
        };
      }
    }

    // (e) Cryptographic payout binding BEFORE invoking verifier or paying
    if (policy.policy_mode === POLICY_MODE_FIXED) {
      const fixedHash = normalizeHex64(policy.fixed_payout_manifest_hash);
      if (!fixedHash) {
        return { valid: false, reason: 'Mode 1 policy missing valid fixed_payout_manifest_hash' };
      }
      if (payoutCommitment !== fixedHash) {
        return {
          valid: false,
          reason: `Mode 1 payout binding mismatch: payout_commitment (${payoutCommitment}) !== policy.fixed_payout_manifest_hash (${fixedHash})`,
        };
      }
    } else if (policy.policy_mode === POLICY_MODE_PROMPT_BOUND) {
      if (!Number.isInteger(policy.min_reply_tokens) || policy.min_reply_tokens < 1) {
        return { valid: false, reason: 'Mode 2 policy requires positive integer min_reply_tokens' };
      }
      if (parsedReq.e - parsedReq.r < policy.min_reply_tokens) {
        return {
          valid: false,
          reason: `Mode 2 reply too short: e - r = ${parsedReq.e - parsedReq.r} < min_reply_tokens=${policy.min_reply_tokens}`,
        };
      }
      const decodedHeader = decodeSettlementHeaderTokens(parsedReq.promptTokens, {
        magic: policy.magic ?? DEFAULT_MAGIC_ASCII,
        vocabBits: policy.vocab_bits ?? DEFAULT_VOCAB_BITS,
        tokenBase: policy.token_base ?? 0,
        tokenOffset: policy.token_offset ?? 0,
      });
      if (!decodedHeader.valid) {
        return { valid: false, reason: `Mode 2 prompt header invalid: ${decodedHeader.reason}` };
      }
      const expectedEscrowPrefix = escrow.escrow_id.slice(0, 16);
      if (decodedHeader.escrow_id_prefix !== expectedEscrowPrefix) {
        return {
          valid: false,
          reason: `Mode 2 prompt header escrow_id_prefix (${decodedHeader.escrow_id_prefix}) !== escrow prefix (${expectedEscrowPrefix})`,
        };
      }
      if (decodedHeader.nonce !== txNonce) {
        return {
          valid: false,
          reason: `Mode 2 prompt header nonce (${decodedHeader.nonce.toString(10)}) !== tx nonce (${txNonce.toString(10)})`,
        };
      }
      if (decodedHeader.payout_commitment !== payoutCommitment) {
        return {
          valid: false,
          reason: `Mode 2 prompt header payout_commitment (${decodedHeader.payout_commitment}) !== manifest payout_commitment (${payoutCommitment})`,
        };
      }
    } else {
      return { valid: false, reason: `Unsupported policy_mode=${policy.policy_mode}` };
    }

    // (f) & (g) Execute deps/FlashProve/bin/cp_verify in clean subprocess with trusted policy.model_commitment_id
    const verifyResult = await verifierFn({
      cpVerifyBin,
      configDir,
      ivkDir,
      reqPath,
      yPath,
      proofPath,
      modelCommitmentId: trustedModelId, // NEVER read from manifest.json or stdout
      expectedReq: parsedReq,
      policy,
      timeoutMs,
    });

    if (!verifyResult || verifyResult.valid !== true) {
      return {
        valid: false,
        reason: verifyResult?.reason || 'FlashProve cp_verify verification failed',
        verifierResult: verifyResult,
      };
    }

    return {
      valid: true,
      escrow_id: escrow.escrow_id,
      nonce: Number(txNonce),
      nonce_str: txNonce.toString(10),
      bundle_hash: bundleHashHex,
      req_nullifier: reqNullifier,
      payout_commitment: payoutCommitment,
      payouts: payoutCheck.payouts,
      total_payout_sats: payoutCheck.totalSats.toString(10),
      total_payout_amount: payoutCheck.totalAmount,
      policy,
      parsedReq,
      verifierResult: verifyResult,
    };
  } catch (err) {
    return {
      valid: false,
      reason: `Settlement validation error: ${err.message}`,
    };
  }
}

module.exports = {
  TX_TYPE_INF_ESCROW_CREATE,
  TX_TYPE_INF_SETTLE,
  BINARY_FRAME_VERSION,
  SLOT_ID_FLASHPROVE,
  POLICY_MODE_FIXED,
  POLICY_MODE_PROMPT_BOUND,
  MAX_OP_RETURN_BYTES,
  INF_ESCROW_CREATE_FRAME_LEN,
  INF_SETTLE_FRAME_LEN,
  SATS_PER_TOKEN,
  MAX_U64,
  ESCROW_DB_PREFIX,
  canonicalJsonString,
  canonicalJsonBytes,
  toExactSats,
  fromExactSats,
  parseAndValidatePayouts,
  canonicalPayoutsBytes,
  computePayoutCommitment,
  computePolicyHash,
  computeBundleHash,
  computeReqNullifier,
  computeEscrowId,
  encodeInfEscrowCreate,
  decodeInfEscrowCreate,
  encodeInfSettle,
  decodeInfSettle,
  buildOpReturnScriptHex,
  getDefaultSidecarDir,
  getDefaultCpVerifyBin,
  getEscrow,
  saveEscrow,
  getAllEscrowsSorted,
  validateInferenceSettlement,
};
