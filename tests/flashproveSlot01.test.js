'use strict';

// Prevent eager RPC autodiscovery when TradeLayer modules load in unit/integration tests
process.env.TL_SKIP_RPC_BOOT = '1';
process.env.AUTODETECT = '0';
process.env.CHAIN = 'BTC';
process.env.TL_FORCE_TEST = '1';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const REPO_ROOT = path.resolve(__dirname, '..');
const FLASHPROVE_DIR = path.join(REPO_ROOT, 'deps', 'FlashProve');
const CP_VERIFY_BIN = path.join(FLASHPROVE_DIR, 'bin', 'cp_verify');
const EXAMPLE_DIR = path.join(FLASHPROVE_DIR, 'examples', 'accepted-proof');
const EXAMPLE_MODEL_ID = fs.readFileSync(path.join(EXAMPLE_DIR, 'ID.txt'), 'utf8').trim().toLowerCase();

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function flipFirstBitHex64(hex64) {
  const buf = Buffer.from(hex64, 'hex');
  buf[0] ^= 0x01;
  return buf.toString('hex');
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

/**
 * Write a complete sidecar bundle under `<sidecarDir>/<bundle_hash>/` using
 * FlashProve's `examples/accepted-proof` files (or optional req/y/proof overrides).
 */
function writeSidecarBundle({
  sidecarDir,
  policyObj,
  payouts,
  reqBytesOverride = null,
  yBytesOverride = null,
  proofBytesOverride = null,
  manifestOverrides = {},
  bundleHashDirOverride = null,
}) {
  const reqBytes = reqBytesOverride || fs.readFileSync(path.join(EXAMPLE_DIR, 'example.req'));
  const yBytes = yBytesOverride || fs.readFileSync(path.join(EXAMPLE_DIR, 'example.y'));
  const proofBytes = proofBytesOverride || fs.readFileSync(path.join(EXAMPLE_DIR, 'example.proof'));

  const policyBytes = Buffer.from(JSON.stringify(policyObj), 'utf8');
  const escrowPolicyHash = sha256Hex(policyBytes);

  const manifestObj = {
    version: 1,
    slot_id: 1,
    req_sha256: sha256Hex(reqBytes),
    y_sha256: sha256Hex(yBytes),
    proof_sha256: sha256Hex(proofBytes),
    payouts,
    ...manifestOverrides,
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj), 'utf8');
  const bundleHash = sha256Hex(manifestBytes);

  const dirName = bundleHashDirOverride || bundleHash;
  const bundleDir = path.join(sidecarDir, dirName);
  fs.mkdirSync(bundleDir, { recursive: true });
  copyDirRecursive(path.join(EXAMPLE_DIR, 'config'), path.join(bundleDir, 'config'));
  copyDirRecursive(path.join(EXAMPLE_DIR, 'ivk'), path.join(bundleDir, 'ivk'));
  fs.writeFileSync(path.join(bundleDir, 'policy.json'), policyBytes);
  fs.writeFileSync(path.join(bundleDir, 'manifest.json'), manifestBytes);
  fs.writeFileSync(path.join(bundleDir, 'req'), reqBytes);
  fs.writeFileSync(path.join(bundleDir, 'y'), yBytes);
  fs.writeFileSync(path.join(bundleDir, 'proof'), proofBytes);

  return {
    bundleDir,
    bundleHash,
    escrowPolicyHash,
    reqBytes,
    yBytes,
    proofBytes,
    policyBytes,
    manifestBytes,
  };
}

/**
 * Load an isolated TradeLayer stack backed by a fresh temp NeDB directory,
 * with real TxIndex, Types, Validity, Logic, TallyMap, PropertyList, Consensus.
 */
