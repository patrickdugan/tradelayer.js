'use strict';

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX16_RE = /^[0-9a-f]{16}$/;

const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const MAX_VERIFIER_STDOUT_BYTES = 4 * 1024 * 1024; // 4 MiB cap
const DEFAULT_MIN_BITS = 128;
const DEFAULT_MAGIC_ASCII = 'TL01';
const DEFAULT_VOCAB_BITS = 8;
const HEADER_BYTES_LEN = 52; // magic(4) || escrow_id_prefix(8) || nonce(8) || payout_commitment(32)

const ON_THE_COMMITMENT_RE =
  /^commitment: (?:1 closeness round of the one-time files rests|(?:[2-9]|[1-9][0-9]+) closeness rounds of the one-time files rest) on another source than the bound within a third of the distance; the table has a record: ([!-~]+(?: [!-~]+)*)$/;

const POW_NONE_LINE = 'proof of work: none counted';
const POW_COUNTED_RE =
  /^proof of work: up to ([1-9][0-9]*) bits counted in (1 round|[1-9][0-9]* rounds); with it the least round has ([0-9]+\.[0-9]{2}) bits, without it ([0-9]+\.[0-9]{2}) bits$/;

const RESULT_V1_FULL_RE = new RegExp(
  '^result-v1 ' +
    'status=(0|14) ' +
    'claim=(next-token|exact-match|policy) ' +
    'id=([0-9a-f]{64}|not-shown-without-id) ' +
    'bits=([0-9]+) ' +
    'work=([0-9]+) ' +
    'work-rounds=([0-9]+) ' +
    'least-round=([0-9]+\\.[0-9]{2}) ' +
    'least-round-without-work=([0-9]+\\.[0-9]{2}) ' +
    'commitment-assumed-rounds=([0-9]+) ' +
    'record=([0-9]+) ' +
    'r=([0-9]+) ' +
    'e=([0-9]+) ' +
    'T=([0-9]+) ' +
    'tokens=([0-9]+\\.\\.[0-9]+|none) ' +
    'y=(yes|no) ' +
    'policy=(exact-match|clipped-gap) ' +
    'C=([0-9]+) ' +
    'theta=([0-9]+) ' +
    'cap=([0-9]+) ' +
    's=([0-9]+) ' +
    'sh=([0-9]+) ' +
    'sT=([0-9]+) ' +
    'F=([0-9]+) ' +
    'above-clip=([0-9]+) ' +
    'leaf=([0-9]+) ' +
    'stages=([a-z,]+) ' +
    'dw=([0-9]+) ' +
    'build=([0-9a-f]{64})$'
);

const WITHIN_LIMITS_RE =
  /^WITHIN LIMITS: clipped-gap C=([0-9]+) theta=([0-9]+) cap=([0-9]+) s=([0-9]+) sh=([0-9]+)$/;

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeHex64(val) {
  if (typeof val !== 'string') return null;
  const s = val.trim().toLowerCase();
  return HEX64_RE.test(s) ? s : null;
}

function normalizeMagic(magicInput) {
  if (magicInput === undefined || magicInput === null || magicInput === '') {
    return Buffer.from(DEFAULT_MAGIC_ASCII, 'ascii');
  }
  if (Buffer.isBuffer(magicInput)) {
    if (magicInput.length !== 4) {
      throw new Error(`Settlement header magic must be exactly 4 bytes, got ${magicInput.length}`);
    }
    return Buffer.from(magicInput);
  }
  if (typeof magicInput === 'string') {
    if (magicInput.startsWith('0x') && /^[0-9a-fA-F]{8}$/.test(magicInput.slice(2))) {
      return Buffer.from(magicInput.slice(2), 'hex');
    }
    const raw = Buffer.from(magicInput, 'utf8');
    if (raw.length === 4) return raw;
    if (/^[0-9a-fA-F]{8}$/.test(magicInput)) {
      return Buffer.from(magicInput, 'hex');
    }
  }
  throw new Error('Settlement header magic must be a 4-byte ASCII/UTF-8 string, 4-byte Buffer, or 8-hex string');
}

/**
 * Parse a FlashProve `.req` binary file (32-bit little-endian uint32 words):
 *   tokens[0..T-1], r, e
 * Invariant: T >= 1, 0 <= r < e <= T.
 */
