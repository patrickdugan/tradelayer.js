'use strict';

/**
 * Real Bitcoin Core Regtest End-to-End Integration Test for TradeLayer Slot 0x01 FlashProve Settlement.
 *
 * Boots an isolated `bitcoind -regtest` instance, broadcasts real <=80-byte OP_RETURN transactions
 * (`INF_ESCROW_CREATE` = 50 B, `INF_SETTLE` = 76 B), mines blocks, decodes raw Bitcoin transactions
 * through `TxIndex.DecodeRawTransaction` -> `Types` -> `Validity` -> `Logic` -> `Consensus.updateMainHash`,
 * and verifies honest settlement plus relayer-swap, replay, wrong-model, and missing-sidecar attacks.
 */

const assert = require('assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const FLASHPROVE_DIR = path.join(REPO_ROOT, 'deps', 'FlashProve');
const CP_VERIFY_BIN = process.env.TL_FLASHPROVE_CP_VERIFY_BIN || path.join(FLASHPROVE_DIR, 'bin', 'cp_verify');
const EXAMPLE_DIR = path.join(FLASHPROVE_DIR, 'examples', 'accepted-proof');
const EXAMPLE_MODEL_ID = fs.readFileSync(path.join(EXAMPLE_DIR, 'ID.txt'), 'utf8').trim().toLowerCase();

function findBitcoind() {
  const candidates = [
    process.env.BITCOIND_BIN,
    '/usr/local/bin/bitcoind',
    '/usr/bin/bitcoind',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'bitcoind');
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('bitcoind binary not found; set BITCOIND_BIN or add bitcoind to PATH');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function rpcCall({ port, user, pass, wallet = null }, method, params = []) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '1.0', id: 'tl', method, params });
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: wallet ? `/wallet/${encodeURIComponent(wallet)}` : '/',
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          'Content-Length': Buffer.byteLength(body),
          Authorization: 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64'),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.error) {
              return reject(new Error(`RPC ${method} error (${parsed.error.code}): ${parsed.error.message}`));
            }
            resolve(parsed.result);
          } catch (err) {
            reject(new Error(`RPC ${method} parse failure (HTTP ${res.statusCode}): ${data.slice(0, 200)}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function waitForBitcoind(rpcCfg, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const info = await rpcCall(rpcCfg, 'getblockchaininfo');
      if (info && info.chain === 'regtest') return info;
    } catch (_) {
      // warming up
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timed out waiting for bitcoind -regtest RPC');
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function writeBundle({ sidecarDir, policyObj, payouts, manifestOverrides = {} }) {
  const reqBytes = fs.readFileSync(path.join(EXAMPLE_DIR, 'example.req'));
  const yBytes = fs.readFileSync(path.join(EXAMPLE_DIR, 'example.y'));
  const proofBytes = fs.readFileSync(path.join(EXAMPLE_DIR, 'example.proof'));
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

  const bundleDir = path.join(sidecarDir, bundleHash);
  fs.mkdirSync(bundleDir, { recursive: true });
  copyDirRecursive(path.join(EXAMPLE_DIR, 'config'), path.join(bundleDir, 'config'));
  copyDirRecursive(path.join(EXAMPLE_DIR, 'ivk'), path.join(bundleDir, 'ivk'));
  fs.writeFileSync(path.join(bundleDir, 'policy.json'), policyBytes);
  fs.writeFileSync(path.join(bundleDir, 'manifest.json'), manifestBytes);
  fs.writeFileSync(path.join(bundleDir, 'req'), reqBytes);
  fs.writeFileSync(path.join(bundleDir, 'y'), yBytes);
  fs.writeFileSync(path.join(bundleDir, 'proof'), proofBytes);

  return { bundleHash, escrowPolicyHash, reqBytes, yBytes };
}

async function main() {
  const bitcoindBin = findBitcoind();
  assert(fs.existsSync(CP_VERIFY_BIN), `cp_verify missing at ${CP_VERIFY_BIN}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-slot01-regtest-'));
  const btcDataDir = path.join(tmpRoot, 'btcdata');
  const nedbRoot = path.join(tmpRoot, 'nedb');
  const sidecarDir = path.join(tmpRoot, 'sidecars');
  fs.mkdirSync(btcDataDir, { recursive: true });
  fs.mkdirSync(nedbRoot, { recursive: true });
  fs.mkdirSync(sidecarDir, { recursive: true });

  const rpcPort = await getFreePort();
  const p2pPort = await getFreePort();
  const rpcUser = 'tlregtest';
  const rpcPass = crypto.randomBytes(16).toString('hex');

  const bitcoindProc = spawn(
    bitcoindBin,
    [
      '-regtest',
      `-datadir=${btcDataDir}`,
      '-server=1',
      '-listen=0',
      '-txindex=1',
      '-fallbackfee=0.0002',
      `-rpcbind=127.0.0.1`,
      `-rpcport=${rpcPort}`,
      `-port=${p2pPort}`,
      `-rpcuser=${rpcUser}`,
      `-rpcpassword=${rpcPass}`,
      '-printtoconsole=0',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const baseRpc = { port: rpcPort, user: rpcUser, pass: rpcPass };
  const walletName = 'tlslot01';
  const walletRpc = { ...baseRpc, wallet: walletName };

  try {
    await waitForBitcoind(baseRpc);
    await rpcCall(baseRpc, 'createwallet', [walletName]);

    const minerAddr = await rpcCall(walletRpc, 'getnewaddress', ['miner', 'bech32']);
    const funderAddr = await rpcCall(walletRpc, 'getnewaddress', ['funder', 'bech32']);
    const aliceAddr = await rpcCall(walletRpc, 'getnewaddress', ['alice', 'bech32']);
    const bobAddr = await rpcCall(walletRpc, 'getnewaddress', ['bob', 'bech32']);
    const attackerAddr = await rpcCall(walletRpc, 'getnewaddress', ['attacker', 'bech32']);
    const relayerAddr = await rpcCall(walletRpc, 'getnewaddress', ['relayer', 'bech32']);

    // Mature coinbase funds on regtest
    await rpcCall(walletRpc, 'generatetoaddress', [101, minerAddr]);
    await rpcCall(walletRpc, 'sendtoaddress', [funderAddr, 5.0]);
    await rpcCall(walletRpc, 'sendtoaddress', [relayerAddr, 2.0]);
    await rpcCall(walletRpc, 'generatetoaddress', [1, minerAddr]);

    // Boot TradeLayer modules against isolated NeDB + live bitcoind regtest RPC
    process.env.TL_SKIP_RPC_BOOT = '1';
    process.env.CHAIN = 'BTC';
    process.env.TL_FORCE_TEST = '1';
    process.env.TL_NEDB_ROOT = nedbRoot;
    process.env.TL_INF_SIDECAR_DIR = sidecarDir;
    process.env.TL_FLASHPROVE_CP_VERIFY_BIN = CP_VERIFY_BIN;

    const db = require('../src/db.js');
    await db.init('BTC');
    const PropertyManager = require('../src/property.js');
    const TallyMap = require('../src/tally.js');
    const Consensus = require('../src/consensus.js');
    const TxIndex = require('../src/txIndex.js');
    const Types = require('../src/types.js');
    const Logic = require('../src/logic.js');
    const InferenceEscrow = require('../src/inferenceEscrow.js');

    // Wire TxIndex.client directly to the live regtest bitcoind RPC
    TxIndex.client = {
      decoderawtransaction: (rawHex) => rpcCall(baseRpc, 'decoderawtransaction', [rawHex]),
    };

    // Seed Property 1 ("TL") with 1000 tokens for funderAddr
    await PropertyManager.getInstance().addProperty(1, 'TL', 10000, 'Fixed', 0, funderAddr, '');
    await TallyMap.updateBalance(funderAddr, 1, 1000, 0, 0, 0, 'regtestSeed', 102, 'seed-tx');
    const h0 = await Consensus.updateMainHash(102);

    async function broadcastMineAndProcess({ opReturnBuf, senderAddress }) {
      assert(opReturnBuf.length <= 80, `OP_RETURN ${opReturnBuf.length} > 80 bytes`);
      const raw = await rpcCall(walletRpc, 'createrawtransaction', [[], [{ data: opReturnBuf.toString('hex') }]]);
      const funded = await rpcCall(walletRpc, 'fundrawtransaction', [raw, { changeAddress: senderAddress }]);
      const signed = await rpcCall(walletRpc, 'signrawtransactionwithwallet', [funded.hex]);
      assert.strictEqual(signed.complete, true, 'Transaction signing failed');
      const txid = await rpcCall(walletRpc, 'sendrawtransaction', [signed.hex]);
      const [blockHash] = await rpcCall(walletRpc, 'generatetoaddress', [1, minerAddr]);
      const block = await rpcCall(baseRpc, 'getblock', [blockHash, 1]);
      assert(block.tx.includes(txid), 'Broadcasted txid not found in mined regtest block');

      // Fetch raw hex back from bitcoind and run TradeLayer's real DecodeRawTransaction -> Types -> Validity -> Logic -> Consensus pipeline
      const fetchedRawHex = await rpcCall(baseRpc, 'getrawtransaction', [txid, false, blockHash]);
      const decodedRaw = await TxIndex.DecodeRawTransaction(fetchedRawHex);
      assert(decodedRaw && decodedRaw.marker === 'tl', 'TxIndex failed to detect tl OP_RETURN marker');
      assert.strictEqual(decodedRaw.byteLength, opReturnBuf.length);

      const { type, body } = Types.parsePayloadTypeAndBody(decodedRaw.payload);
      const decodedParams = await Types.decodePayload(
        txid,
        type,
        decodedRaw.marker,
        body,
        senderAddress,
        [],
        0,
        0,
        block.height
      );
      decodedParams.block = block.height;

      if (decodedParams.valid === true) {
        await Logic.typeSwitch(type, decodedParams);
      }
      await Consensus.markTxAsProcessed(txid, decodedParams);
      const mainHash = await Consensus.getMainHash();
      return {
        txid,
        blockHeight: block.height,
        opReturnBytes: opReturnBuf.length,
        type,
        valid: decodedParams.valid === true,
        reason: decodedParams.reason || '',
        decodedParams,
        mainHash,
      };
    }

    // Build canonical sorted payouts for Mode 1 (total 70 TL out of 100 TL escrow, leaving 30 TL so replay would be profitable if allowed)
    const honestPayouts = [
      { address: aliceAddr, amount: 45 },
      { address: bobAddr, amount: 25 },
    ].sort((a, b) => (a.address < b.address ? -1 : 1));
    const fixedHash = InferenceEscrow.computePayoutCommitment(honestPayouts);
    const mode1Policy = {
      slot_id: 1,
      policy_mode: 1,
      model_commitment_id: EXAMPLE_MODEL_ID,
      fixed_payout_manifest_hash: fixedHash,
      min_reply_tokens: 4,
      min_bits: 128,
      min_least_round_bits: 128,
      allow_within_limits: false,
    };
    const honestBundle = writeBundle({ sidecarDir, policyObj: mode1Policy, payouts: honestPayouts });

    // 1. Mine INF_ESCROW_CREATE (50 B) on regtest
    const createBuf = Types.encodePayload(36, {
      property_id: 1,
      amount: 100,
      slot_id: 1,
      policy_mode: 1,
      escrow_policy_hash: honestBundle.escrowPolicyHash,
    });
    const txCreate = await broadcastMineAndProcess({ opReturnBuf: createBuf, senderAddress: funderAddr });
    assert.strictEqual(txCreate.valid, true, `INF_ESCROW_CREATE failed: ${txCreate.reason}`);
    assert.strictEqual(txCreate.opReturnBytes, 50);
    assert.notStrictEqual(txCreate.mainHash, h0);
    const escrowId = txCreate.decodedParams.escrow_id;

    // 2. Relayer swap attack on regtest: swap one payee to attackerAddr & recompute bundle_hash
    const tamperedPayouts = honestPayouts
      .map((p, idx) => (idx === 0 ? { address: attackerAddr, amount: p.amount } : p))
      .sort((a, b) => (a.address < b.address ? -1 : 1));
    const tamperedBundle = writeBundle({ sidecarDir, policyObj: mode1Policy, payouts: tamperedPayouts });
    const txSwap = await broadcastMineAndProcess({
      opReturnBuf: Types.encodePayload(37, { escrow_id: escrowId, nonce: 1, bundle_hash: tamperedBundle.bundleHash }),
      senderAddress: relayerAddr,
    });
    assert.strictEqual(txSwap.valid, false);
    assert.strictEqual(txSwap.mainHash, txCreate.mainHash);

    // 3. Missing sidecar bundle on regtest -> deterministic no-op
    const txMissing = await broadcastMineAndProcess({
      opReturnBuf: Types.encodePayload(37, { escrow_id: escrowId, nonce: 1, bundle_hash: 'f'.repeat(64) }),
      senderAddress: relayerAddr,
    });
    assert.strictEqual(txMissing.valid, false);
    assert.strictEqual(txMissing.mainHash, txCreate.mainHash);

    // 4. Honest Mode 1 INF_SETTLE (76 B) on regtest verified by real deps/FlashProve/bin/cp_verify
    const txSettle = await broadcastMineAndProcess({
      opReturnBuf: Types.encodePayload(37, { escrow_id: escrowId, nonce: 1, bundle_hash: honestBundle.bundleHash }),
      senderAddress: relayerAddr,
    });
    assert.strictEqual(txSettle.valid, true, `INF_SETTLE failed: ${txSettle.reason}`);
    assert.strictEqual(txSettle.opReturnBytes, 76);
    assert.notStrictEqual(txSettle.mainHash, txCreate.mainHash);
    assert.strictEqual((await TallyMap.getTally(aliceAddr, 1)).available, 45);
    assert.strictEqual((await TallyMap.getTally(bobAddr, 1)).available, 25);
    assert.strictEqual((await InferenceEscrow.getEscrow(escrowId)).balance, 30);

    // 5. Replay attack on regtest: resubmit same (req, y, proof) with nonce = 2 -> rejected by spent_req_hashes
    const txReplay = await broadcastMineAndProcess({
      opReturnBuf: Types.encodePayload(37, { escrow_id: escrowId, nonce: 2, bundle_hash: honestBundle.bundleHash }),
      senderAddress: relayerAddr,
    });
    assert.strictEqual(txReplay.valid, false);
    assert(/Replay detected/i.test(txReplay.reason), `Unexpected replay reason: ${txReplay.reason}`);
    assert.strictEqual(txReplay.mainHash, txSettle.mainHash);

    // 6. Wrong model attack on regtest: 1-bit flipped model_commitment_id -> rejected by cp_verify -id
    const flippedModelBuf = Buffer.from(EXAMPLE_MODEL_ID, 'hex');
    flippedModelBuf[0] ^= 0x01;
    const wrongModelPolicy = { ...mode1Policy, model_commitment_id: flippedModelBuf.toString('hex') };
    const wrongModelBundle = writeBundle({
      sidecarDir,
      policyObj: wrongModelPolicy,
      payouts: honestPayouts,
      manifestOverrides: { model_commitment_id: EXAMPLE_MODEL_ID },
    });
    const txCreateWrongModel = await broadcastMineAndProcess({
      opReturnBuf: Types.encodePayload(36, {
        property_id: 1,
        amount: 70,
        slot_id: 1,
        policy_mode: 1,
        escrow_policy_hash: wrongModelBundle.escrowPolicyHash,
      }),
      senderAddress: funderAddr,
    });
    assert.strictEqual(txCreateWrongModel.valid, true);
    const wrongEscrowId = txCreateWrongModel.decodedParams.escrow_id;

    const txWrongModelSettle = await broadcastMineAndProcess({
      opReturnBuf: Types.encodePayload(37, {
        escrow_id: wrongEscrowId,
        nonce: 1,
        bundle_hash: wrongModelBundle.bundleHash,
      }),
      senderAddress: relayerAddr,
    });
    assert.strictEqual(txWrongModelSettle.valid, false);
    assert(/model-statement|cp_verify rejected proof/i.test(txWrongModelSettle.reason));
    assert.strictEqual(txWrongModelSettle.mainHash, txCreateWrongModel.mainHash);

    const summary = {
      status: 'PASS',
      network: 'bitcoin-regtest',
      cp_verify_verdict: txSettle.decodedParams.settlement.verifierResult.verdict,
      model_commitment_id: EXAMPLE_MODEL_ID,
      transactions: {
        inf_escrow_create: {
          txid: txCreate.txid,
          block: txCreate.blockHeight,
          op_return_bytes: txCreate.opReturnBytes,
          escrow_id: escrowId,
          valid: txCreate.valid,
          main_hash: txCreate.mainHash,
        },
        relayer_swap_attack: {
          txid: txSwap.txid,
          block: txSwap.blockHeight,
          valid: txSwap.valid,
          reason: txSwap.reason,
          main_hash_unchanged: txSwap.mainHash === txCreate.mainHash,
        },
        missing_sidecar_noop: {
          txid: txMissing.txid,
          block: txMissing.blockHeight,
          valid: txMissing.valid,
          reason: txMissing.reason,
          main_hash_unchanged: txMissing.mainHash === txCreate.mainHash,
        },
        honest_inf_settle: {
          txid: txSettle.txid,
          block: txSettle.blockHeight,
          op_return_bytes: txSettle.opReturnBytes,
          valid: txSettle.valid,
          main_hash: txSettle.mainHash,
        },
        replay_attack: {
          txid: txReplay.txid,
          block: txReplay.blockHeight,
          valid: txReplay.valid,
          reason: txReplay.reason,
          main_hash_unchanged: txReplay.mainHash === txSettle.mainHash,
        },
        wrong_model_attack: {
          txid: txWrongModelSettle.txid,
          block: txWrongModelSettle.blockHeight,
          valid: txWrongModelSettle.valid,
          reason: txWrongModelSettle.reason,
          main_hash_unchanged: txWrongModelSettle.mainHash === txCreateWrongModel.mainHash,
        },
      },
      final_balances: {
        funder: (await TallyMap.getTally(funderAddr, 1)).available,
        alice: (await TallyMap.getTally(aliceAddr, 1)).available,
        bob: (await TallyMap.getTally(bobAddr, 1)).available,
        attacker: (await TallyMap.getTally(attackerAddr, 1)) || 0,
        relayer: (await TallyMap.getTally(relayerAddr, 1)) || 0,
      },
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    try {
      await rpcCall(baseRpc, 'stop');
    } catch (_) {
      bitcoindProc.kill('SIGTERM');
    }
    await new Promise((r) => setTimeout(r, 800));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('REGTEST INTEGRATION FAILED:', err);
  process.exit(1);
});