async function createIsolatedTradeLayerEnv() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-slot01-test-'));
  const nedbRoot = path.join(tmpRoot, 'nedb');
  const sidecarDir = path.join(tmpRoot, 'sidecars');
  fs.mkdirSync(nedbRoot, { recursive: true });
  fs.mkdirSync(sidecarDir, { recursive: true });

  process.env.TL_SKIP_RPC_BOOT = '1';
  process.env.AUTODETECT = '0';
  process.env.CHAIN = 'BTC';
  process.env.TL_FORCE_TEST = '1';
  process.env.TL_NEDB_ROOT = nedbRoot;
  process.env.TL_INF_SIDECAR_DIR = sidecarDir;
  process.env.TL_FLASHPROVE_CP_VERIFY_BIN = CP_VERIFY_BIN;

  // bitcore-lib-ltc sets global._litecore version guard; clear before jest.resetModules()
  delete global._litecore;
  delete global._bitcore;
  jest.resetModules();

  const db = require('../src/db.js');
  await db.init('BTC');

  const PropertyManager = require('../src/property.js');
  const TallyMap = require('../src/tally.js');
  const Consensus = require('../src/consensus.js');
  const TxIndex = require('../src/txIndex.js');
  const Types = require('../src/types.js');
  const Logic = require('../src/logic.js');
  const InferenceEscrow = require('../src/inferenceEscrow.js');
  const FlashProve = require('../src/flashproveVerifier.js');

  // Seed Property 1 ("TL") and fund sender with 1000 tokens
  const propMgr = PropertyManager.getInstance();
  const funder = 'bcrt1qfunder000000000000000000000000000001';
  await propMgr.addProperty(1, 'TL', 10000, 'Fixed', 0, funder, '');
  await TallyMap.updateBalance(funder, 1, 1000, 0, 0, 0, 'genesisSeed', 1, 'seed-tx-1');
  const initialMainHash = await Consensus.updateMainHash(1);

  async function processRawOpReturnTx({
    txid,
    sender,
    opReturnDataBuf,
    blockHeight,
  }) {
    const scriptHex = InferenceEscrow.buildOpReturnScriptHex(opReturnDataBuf);
    TxIndex.client = {
      decoderawtransaction: async () => ({
        txid,
        vout: [{ n: 0, value: 0, scriptPubKey: { type: 'nulldata', hex: scriptHex } }],
      }),
    };

    const decodedRaw = await TxIndex.DecodeRawTransaction('00');
    if (!decodedRaw || decodedRaw.marker !== 'tl') {
      return { valid: false, reason: 'OP_RETURN marker not detected', decodedRaw };
    }

    const { type, body } = Types.parsePayloadTypeAndBody(decodedRaw.payload);
    const decodedParams = await Types.decodePayload(
      txid,
      type,
      decodedRaw.marker,
      body,
      sender,
      [],
      0,
      0,
      blockHeight
    );
    decodedParams.block = blockHeight;

    let logicResult = null;
    if (decodedParams.valid === true) {
      logicResult = await Logic.typeSwitch(type, decodedParams);
    }

    await Consensus.markTxAsProcessed(txid, decodedParams);
    const mainHash = await Consensus.getMainHash();
    return {
      valid: decodedParams.valid === true,
      reason: decodedParams.reason || '',
      type,
      decodedRaw,
      decodedParams,
      logicResult,
      mainHash,
    };
  }

  return {
    tmpRoot,
    sidecarDir,
    funder,
    initialMainHash,
    db,
    TallyMap,
    Consensus,
    TxIndex,
    Types,
    Logic,
    InferenceEscrow,
    FlashProve,
    processRawOpReturnTx,
    cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true }),
  };
}