function parseReqBytes(buf) {
  if (!Buffer.isBuffer(buf)) {
    throw new Error('req must be a Buffer');
  }
  if (buf.length < 12 || buf.length % 4 !== 0) {
    throw new Error(`Invalid .req byte length ${buf.length}: must be >= 12 and a multiple of 4`);
  }
  const wordCount = buf.length / 4;
  const T = wordCount - 2;
  const tokens = new Array(T);
  for (let i = 0; i < T; i++) {
    tokens[i] = buf.readUInt32LE(i * 4);
  }
  const r = buf.readUInt32LE(T * 4);
  const e = buf.readUInt32LE((T + 1) * 4);
  if (!(r < e && e <= T)) {
    throw new Error(`Invalid .req range: expected 0 <= r < e <= T, got r=${r}, e=${e}, T=${T}`);
  }
  const checkedTokens = [];
  const lastReqChecked = Math.min(e, T - 1);
  for (let i = r + 1; i <= lastReqChecked; i++) {
    checkedTokens.push(tokens[i]);
  }
  return {
    T,
    r,
    e,
    tokens,
    promptTokens: tokens.slice(0, r + 1),
    checkedTokens,
    checkedCountInReq: r < T - 1 ? lastReqChecked - r : 0,
    totalCheckedReplyTokens: e - r, // includes y when e === T
    yIncluded: e === T,
  };
}

/**
 * Encode a FlashProve `.req` file (32-bit little-endian uint32 words: tokens[0..T-1], r, e).
 */
function encodeReqBytes({ tokens, r, e }) {
  if (!Array.isArray(tokens) || tokens.length < 1) {
    throw new Error('tokens must be a non-empty array');
  }
  const T = tokens.length;
  if (!Number.isInteger(r) || !Number.isInteger(e) || r < 0 || !(r < e && e <= T)) {
    throw new Error(`Invalid req range: r=${r}, e=${e}, T=${T}`);
  }
  const out = Buffer.alloc((T + 2) * 4);
  for (let i = 0; i < T; i++) {
    const tok = tokens[i];
    if (!Number.isInteger(tok) || tok < 0 || tok > 0xffffffff) {
      throw new Error(`Invalid token id at index ${i}: ${tok}`);
    }
    out.writeUInt32LE(tok >>> 0, i * 4);
  }
  out.writeUInt32LE(r >>> 0, T * 4);
  out.writeUInt32LE(e >>> 0, (T + 1) * 4);
  return out;
}

/**
 * Parse a FlashProve `.y` binary file (exactly one 32-bit little-endian uint32 word).
 */
function parseYBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length !== 4) {
    throw new Error(`Invalid .y byte length: expected exactly 4 bytes, got ${buf ? buf.length : 'non-buffer'}`);
  }
  return buf.readUInt32LE(0);
}

/**
 * Encode a FlashProve `.y` binary file (single uint32 little-endian word).
 */
function encodeYBytes(yToken) {
  if (!Number.isInteger(yToken) || yToken < 0 || yToken > 0xffffffff) {
    throw new Error(`Invalid y token id: ${yToken}`);
  }
  const out = Buffer.alloc(4);
  out.writeUInt32LE(yToken >>> 0, 0);
  return out;
}

function validateVocabPackingParams({ vocabBits = DEFAULT_VOCAB_BITS, tokenBase = 0, tokenOffset = 0 } = {}) {
  if (!Number.isInteger(vocabBits) || vocabBits < 4 || vocabBits > 24) {
    throw new Error(`Invalid vocab_bits=${vocabBits}: must be an integer in [4, 24]`);
  }
  if (!Number.isInteger(tokenBase) || tokenBase < 0 || tokenBase > 0xffffffff) {
    throw new Error(`Invalid token_base=${tokenBase}`);
  }
  const chunkLimit = 1 << vocabBits;
  if (tokenBase + chunkLimit - 1 > 0xffffffff) {
    throw new Error(`token_base + (1 << vocab_bits) exceeds uint32 range`);
  }
  if (!Number.isInteger(tokenOffset) || tokenOffset < 0) {
    throw new Error(`Invalid token_offset=${tokenOffset}`);
  }
  const headerTokenCount = Math.ceil((HEADER_BYTES_LEN * 8) / vocabBits);
  return { vocabBits, tokenBase, tokenOffset, chunkLimit, headerTokenCount };
}

/**
 * Mode 2 deterministic prompt-header encoder.
 * Packs exact 52-byte header:
 *   magic (4 B) || escrow_id_prefix (8 B) || nonce (uint64 BE, 8 B) || payout_commitment (32 B)
 * MSB-first into `ceil(416 / vocabBits)` valid in-vocab uint32 token IDs in `[tokenBase, tokenBase + 2^vocabBits - 1]`.
 */
function encodeSettlementHeaderTokens({
  magic = DEFAULT_MAGIC_ASCII,
  escrowId,
  nonce,
  payoutCommitment,
  vocabBits = DEFAULT_VOCAB_BITS,
  tokenBase = 0,
}) {
  const magicBuf = normalizeMagic(magic);
  if (typeof escrowId !== 'string' || !/^[0-9a-fA-F]{16,64}$/.test(escrowId.trim())) {
    throw new Error('escrowId must be at least 16 hex chars (8-byte prefix)');
  }
  const escrowPrefixHex = escrowId.trim().toLowerCase().slice(0, 16);
  const escrowPrefixBuf = Buffer.from(escrowPrefixHex, 'hex');

  const nonceBig = typeof nonce === 'bigint' ? nonce : BigInt(nonce);
  if (nonceBig < 0n || nonceBig > 0xffffffffffffffffn) {
    throw new Error(`nonce out of uint64 range: ${nonce}`);
  }

  const commitHex = normalizeHex64(payoutCommitment);
  if (!commitHex) {
    throw new Error('payoutCommitment must be a 64-char hex SHA-256 digest');
  }
  const commitBuf = Buffer.from(commitHex, 'hex');

  const { chunkLimit, headerTokenCount } = validateVocabPackingParams({ vocabBits, tokenBase, tokenOffset: 0 });
  const header = Buffer.alloc(HEADER_BYTES_LEN);
  magicBuf.copy(header, 0);
  escrowPrefixBuf.copy(header, 4);
  header.writeBigUInt64BE(nonceBig, 12);
  commitBuf.copy(header, 20);

  const tokens = [];
  let bitAcc = 0;
  let bitCount = 0;
  for (let i = 0; i < header.length; i++) {
    bitAcc = (bitAcc << 8) | header[i];
    bitCount += 8;
    while (bitCount >= vocabBits) {
      bitCount -= vocabBits;
      const chunk = (bitAcc >>> bitCount) & (chunkLimit - 1);
      tokens.push((tokenBase + chunk) >>> 0);
      bitAcc &= (1 << bitCount) - 1;
    }
  }
  if (bitCount > 0) {
    const padBits = vocabBits - bitCount;
    const chunk = (bitAcc << padBits) & (chunkLimit - 1);
    tokens.push((tokenBase + chunk) >>> 0);
  }
  if (tokens.length !== headerTokenCount) {
    throw new Error(`Internal header packing mismatch: expected ${headerTokenCount} tokens, got ${tokens.length}`);
  }
  return tokens;
}

/**
 * Mode 2 deterministic prompt-header decoder.
 * Decodes the settlement header strictly from the prefix of promptTokens (`tokens[0..r]`),
 * rejecting out-of-range tokens, non-zero trailing pad bits, or magic mismatches.
 */