describe('TradeLayer Slot 0x01 FlashProve Inference-Proof Settlement', () => {
  jest.setTimeout(180_000);

  test('OP_RETURN binary frames fit strictly under Bitcoin 80-byte limit and round-trip cleanly', () => {
    const InferenceEscrow = require('../src/inferenceEscrow.js');
    const TxIndex = require('../src/txIndex.js');
    const Types = require('../src/types.js');

    const policyHash = 'a'.repeat(64);
    const createBuf = Types.encodePayload(36, {
      property_id: 1,
      amount: 250.5,
      slot_id: 1,
      policy_mode: 1,
      escrow_policy_hash: policyHash,
    });
    expect(Buffer.isBuffer(createBuf)).toBe(true);
    expect(createBuf.length).toBe(50);
    expect(createBuf.length).toBeLessThanOrEqual(80);
    expect(createBuf.subarray(0, 2).toString('ascii')).toBe('tl');

    const createScriptHex = InferenceEscrow.buildOpReturnScriptHex(createBuf);
    expect(Buffer.from(createScriptHex, 'hex').length).toBe(52); // <= 83 MAX_OP_RETURN_RELAY

    const decodedCreate = InferenceEscrow.decodeInfEscrowCreate(createBuf);
    expect(decodedCreate.malformed).toBe(false);
    expect(decodedCreate.property_id).toBe(1);
    expect(decodedCreate.amount).toBe(250.5);
    expect(decodedCreate.slot_id).toBe(1);
    expect(decodedCreate.policy_mode).toBe(1);
    expect(decodedCreate.escrow_policy_hash).toBe(policyHash);

    const escrowId = 'b'.repeat(64);
    const bundleHash = 'c'.repeat(64);
    const settleBuf = Types.encodePayload(37, {
      escrow_id: escrowId,
      nonce: 1,
      bundle_hash: bundleHash,
    });
    expect(Buffer.isBuffer(settleBuf)).toBe(true);
    expect(settleBuf.length).toBe(76);
    expect(settleBuf.length).toBeLessThanOrEqual(80);
    expect(settleBuf.subarray(0, 2).toString('ascii')).toBe('tl');

    const settleScriptHex = InferenceEscrow.buildOpReturnScriptHex(settleBuf);
    expect(Buffer.from(settleScriptHex, 'hex').length).toBe(79); // OP_RETURN + PUSHDATA1(0x4c) + 0x4c + 76 <= 83

    const decodedSettle = InferenceEscrow.decodeInfSettle(settleBuf);
    expect(decodedSettle.malformed).toBe(false);
    expect(decodedSettle.escrow_id).toBe(escrowId);
    expect(decodedSettle.nonce).toBe(1);
    expect(decodedSettle.bundle_hash).toBe(bundleHash);

    // Check TxIndex OP_RETURN pushdata extractor
    const extracted = TxIndex.parseOpReturnPushData(settleScriptHex);
    expect(extracted.equals(settleBuf)).toBe(true);
  });

  test('1. Mode 1 (fixed payees) valid settlement using FlashProve examples/accepted-proof bundle', async () => {
    const env = await createIsolatedTradeLayerEnv();
    try {
      const payouts = [
        { address: 'bcrt1qalice0000000000000000000000000000001', amount: 60 },
        { address: 'bcrt1qbob000000000000000000000000000000002', amount: 40 },
      ];
      const fixedHash = env.InferenceEscrow.computePayoutCommitment(payouts);
      const policyObj = {
        slot_id: 1,
        policy_mode: 1,
        model_commitment_id: EXAMPLE_MODEL_ID,
        fixed_payout_manifest_hash: fixedHash,
        min_reply_tokens: 4,
        min_bits: 128,
        min_least_round_bits: 128,
        allow_within_limits: false,
      };

      const bundle = writeSidecarBundle({
        sidecarDir: env.sidecarDir,
        policyObj,
        payouts,
      });

      // Step A: INF_ESCROW_CREATE (fund 100 TL)
      const createBuf = env.Types.encodePayload(36, {
        property_id: 1,
        amount: 100,
        slot_id: 1,
        policy_mode: 1,
        escrow_policy_hash: bundle.escrowPolicyHash,
      });
      const createRes = await env.processRawOpReturnTx({
        txid: '11'.repeat(32),
        sender: env.funder,
        opReturnDataBuf: createBuf,
        blockHeight: 10,
      });
      expect(createRes.valid).toBe(true);
      expect(createRes.mainHash).not.toBe(env.initialMainHash);

      const escrowId = createRes.decodedParams.escrow_id;
      const funderAfterCreate = await env.TallyMap.getTally(env.funder, 1);
      expect(funderAfterCreate.available).toBe(900);

      const escrowBefore = await env.InferenceEscrow.getEscrow(escrowId);
      expect(escrowBefore.balance).toBe(100);
      expect(escrowBefore.nonce).toBe(0);
      expect(escrowBefore.spent_req_hashes).toEqual({});

      // Step B: INF_SETTLE (submitted by an unprivileged relayer)
      const relayer = 'bcrt1qrelayer00000000000000000000000000099';
      const settleBuf = env.Types.encodePayload(37, {
        escrow_id: escrowId,
        nonce: 1,
        bundle_hash: bundle.bundleHash,
      });
      const settleRes = await env.processRawOpReturnTx({
        txid: '22'.repeat(32),
        sender: relayer,
        opReturnDataBuf: settleBuf,
        blockHeight: 11,
      });

      expect(settleRes.valid).toBe(true);
      expect(settleRes.decodedParams.settlement.verifierResult.verdict).toBe('YES');
      expect(settleRes.decodedParams.settlement.verifierResult.resultV1.id).toBe(EXAMPLE_MODEL_ID);
      expect(settleRes.decodedParams.settlement.verifierResult.resultV1.tokens).toBe('61..63');
      expect(settleRes.decodedParams.settlement.verifierResult.resultV1.y).toBe('yes');
      expect(settleRes.mainHash).not.toBe(createRes.mainHash);

      // Verify exact payee credits & escrow accounting
      const aliceBal = await env.TallyMap.getTally(payouts[0].address, 1);
      const bobBal = await env.TallyMap.getTally(payouts[1].address, 1);
      const relayerBal = await env.TallyMap.getTally(relayer, 1);
      expect(aliceBal.available).toBe(60);
      expect(bobBal.available).toBe(40);
      expect(relayerBal ? relayerBal.available || 0 : 0).toBe(0);

      const escrowAfter = await env.InferenceEscrow.getEscrow(escrowId);
      expect(escrowAfter.balance).toBe(0);
      expect(escrowAfter.nonce).toBe(1);
      const expectedNullifier = env.InferenceEscrow.computeReqNullifier(bundle.reqBytes, bundle.yBytes);
      expect(escrowAfter.spent_req_hashes[expectedNullifier]).toBeDefined();
    } finally {
      env.cleanup();
    }
  });

  test('2. Mode 1 relayer attack: swapping one payee address in manifest.json and recomputing bundle_hash is rejected', async () => {
    const env = await createIsolatedTradeLayerEnv();
    try {
      const honestPayouts = [
        { address: 'bcrt1qalice0000000000000000000000000000001', amount: 60 },
        { address: 'bcrt1qbob000000000000000000000000000000002', amount: 40 },
      ];
      const fixedHash = env.InferenceEscrow.computePayoutCommitment(honestPayouts);
      const policyObj = {
        slot_id: 1,
        policy_mode: 1,
        model_commitment_id: EXAMPLE_MODEL_ID,
        fixed_payout_manifest_hash: fixedHash,
        min_reply_tokens: 4,
      };
      const policyHash = env.InferenceEscrow.computePolicyHash(Buffer.from(JSON.stringify(policyObj), 'utf8'));

      // Create Mode 1 escrow locked to honestPayouts
      const createBuf = env.Types.encodePayload(36, {
        property_id: 1,
        amount: 100,
        slot_id: 1,
        policy_mode: 1,
        escrow_policy_hash: policyHash,
      });
      const createRes = await env.processRawOpReturnTx({
        txid: '31'.repeat(32),
        sender: env.funder,
        opReturnDataBuf: createBuf,
        blockHeight: 20,
      });
      expect(createRes.valid).toBe(true);
      const escrowId = createRes.decodedParams.escrow_id;
      const mainHashBeforeAttack = createRes.mainHash;

      // Relayer swaps Bob's address to Attacker's address and recomputes bundle_hash cleanly
      const attackerAddr = 'bcrt1qattacker0000000000000000000000000666';
      const tamperedPayouts = [
        { address: 'bcrt1qalice0000000000000000000000000000001', amount: 60 },
        { address: attackerAddr, amount: 40 },
      ];
      const tamperedBundle = writeSidecarBundle({
        sidecarDir: env.sidecarDir,
        policyObj,
        payouts: tamperedPayouts,
      });

      const settleBuf = env.Types.encodePayload(37, {
        escrow_id: escrowId,
        nonce: 1,
        bundle_hash: tamperedBundle.bundleHash,
      });
      const attackRes = await env.processRawOpReturnTx({
        txid: '32'.repeat(32),
        sender: attackerAddr,
        opReturnDataBuf: settleBuf,
        blockHeight: 21,
      });

      expect(attackRes.valid).toBe(false);
      expect(attackRes.reason).toMatch(/Mode 1 payout binding mismatch/i);
      expect(attackRes.mainHash).toBe(mainHashBeforeAttack);

      // Zero state mutation
      const escrowAfter = await env.InferenceEscrow.getEscrow(escrowId);
      expect(escrowAfter.balance).toBe(100);
      expect(escrowAfter.nonce).toBe(0);
      expect(await env.TallyMap.getTally(attackerAddr, 1)).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test('3. Mode 2 (prompt-bound dynamic payees): deterministic token-header rejects 1-byte payee/nonce edits and cp_verify rejects any edit to .req bytes', async () => {
    const env = await createIsolatedTradeLayerEnv();
    try {
      const escrowId = 'ab'.repeat(32);
      const nonce = 1;
      const payouts = [
        { address: 'bcrt1qalice0000000000000000000000000000001', amount: 75 },
        { address: 'bcrt1qbob000000000000000000000000000000002', amount: 25 },
      ];
      const payoutCommitment = env.InferenceEscrow.computePayoutCommitment(payouts);

      // Build Mode 2 deterministic header tokens (vocabBits = 9 -> 47 tokens in [0..511], fits inside T=64, r=60!)
      const headerTokens = env.FlashProve.encodeSettlementHeaderTokens({
        magic: 'TL01',
        escrowId,
        nonce,
        payoutCommitment,
        vocabBits: 9,
        tokenBase: 0,
      });
      expect(headerTokens.length).toBe(47);
      expect(headerTokens.every((t) => Number.isInteger(t) && t >= 0 && t < 512)).toBe(true);

      // Assemble prompt[0..60] + reply[61..63], r=60, e=64
      const baseReqBytes = fs.readFileSync(path.join(EXAMPLE_DIR, 'example.req'));
      const baseReq = env.FlashProve.parseReqBytes(baseReqBytes);
      const mode2Tokens = baseReq.tokens.slice();
      for (let i = 0; i < headerTokens.length; i++) {
        mode2Tokens[i] = headerTokens[i];
      }
      const mode2ReqBytes = env.FlashProve.encodeReqBytes({
        tokens: mode2Tokens,
        r: baseReq.r,
        e: baseReq.e,
      });

      // Helper round-trip decode succeeds and matches exact (escrow_id_prefix, nonce, payout_commitment)
      const parsedMode2Req = env.FlashProve.parseReqBytes(mode2ReqBytes);
      const decoded = env.FlashProve.decodeSettlementHeaderTokens(parsedMode2Req.promptTokens, {
        magic: 'TL01',
        vocabBits: 9,
        tokenBase: 0,
      });
      expect(decoded.valid).toBe(true);
      expect(decoded.escrow_id_prefix).toBe(escrowId.slice(0, 16));
      expect(decoded.nonce).toBe(1n);
      expect(decoded.payout_commitment).toBe(payoutCommitment);

      // 3a. Any 1-byte change to a payee address in manifest.json breaks payout_commitment binding BEFORE cp_verify
      const policyObj = {
        slot_id: 1,
        policy_mode: 2,
        model_commitment_id: EXAMPLE_MODEL_ID,
        magic: 'TL01',
        min_reply_tokens: 4,
        vocab_bits: 9,
        token_base: 0,
        token_offset: 0,
      };
      const policyBytes = Buffer.from(JSON.stringify(policyObj), 'utf8');
      const policyHash = sha256Hex(policyBytes);

      const createBuf = env.Types.encodePayload(36, {
        property_id: 1,
        amount: 100,
        slot_id: 1,
        policy_mode: 2,
        escrow_policy_hash: policyHash,
      });
      const createRes = await env.processRawOpReturnTx({
        txid: '41'.repeat(32),
        sender: env.funder,
        opReturnDataBuf: createBuf,
        blockHeight: 30,
      });
      expect(createRes.valid).toBe(true);
      const realEscrowId = createRes.decodedParams.escrow_id;

      // Encode header bound to realEscrowId, nonce=1, honest payouts
      const boundHeader = env.FlashProve.encodeSettlementHeaderTokens({
        magic: 'TL01',
        escrowId: realEscrowId,
        nonce: 1,
        payoutCommitment,
        vocabBits: 9,
      });
      const boundTokens = baseReq.tokens.slice();
      for (let i = 0; i < boundHeader.length; i++) boundTokens[i] = boundHeader[i];
      const boundReqBytes = env.FlashProve.encodeReqBytes({
        tokens: boundTokens,
        r: baseReq.r,
        e: baseReq.e,
      });

      // 1-byte flip in payee address ('...0001' -> '...0009')
      const oneByteSwappedPayouts = [
        { address: 'bcrt1qalice0000000000000000000000000000009', amount: 75 },
        { address: 'bcrt1qbob000000000000000000000000000000002', amount: 25 },
      ];
      const swappedBundle = writeSidecarBundle({
        sidecarDir: env.sidecarDir,
        policyObj,
        payouts: oneByteSwappedPayouts,
        reqBytesOverride: boundReqBytes,
      });
      const escrowObj = await env.InferenceEscrow.getEscrow(realEscrowId);
      const swappedCheck = await env.InferenceEscrow.validateInferenceSettlement({
        escrow: escrowObj,
        nonce: 1,
        bundle_hash: swappedBundle.bundleHash,
        sidecarDir: env.sidecarDir,
        cpVerifyBin: CP_VERIFY_BIN,
      });
      expect(swappedCheck.valid).toBe(false);
      expect(swappedCheck.reason).toMatch(/Mode 2 prompt header payout_commitment/i);

      // 3b. Wrong nonce in header (header encoded for nonce=2, submitted at nonce=1) -> rejected
      const wrongNonceHeader = env.FlashProve.encodeSettlementHeaderTokens({
        magic: 'TL01',
        escrowId: realEscrowId,
        nonce: 2,
        payoutCommitment,
        vocabBits: 9,
      });
      const wrongNonceTokens = baseReq.tokens.slice();
      for (let i = 0; i < wrongNonceHeader.length; i++) wrongNonceTokens[i] = wrongNonceHeader[i];
      const wrongNonceReqBytes = env.FlashProve.encodeReqBytes({
        tokens: wrongNonceTokens,
        r: baseReq.r,
        e: baseReq.e,
      });
      const wrongNonceBundle = writeSidecarBundle({
        sidecarDir: env.sidecarDir,
        policyObj,
        payouts,
        reqBytesOverride: wrongNonceReqBytes,
      });
      const wrongNonceCheck = await env.InferenceEscrow.validateInferenceSettlement({
        escrow: escrowObj,
        nonce: 1,
        bundle_hash: wrongNonceBundle.bundleHash,
        sidecarDir: env.sidecarDir,
        cpVerifyBin: CP_VERIFY_BIN,
      });
      expect(wrongNonceCheck.valid).toBe(false);
      expect(wrongNonceCheck.reason).toMatch(/Mode 2 prompt header nonce/i);

      // 3c. Relayer edits .req bytes to embed the Mode 2 header (matching manifest.json!) without a valid proof ->
      //     header check passes, then real FlashProve `cp_verify` REJECTS the edited .req!
      const editedReqBundle = writeSidecarBundle({
        sidecarDir: env.sidecarDir,
        policyObj,
        payouts,
        reqBytesOverride: boundReqBytes,
      });
      const editedReqSettleBuf = env.Types.encodePayload(37, {
        escrow_id: realEscrowId,
        nonce: 1,
        bundle_hash: editedReqBundle.bundleHash,
      });
      const editedReqRes = await env.processRawOpReturnTx({
        txid: '42'.repeat(32),
        sender: 'bcrt1qrelayer00000000000000000000000000099',
        opReturnDataBuf: editedReqSettleBuf,
        blockHeight: 31,
      });
      expect(editedReqRes.valid).toBe(false);
      expect(editedReqRes.reason).toMatch(/cp_verify rejected proof/i);
      expect(editedReqRes.mainHash).toBe(createRes.mainHash);

      // 3d. Also confirm real `cp_verify` directly rejects a 1-bit edit to `examples/accepted-proof/example.req`
      const oneBitEditedReq = Buffer.from(baseReqBytes);
      oneBitEditedReq[0] ^= 0x01; // flip 1 bit in token 0
      const tmpReqPath = path.join(env.tmpRoot, 'edited.req');
      fs.writeFileSync(tmpReqPath, oneBitEditedReq);
      const cpRes = await env.FlashProve.runCpVerify({
        cpVerifyBin: CP_VERIFY_BIN,
        configDir: path.join(EXAMPLE_DIR, 'config'),
        ivkDir: path.join(EXAMPLE_DIR, 'ivk'),
        reqPath: tmpReqPath,
        yPath: path.join(EXAMPLE_DIR, 'example.y'),
        proofPath: path.join(EXAMPLE_DIR, 'example.proof'),
        modelCommitmentId: EXAMPLE_MODEL_ID,
        expectedReq: env.FlashProve.parseReqBytes(oneBitEditedReq),
      });
      expect(cpRes.valid).toBe(false);
      expect(cpRes.exitCode).toBe(1);
    } finally {
      env.cleanup();
    }
  });

  test('4. Replay attack: resubmitting the same (req, y, proof) with nonce + 1 is rejected by spent_req_hashes', async () => {
    const env = await createIsolatedTradeLayerEnv();
    try {
      const payouts = [
        { address: 'bcrt1qalice0000000000000000000000000000001', amount: 30 },
      ];
      const fixedHash = env.InferenceEscrow.computePayoutCommitment(payouts);
      const policyObj = {
        slot_id: 1,
        policy_mode: 1,
        model_commitment_id: EXAMPLE_MODEL_ID,
        fixed_payout_manifest_hash: fixedHash,
        min_reply_tokens: 4,
      };
      const bundle = writeSidecarBundle({
        sidecarDir: env.sidecarDir,
        policyObj,
        payouts,
      });

      // Fund 100 TL (enough for multiple 30-TL settlements if replay were not blocked!)
      const createBuf = env.Types.encodePayload(36, {
        property_id: 1,
        amount: 100,
        slot_id: 1,
        policy_mode: 1,
        escrow_policy_hash: bundle.escrowPolicyHash,
      });
      const createRes = await env.processRawOpReturnTx({
        txid: '51'.repeat(32),
        sender: env.funder,
        opReturnDataBuf: createBuf,
        blockHeight: 40,
      });
      expect(createRes.valid).toBe(true);
      const escrowId = createRes.decodedParams.escrow_id;

      // First settlement (nonce = 1) succeeds
      const settle1Buf = env.Types.encodePayload(37, {
        escrow_id: escrowId,
        nonce: 1,
        bundle_hash: bundle.bundleHash,
      });
      const settle1Res = await env.processRawOpReturnTx({
        txid: '52'.repeat(32),
        sender: 'bcrt1qrelayer00000000000000000000000000099',
        opReturnDataBuf: settle1Buf,
        blockHeight: 41,
      });
      expect(settle1Res.valid).toBe(true);
      const mainHashAfterFirst = settle1Res.mainHash;

      // Replay attempt with nonce = 2 and same (req, y, proof) -> MUST be rejected by spent_req_hashes
      const settle2Buf = env.Types.encodePayload(37, {
        escrow_id: escrowId,
        nonce: 2,
        bundle_hash: bundle.bundleHash,
      });
      const replayRes = await env.processRawOpReturnTx({
        txid: '53'.repeat(32),
        sender: 'bcrt1qrelayer00000000000000000000000000099',
        opReturnDataBuf: settle2Buf,
        blockHeight: 42,
      });
      expect(replayRes.valid).toBe(false);
      expect(replayRes.reason).toMatch(/Replay detected/i);
      expect(replayRes.mainHash).toBe(mainHashAfterFirst);

      // Escrow remains at 70 TL, nonce 1, Alice paid only once (30 TL)
      const escrowAfter = await env.InferenceEscrow.getEscrow(escrowId);
      expect(escrowAfter.balance).toBe(70);
      expect(escrowAfter.nonce).toBe(1);
      expect((await env.TallyMap.getTally(payouts[0].address, 1)).available).toBe(30);
    } finally {
      env.cleanup();
    }
  });

  test('5. Wrong model attack: escrow policy bound to a 1-bit-flipped model_commitment_id is rejected by cp_verify -id', async () => {
    const env = await createIsolatedTradeLayerEnv();
    try {
      const payouts = [
        { address: 'bcrt1qalice0000000000000000000000000000001', amount: 50 },
      ];
      const fixedHash = env.InferenceEscrow.computePayoutCommitment(payouts);
      const flippedModelId = flipFirstBitHex64(EXAMPLE_MODEL_ID);
      expect(flippedModelId).not.toBe(EXAMPLE_MODEL_ID);

      // Even if a malicious relayer puts the real EXAMPLE_MODEL_ID inside manifest.json,
      // TradeLayer MUST pass policy.model_commitment_id (flippedModelId) to cp_verify -id.
      const policyObj = {
        slot_id: 1,
        policy_mode: 1,
        model_commitment_id: flippedModelId,
        fixed_payout_manifest_hash: fixedHash,
        min_reply_tokens: 4,
      };
      const bundle = writeSidecarBundle({
        sidecarDir: env.sidecarDir,
        policyObj,
        payouts,
        manifestOverrides: { model_commitment_id: EXAMPLE_MODEL_ID }, // spoofed field ignored by TradeLayer
      });

      const createBuf = env.Types.encodePayload(36, {
        property_id: 1,
        amount: 50,
        slot_id: 1,
        policy_mode: 1,
        escrow_policy_hash: bundle.escrowPolicyHash,
      });
      const createRes = await env.processRawOpReturnTx({
        txid: '61'.repeat(32),
        sender: env.funder,
        opReturnDataBuf: createBuf,
        blockHeight: 50,
      });
      expect(createRes.valid).toBe(true);
      const escrowId = createRes.decodedParams.escrow_id;

      const settleBuf = env.Types.encodePayload(37, {
        escrow_id: escrowId,
        nonce: 1,
        bundle_hash: bundle.bundleHash,
      });
      const settleRes = await env.processRawOpReturnTx({
        txid: '62'.repeat(32),
        sender: 'bcrt1qrelayer00000000000000000000000000099',
        opReturnDataBuf: settleBuf,
        blockHeight: 51,
      });

      expect(settleRes.valid).toBe(false);
      expect(settleRes.reason).toMatch(/model-statement|cp_verify rejected proof/i);
      expect(settleRes.mainHash).toBe(createRes.mainHash);

      const escrowAfter = await env.InferenceEscrow.getEscrow(escrowId);
      expect(escrowAfter.balance).toBe(50);
      expect(escrowAfter.nonce).toBe(0);
      expect(await env.TallyMap.getTally(payouts[0].address, 1)).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test('6. Missing sidecar bundle -> deterministic no-op with zero crash and zero state mutation', async () => {
    const env = await createIsolatedTradeLayerEnv();
    try {
      const policyObj = {
        slot_id: 1,
        policy_mode: 1,
        model_commitment_id: EXAMPLE_MODEL_ID,
        fixed_payout_manifest_hash: 'e'.repeat(64),
      };
      const policyHash = env.InferenceEscrow.computePolicyHash(Buffer.from(JSON.stringify(policyObj), 'utf8'));

      const createBuf = env.Types.encodePayload(36, {
        property_id: 1,
        amount: 50,
        slot_id: 1,
        policy_mode: 1,
        escrow_policy_hash: policyHash,
      });
      const createRes = await env.processRawOpReturnTx({
        txid: '71'.repeat(32),
        sender: env.funder,
        opReturnDataBuf: createBuf,
        blockHeight: 60,
      });
      expect(createRes.valid).toBe(true);
      const escrowId = createRes.decodedParams.escrow_id;

      // Point INF_SETTLE at a nonexistent bundle_hash
      const missingBundleHash = 'f'.repeat(64);
      const settleBuf = env.Types.encodePayload(37, {
        escrow_id: escrowId,
        nonce: 1,
        bundle_hash: missingBundleHash,
      });
      const res = await env.processRawOpReturnTx({
        txid: '72'.repeat(32),
        sender: 'bcrt1qrelayer00000000000000000000000000099',
        opReturnDataBuf: settleBuf,
        blockHeight: 61,
      });

      expect(res.valid).toBe(false);
      expect(res.reason).toMatch(/Missing sidecar/i);
      expect(res.mainHash).toBe(createRes.mainHash);

      const escrowAfter = await env.InferenceEscrow.getEscrow(escrowId);
      expect(escrowAfter.balance).toBe(50);
      expect(escrowAfter.nonce).toBe(0);
      expect(escrowAfter.spent_req_hashes).toEqual({});
    } finally {
      env.cleanup();
    }
  });

  test('7. Strict cp_verify stdout parser rejects TEST BUILD, unauthorized WITHIN LIMITS, bad PoW, and coverage mismatches', () => {
    const FlashProve = require('../src/flashproveVerifier.js');
    const validStdout = [
      'commitment ID: ' + EXAMPLE_MODEL_ID,
      'covered: r=60 e=64 T=64 C=256 theta=256 cap=0 s=16 sh=8 positions=60..63 tokens=61..63 y=yes next-token=no policy=exact-match above-clip=0 (places in the request; y=yes: extra)',
      'commitment: 49 closeness rounds of the one-time files rest on another source than the bound within a third of the distance; the table has a record: the binding of the weights rests on the theorem on codes (ePrint 2025/2055, Theorem 4.6), taken as given',
      'proof of work: up to 32 bits counted in 38 rounds; with it the least round has 128.00 bits, without it 96.23 bits',
      `result-v1 status=0 claim=exact-match id=${EXAMPLE_MODEL_ID} bits=128 work=32 work-rounds=38 least-round=128.00 least-round-without-work=96.23 commitment-assumed-rounds=49 record=1 r=60 e=64 T=64 tokens=61..63 y=yes policy=exact-match C=256 theta=256 cap=0 s=16 sh=8 sT=4 F=24 above-clip=0 leaf=0 stages=key,leaf,request dw=8 build=${'4'.repeat(64)}`,
      'YES',
    ].join('\n') + '\n';

    const expectedReq = { r: 60, e: 64, T: 64 };

    // Baseline valid output passes
    const ok = FlashProve.parseAndValidateCpVerifyOutput({
      stdout: validStdout,
      exitCode: 0,
      expectedModelId: EXAMPLE_MODEL_ID,
      expectedReq,
      policy: { min_bits: 128, min_least_round_bits: 128, min_pow_bits: 0 },
    });
    expect(ok.valid).toBe(true);

    // Rejects TEST BUILD banner even with exitCode 0 and YES
    const testBuild = FlashProve.parseAndValidateCpVerifyOutput({
      stdout: 'TEST BUILD: not for verification\n' + validStdout,
      exitCode: 0,
      expectedModelId: EXAMPLE_MODEL_ID,
      expectedReq,
    });
    expect(testBuild.valid).toBe(false);
    expect(testBuild.reason).toMatch(/TEST BUILD/i);

    // Rejects WITHIN LIMITS unless explicitly allowed in policy.json
    const withinLimitsStdout = [
      'covered: r=60 e=64 T=64 C=1000 theta=500 cap=1 s=16 sh=8 positions=60..63 tokens=61..63 y=yes next-token=no policy=clipped-gap above-clip=0',
      'commitment: 49 closeness rounds of the one-time files rest on another source than the bound within a third of the distance; the table has a record: theorem on codes',
      'proof of work: up to 32 bits counted in 38 rounds; with it the least round has 128.00 bits, without it 96.23 bits',
      `result-v1 status=0 claim=policy id=${EXAMPLE_MODEL_ID} bits=128 work=32 work-rounds=38 least-round=128.00 least-round-without-work=96.23 commitment-assumed-rounds=49 record=1 r=60 e=64 T=64 tokens=61..63 y=yes policy=clipped-gap C=1000 theta=500 cap=1 s=16 sh=8 sT=4 F=24 above-clip=0 leaf=0 stages=key,leaf,request dw=8 build=${'4'.repeat(64)}`,
      'WITHIN LIMITS: clipped-gap C=1000 theta=500 cap=1 s=16 sh=8',
    ].join('\n') + '\n';

    const wlDenied = FlashProve.parseAndValidateCpVerifyOutput({
      stdout: withinLimitsStdout,
      exitCode: 0,
      expectedModelId: EXAMPLE_MODEL_ID,
      expectedReq,
      policy: { allow_within_limits: false },
    });
    expect(wlDenied.valid).toBe(false);
    expect(wlDenied.reason).toMatch(/WITHIN LIMITS/i);

    const wlAllowed = FlashProve.parseAndValidateCpVerifyOutput({
      stdout: withinLimitsStdout,
      exitCode: 0,
      expectedModelId: EXAMPLE_MODEL_ID,
      expectedReq,
      policy: {
        allow_within_limits: true,
        clipped_gap: { C: 1000, theta: 500, cap: 1, s: 16, sh: 8 },
      },
    });
    expect(wlAllowed.valid).toBe(true);

    // Rejects insufficient proof of work / require_no_pow
    const powTooLow = FlashProve.parseAndValidateCpVerifyOutput({
      stdout: validStdout,
      exitCode: 0,
      expectedModelId: EXAMPLE_MODEL_ID,
      expectedReq,
      policy: { require_no_pow: true },
    });
    expect(powTooLow.valid).toBe(false);

    // Rejects mismatched token range
    const badRange = FlashProve.parseAndValidateCpVerifyOutput({
      stdout: validStdout,
      exitCode: 0,
      expectedModelId: EXAMPLE_MODEL_ID,
      expectedReq: { r: 59, e: 64, T: 64 },
    });
    expect(badRange.valid).toBe(false);
  });

  test('8. Accounting safety: rejects unsorted payouts, duplicate payees, zero/negative/overflow amounts, and slot_id != 1', async () => {
    const InferenceEscrow = require('../src/inferenceEscrow.js');

    // Unsorted payouts rejected
    expect(
      InferenceEscrow.parseAndValidatePayouts([
        { address: 'bcrt1qbob000000000000000000000000000000002', amount: 10 },
        { address: 'bcrt1qalice0000000000000000000000000000001', amount: 10 },
      ]).valid
    ).toBe(false);

    // Duplicate payees rejected
    expect(
      InferenceEscrow.parseAndValidatePayouts([
        { address: 'bcrt1qalice0000000000000000000000000000001', amount: 10 },
        { address: 'bcrt1qalice0000000000000000000000000000001', amount: 10 },
      ]).valid
    ).toBe(false);

    // Zero / negative / uint64 overflow rejected
    expect(InferenceEscrow.parseAndValidatePayouts([{ address: 'bcrt1qalice0000000000000000000000000000001', amount: 0 }]).valid).toBe(false);
    expect(InferenceEscrow.parseAndValidatePayouts([{ address: 'bcrt1qalice0000000000000000000000000000001', amount: -5 }]).valid).toBe(false);
    expect(
      InferenceEscrow.parseAndValidatePayouts([
        { address: 'bcrt1qalice0000000000000000000000000000001', amount: '184467440737.09551615' },
        { address: 'bcrt1qbob000000000000000000000000000000002', amount: '0.00000001' },
      ]).valid
    ).toBe(false);

    // slot_id !== 1 rejected on INF_ESCROW_CREATE
    const env = await createIsolatedTradeLayerEnv();
    try {
      const badSlotBuf = env.Types.encodePayload(36, {
        property_id: 1,
        amount: 10,
        slot_id: 2,
        policy_mode: 1,
        escrow_policy_hash: 'a'.repeat(64),
      });
      const res = await env.processRawOpReturnTx({
        txid: '81'.repeat(32),
        sender: env.funder,
        opReturnDataBuf: badSlotBuf,
        blockHeight: 70,
      });
      expect(res.valid).toBe(false);
      expect(res.reason).toMatch(/slot_id=2, must be 1/i);
      expect(res.mainHash).toBe(env.initialMainHash);
    } finally {
      env.cleanup();
    }
  });
});