function decodeSettlementHeaderTokens(
  promptTokens,
  {
    magic = DEFAULT_MAGIC_ASCII,
    vocabBits = DEFAULT_VOCAB_BITS,
    tokenBase = 0,
    tokenOffset = 0,
  } = {}
) {
  if (!Array.isArray(promptTokens)) {
    return { valid: false, reason: 'Prompt tokens must be an array' };
  }
  let expectedMagic;
  let params;
  try {
    expectedMagic = normalizeMagic(magic);
    params = validateVocabPackingParams({ vocabBits, tokenBase, tokenOffset });
  } catch (err) {
    return { valid: false, reason: err.message };
  }

  const { chunkLimit, headerTokenCount } = params;
  if (promptTokens.length < tokenOffset + headerTokenCount) {
    return {
      valid: false,
      reason: `Prompt too short for Mode 2 settlement header: need ${tokenOffset + headerTokenCount} prompt tokens, have ${promptTokens.length}`,
    };
  }

  const totalBits = headerTokenCount * vocabBits;
  const targetBits = HEADER_BYTES_LEN * 8;
  const trailingPadBits = totalBits - targetBits;

  const outBytes = [];
  let bitAcc = 0;
  let bitCount = 0;

  for (let i = 0; i < headerTokenCount; i++) {
    const tok = promptTokens[tokenOffset + i];
    if (!Number.isInteger(tok) || tok < tokenBase || tok >= tokenBase + chunkLimit) {
      return {
        valid: false,
        reason: `Prompt header token[${tokenOffset + i}]=${tok} out of valid packing range [${tokenBase}, ${tokenBase + chunkLimit - 1}]`,
      };
    }
    const chunk = tok - tokenBase;
    bitAcc = (bitAcc << vocabBits) | chunk;
    bitCount += vocabBits;

    while (bitCount >= 8 && outBytes.length < HEADER_BYTES_LEN) {
      bitCount -= 8;
      outBytes.push((bitAcc >>> bitCount) & 0xff);
      bitAcc &= (1 << bitCount) - 1;
    }
  }

  if (outBytes.length !== HEADER_BYTES_LEN) {
    return { valid: false, reason: `Decoded header length mismatch: got ${outBytes.length}` };
  }
  if (bitCount !== trailingPadBits) {
    return { valid: false, reason: `Internal bit-unpack alignment mismatch` };
  }
  if (bitCount > 0 && bitAcc !== 0) {
    return { valid: false, reason: 'Non-zero trailing padding bits in Mode 2 settlement header' };
  }

  const header = Buffer.from(outBytes);
  const magicBuf = header.subarray(0, 4);
  if (!magicBuf.equals(expectedMagic)) {
    return {
      valid: false,
      reason: `Mode 2 settlement header magic mismatch: expected ${expectedMagic.toString('hex')}, got ${magicBuf.toString('hex')}`,
    };
  }

  const escrow_id_prefix = header.subarray(4, 12).toString('hex');
  const nonce = header.readBigUInt64BE(12);
  const payout_commitment = header.subarray(20, 52).toString('hex');

  if (!HEX16_RE.test(escrow_id_prefix) || !HEX64_RE.test(payout_commitment)) {
    return { valid: false, reason: 'Decoded header fields malformed' };
  }

  return {
    valid: true,
    magic: magicBuf.toString('hex'),
    escrow_id_prefix,
    nonce,
    payout_commitment,
    headerTokenCount,
  };
}

/**
 * Parse a single `covered: ...` line printed by `cp_verify` and extract key=value fields.
 */
function parseCoveredLine(line) {
  if (typeof line !== 'string' || !line.startsWith('covered:')) return null;
  let body = line.slice('covered:'.length).trim();
  const parenIdx = body.indexOf(' (');
  if (parenIdx !== -1) {
    body = body.slice(0, parenIdx).trim();
  }
  if (!body) return null;
  const parts = body.split(/\s+/);
  const kv = {};
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    if (!Object.prototype.hasOwnProperty.call(kv, k)) {
      kv[k] = v;
    }
  }
  return kv;
}

/**
 * Strictly parse and validate `cp_verify` stdout according to `verifier/docs/output.md`
 * and `integrations/check_proof.py`.
 */
function parseAndValidateCpVerifyOutput({
  stdout,
  exitCode,
  expectedModelId,
  expectedReq,
  policy = {},
}) {
  if (exitCode !== 0) {
    return {
      valid: false,
      reason: `cp_verify exited with non-zero status ${exitCode}`,
    };
  }
  if (typeof stdout !== 'string' || stdout.length === 0) {
    return { valid: false, reason: 'cp_verify produced empty stdout' };
  }

  const modelId = normalizeHex64(expectedModelId);
  if (!modelId) {
    return { valid: false, reason: 'Invalid expectedModelId (must be 64 lowercase hex chars)' };
  }

  // Split strictly on LF only per verifier/docs/output.md ("Split standard output on line feeds only")
  let normalized = stdout;
  while (normalized.endsWith('\n')) {
    normalized = normalized.slice(0, -1);
  }
  const lines = normalized.split('\n');

  // Reject any CR injection or TEST BUILD banner anywhere in stdout
  for (const line of lines) {
    if (line.includes('\r')) {
      return { valid: false, reason: 'Unexpected carriage return in cp_verify stdout' };
    }
    if (line.startsWith('TEST BUILD:')) {
      return { valid: false, reason: 'Rejected TEST BUILD cp_verify output' };
    }
  }

  if (lines.length < 4) {
    return { valid: false, reason: `cp_verify output too short (${lines.length} lines)` };
  }

  const commitmentLine = lines[lines.length - 4];
  const powLine = lines[lines.length - 3];
  const resultLine = lines[lines.length - 2];
  const verdictLine = lines[lines.length - 1];

  // Exactly one line in stdout may start with "result-v1 ", and it MUST be lines[-2]
  const resultLines = lines.filter((l) => l.startsWith('result-v1 '));
  if (resultLines.length !== 1 || resultLines[0] !== resultLine) {
    return {
      valid: false,
      reason: 'Expected exactly one result-v1 line as the second-to-last stdout line',
    };
  }

  // 1. Validate commitment: line
  const commitmentMatch = ON_THE_COMMITMENT_RE.exec(commitmentLine);
  if (!commitmentMatch) {
    return { valid: false, reason: `Invalid commitment closing line: ${commitmentLine}` };
  }
  const recordWords = commitmentMatch[1];
  if (recordWords.includes('; the table has a record') || recordWords.length > 180) {
    return { valid: false, reason: 'Malformed commitment record clause' };
  }
  const assumedRoundsMatch = /^commitment: ([0-9]+) closeness round/.exec(commitmentLine);
  const commitmentAssumedRounds = assumedRoundsMatch ? Number(assumedRoundsMatch[1]) : NaN;

  // 2. Validate proof of work: line
  let powInfo;
  if (powLine === POW_NONE_LINE) {
    powInfo = {
      counted: false,
      workBits: 0,
      workRounds: 0,
      leastRoundStr: null,
      leastRoundWithoutWorkStr: null,
    };
  } else {
    const powMatch = POW_COUNTED_RE.exec(powLine);
    if (!powMatch || powMatch[2] === '1 rounds') {
      return { valid: false, reason: `Invalid proof of work closing line: ${powLine}` };
    }
    powInfo = {
      counted: true,
      workBits: Number(powMatch[1]),
      workRounds: Number(powMatch[2].split(' ')[0]),
      leastRoundStr: powMatch[3],
      leastRoundWithoutWorkStr: powMatch[4],
    };
  }

  // 3. Strictly parse result-v1 line as a whole
  const rv = RESULT_V1_FULL_RE.exec(resultLine);
  if (!rv) {
    return { valid: false, reason: `result-v1 line failed strict grammar validation: ${resultLine}` };
  }

  const parsed = {
    status: Number(rv[1]),
    claim: rv[2],
    id: rv[3],
    bits: Number(rv[4]),
    work: Number(rv[5]),
    workRounds: Number(rv[6]),
    leastRoundStr: rv[7],
    leastRound: Number(rv[7]),
    leastRoundWithoutWorkStr: rv[8],
    leastRoundWithoutWork: Number(rv[8]),
    commitmentAssumedRounds: Number(rv[9]),
    record: Number(rv[10]),
    r: Number(rv[11]),
    e: Number(rv[12]),
    T: Number(rv[13]),
    tokens: rv[14],
    y: rv[15],
    policy: rv[16],
    C: Number(rv[17]),
    theta: Number(rv[18]),
    cap: Number(rv[19]),
    s: Number(rv[20]),
    sh: Number(rv[21]),
    sT: Number(rv[22]),
    F: Number(rv[23]),
    aboveClip: Number(rv[24]),
    leaf: Number(rv[25]),
    stages: rv[26],
    dw: Number(rv[27]),
    build: rv[28],
  };

  // Core result-v1 invariants from verifier/docs/output.md
  if (parsed.status !== 0) {
    return { valid: false, reason: `result-v1 status=${parsed.status}, expected 0` };
  }
  if (parsed.id !== modelId) {
    return {
      valid: false,
      reason: `result-v1 id mismatch: expected ${modelId}, got ${parsed.id}`,
    };
  }
  if (parsed.record !== 1) {
    return { valid: false, reason: `result-v1 record=${parsed.record}, expected 1` };
  }
  if (parsed.stages !== 'key,leaf,request') {
    return { valid: false, reason: `result-v1 stages=${parsed.stages}, expected key,leaf,request` };
  }
  if (parsed.dw !== 8) {
    return { valid: false, reason: `result-v1 dw=${parsed.dw}, expected 8` };
  }
  if (parsed.sh !== 8 || parsed.sT !== parsed.sh - 4 || parsed.F !== 24) {
    return {
      valid: false,
      reason: `result-v1 parameter invariant failed: sh=${parsed.sh} sT=${parsed.sT} F=${parsed.F}`,
    };
  }
  if (parsed.commitmentAssumedRounds !== commitmentAssumedRounds) {
    return {
      valid: false,
      reason: `commitment-assumed-rounds (${parsed.commitmentAssumedRounds}) != commitment line (${commitmentAssumedRounds})`,
    };
  }

  // Cross-check proof of work line against result-v1
  if (!powInfo.counted) {
    if (parsed.work !== 0 || parsed.workRounds !== 0) {
      return { valid: false, reason: 'proof of work line says none counted, but result-v1 has non-zero work' };
    }
  } else {
    if (
      parsed.work !== powInfo.workBits ||
      parsed.workRounds !== powInfo.workRounds ||
      parsed.leastRoundStr !== powInfo.leastRoundStr ||
      parsed.leastRoundWithoutWorkStr !== powInfo.leastRoundWithoutWorkStr
    ) {
      return { valid: false, reason: 'proof of work closing line disagrees with result-v1 fields' };
    }
  }

  // Enforce proof-of-work & soundness bit policies
  const minBits = Number.isInteger(policy.min_bits) ? policy.min_bits : DEFAULT_MIN_BITS;
  const minLeastRoundBits =
    typeof policy.min_least_round_bits === 'number' ? policy.min_least_round_bits : minBits;
  if (parsed.bits < minBits) {
    return { valid: false, reason: `result-v1 bits=${parsed.bits} below policy minimum ${minBits}` };
  }
  if (parsed.leastRound < minLeastRoundBits) {
    return {
      valid: false,
      reason: `proof of work least-round=${parsed.leastRound} below policy minimum ${minLeastRoundBits}`,
    };
  }
  if (policy.require_no_pow === true && (powInfo.counted || parsed.work !== 0)) {
    return { valid: false, reason: 'Policy forbids counted proof of work (require_no_pow=true)' };
  }
  if (typeof policy.min_pow_bits === 'number' && parsed.work < policy.min_pow_bits) {
    return {
      valid: false,
      reason: `proof of work bits=${parsed.work} below policy min_pow_bits=${policy.min_pow_bits}`,
    };
  }
  if (typeof policy.max_pow_bits === 'number' && parsed.work > policy.max_pow_bits) {
    return {
      valid: false,
      reason: `proof of work bits=${parsed.work} exceeds policy max_pow_bits=${policy.max_pow_bits}`,
    };
  }
  if (
    typeof policy.min_least_round_without_work === 'number' &&
    parsed.leastRoundWithoutWork < policy.min_least_round_without_work
  ) {
    return {
      valid: false,
      reason: `least-round-without-work=${parsed.leastRoundWithoutWork} below policy minimum ${policy.min_least_round_without_work}`,
    };
  }

  // 4. Verify request coverage (r, e, T, tokens=r+1..min(e, T-1), y=yes/no)
  if (!expectedReq || typeof expectedReq !== 'object') {
    return { valid: false, reason: 'Missing expectedReq for coverage verification' };
  }
  const { r: expR, e: expE, T: expT } = expectedReq;
  const expY = expE === expT ? 'yes' : 'no';
  const expLastReqTok = Math.min(expE, expT - 1);
  const expTokens = expR < expT - 1 ? `${expR + 1}..${expLastReqTok}` : 'none';

  if (parsed.r !== expR || parsed.e !== expE || parsed.T !== expT) {
    return {
      valid: false,
      reason: `result-v1 (r=${parsed.r}, e=${parsed.e}, T=${parsed.T}) != expected (r=${expR}, e=${expE}, T=${expT})`,
    };
  }
  if (parsed.tokens !== expTokens) {
    return {
      valid: false,
      reason: `result-v1 tokens=${parsed.tokens} != expected ${expTokens}`,
    };
  }
  if (parsed.y !== expY) {
    return {
      valid: false,
      reason: `result-v1 y=${parsed.y} != expected ${expY}`,
    };
  }

  // Cross-check `covered:` line (must exist and match result-v1)
  const coveredLines = lines.filter((l) => l.startsWith('covered:'));
  if (coveredLines.length !== 1) {
    return {
      valid: false,
      reason: `Expected exactly one covered: line in cp_verify stdout, found ${coveredLines.length}`,
    };
  }
  const covered = parseCoveredLine(coveredLines[0]);
  if (!covered) {
    return { valid: false, reason: `Malformed covered: line: ${coveredLines[0]}` };
  }
  if (
    Number(covered.r) !== expR ||
    Number(covered.e) !== expE ||
    covered.tokens !== expTokens ||
    covered.y !== expY ||
    covered.policy !== parsed.policy
  ) {
    return {
      valid: false,
      reason: `covered: line (${coveredLines[0]}) does not match expected coverage (r=${expR} e=${expE} tokens=${expTokens} y=${expY} policy=${parsed.policy})`,
    };
  }
  if (covered.T !== undefined && Number(covered.T) !== expT) {
    return { valid: false, reason: `covered: T=${covered.T} != expected ${expT}` };
  }
  if (covered.sh !== undefined && Number(covered.sh) !== 8) {
    return { valid: false, reason: `covered: sh=${covered.sh} != 8` };
  }

  // 5. Verify final acceptance verdict line (exact-match YES unless WITHIN LIMITS explicitly enabled)
  const allowWithinLimits = policy.allow_within_limits === true;
  if (verdictLine === 'YES') {
    if (parsed.policy !== 'exact-match') {
      if (!(parsed.claim === 'next-token' && parsed.tokens === 'none')) {
        return { valid: false, reason: `YES verdict inconsistent with policy=${parsed.policy}` };
      }
    }
    if (parsed.claim !== 'exact-match' && parsed.claim !== 'next-token') {
      return { valid: false, reason: `YES verdict inconsistent with claim=${parsed.claim}` };
    }
    if (parsed.aboveClip !== 0) {
      return { valid: false, reason: `YES verdict must have above-clip=0, got ${parsed.aboveClip}` };
    }
  } else {
    const wlMatch = WITHIN_LIMITS_RE.exec(verdictLine);
    if (!wlMatch) {
      return { valid: false, reason: `Unaccepted cp_verify verdict line: ${verdictLine}` };
    }
    if (!allowWithinLimits) {
      return {
        valid: false,
        reason: 'cp_verify returned WITHIN LIMITS, which is forbidden unless policy.allow_within_limits === true',
      };
    }
    if (parsed.policy !== 'clipped-gap' || parsed.claim !== 'policy') {
      return { valid: false, reason: `WITHIN LIMITS verdict inconsistent with result-v1 policy/claim` };
    }
    const [wlC, wlTheta, wlCap, wlS, wlSh] = wlMatch.slice(1).map(Number);
    if (
      wlC !== parsed.C ||
      wlTheta !== parsed.theta ||
      wlCap !== parsed.cap ||
      wlS !== parsed.s ||
      wlSh !== parsed.sh
    ) {
      return { valid: false, reason: 'WITHIN LIMITS numbers disagree with result-v1' };
    }
    const cg = policy.clipped_gap;
    if (!cg || typeof cg !== 'object') {
      return { valid: false, reason: 'policy.allow_within_limits=true requires explicit policy.clipped_gap bounds' };
    }
    if (
      wlC !== Number(cg.C) ||
      wlTheta !== Number(cg.theta) ||
      wlCap !== Number(cg.cap) ||
      wlS !== Number(cg.s) ||
      wlSh !== Number(cg.sh)
    ) {
      return { valid: false, reason: 'WITHIN LIMITS numbers do not match policy.clipped_gap' };
    }
  }

  return {
    valid: true,
    verdict: verdictLine,
    resultV1: parsed,
    covered,
    pow: powInfo,
    commitmentLine,
  };
}

/**
 * Execute `deps/FlashProve/bin/cp_verify` in a clean subprocess:
 * - empty env (`env: {}`)
 * - no shell (`shell: false`)
 * - strict timeout + killSignal SIGKILL
 * - trusted `-id` ALWAYS comes from `modelCommitmentId` (policy.json), never manifest or stdout
 */
function runCpVerify({
  cpVerifyBin,
  configDir,
  ivkDir,
  reqPath,
  yPath,
  proofPath,
  modelCommitmentId,
  expectedReq,
  policy = {},
  threads = 4,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  maxOutputBytes = MAX_VERIFIER_STDOUT_BYTES,
}) {
  return new Promise((resolve) => {
    const modelId = normalizeHex64(modelCommitmentId);
    if (!modelId) {
      return resolve({ valid: false, reason: 'Invalid trusted model_commitment_id' });
    }
    if (!cpVerifyBin || !fs.existsSync(cpVerifyBin)) {
      return resolve({ valid: false, reason: `cp_verify binary not found at ${cpVerifyBin}` });
    }

    const bits = Number.isInteger(policy.min_bits) && policy.min_bits >= 128 ? policy.min_bits : DEFAULT_MIN_BITS;
    const threadCount = Number.isInteger(threads) && threads >= 1 && threads <= 256 ? threads : 4;
    const args = [
      path.resolve(configDir),
      path.resolve(ivkDir),
      path.resolve(reqPath),
      path.resolve(yPath),
      path.resolve(proofPath),
      '-id',
      modelId,
      '-bits',
      String(bits),
      '-j',
      String(threadCount),
    ];

    if (policy.allow_within_limits === true && policy.clipped_gap) {
      const { C, theta, cap, s, sh } = policy.clipped_gap;
      if ([C, theta, cap, s, sh].every((n) => Number.isInteger(n) && n >= 0)) {
        args.push('-policy', `clipped-gap,${C},${theta},${cap},${s},${sh}`);
      } else {
        return resolve({ valid: false, reason: 'Invalid policy.clipped_gap parameters' });
      }
    }

    if (policy.require_no_pow === true) {
      args.push('-no-proof-of-work');
    }

    const opts = {
      env: {}, // Strictly empty environment
      shell: false,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: maxOutputBytes,
      windowsHide: true,
      encoding: 'utf8',
    };

    execFile(path.resolve(cpVerifyBin), args, opts, (err, stdout, stderr) => {
      if (err) {
        if (err.killed || err.signal === 'SIGKILL') {
          return resolve({
            valid: false,
            reason: `cp_verify timed out or killed (${err.signal || 'SIGKILL'})`,
            exitCode: null,
            stdout: stdout || '',
            stderr: stderr || '',
          });
        }
        const exitCode = typeof err.code === 'number' ? err.code : 1;
        const lastLine = String(stdout || '')
          .trimEnd()
          .split('\n')
          .pop();
        return resolve({
          valid: false,
          reason: `cp_verify rejected proof (exit=${exitCode}${lastLine ? `, last="${lastLine}"` : ''})`,
          exitCode,
          stdout: stdout || '',
          stderr: stderr || '',
        });
      }

      const checked = parseAndValidateCpVerifyOutput({
        stdout: stdout || '',
        exitCode: 0,
        expectedModelId: modelId,
        expectedReq,
        policy,
      });

      return resolve({
        ...checked,
        exitCode: 0,
        stdout: stdout || '',
        stderr: stderr || '',
      });
    });
  });
}

module.exports = {
  DEFAULT_VERIFY_TIMEOUT_MS,
  MAX_VERIFIER_STDOUT_BYTES,
  DEFAULT_MIN_BITS,
  DEFAULT_MAGIC_ASCII,
  DEFAULT_VOCAB_BITS,
  HEADER_BYTES_LEN,
  sha256Hex,
  normalizeHex64,
  normalizeMagic,
  parseReqBytes,
  encodeReqBytes,
  parseYBytes,
  encodeYBytes,
  validateVocabPackingParams,
  encodeSettlementHeaderTokens,
  decodeSettlementHeaderTokens,
  parseCoveredLine,
  parseAndValidateCpVerifyOutput,
  runCpVerify,
};
