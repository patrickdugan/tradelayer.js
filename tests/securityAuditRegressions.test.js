const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const secp = require('tiny-secp256k1');

const {
  CommitmentPackage,
  PayoutLeaf,
  PayoutOutput,
  ResidualOutput,
  SweepObject,
  PayoutMerkleTree,
  buildTreeWithProofs,
  verifySweep
} = require('../bitvm3/utxo_referee');
const DlcOracleBridge = require('../src/dlcOracleBridge.js');
const { verifyBundleHash, computeBundleHash } = require('../src/bitvmBundle.js');
const Decode = require('../src/txDecoder.js');
const {
  hasUnsafeQueryKeys,
  securityHeadersMiddleware,
  noSqlInjectionGuardMiddleware,
  optionalAuthMiddleware,
  encodePathSegment,
  resolveListenerHost
} = require('../src/httpSecurity.js');

function sampleSpk(id) {
  const hash = Buffer.alloc(20);
  hash.writeUInt32LE(id, 0);
  return Buffer.concat([Buffer.from([0x76, 0xa9, 0x14]), hash, Buffer.from([0x88, 0xac])]);
}

describe('Security audit regressions', () => {
  describe('UTXO Referee Merkle & sweep double-spend defenses', () => {
    test('rejects duplicate payout leaf index double-spend within capSats', () => {
      const epochId = 7n;
      const leaves = [
        new PayoutLeaf({ epochId, recipientScriptPubKey: sampleSpk(1), amountSats: 10000n }),
        new PayoutLeaf({ epochId, recipientScriptPubKey: sampleSpk(2), amountSats: 10000n })
      ];
      const { root, proofs } = buildTreeWithProofs(leaves);
      const residualDest = sampleSpk(99);
      const commitment = new CommitmentPackage({
        epochId,
        withdrawalRoot: root,
        capSats: 50000n,
        residualDest
      });

      const dupSweep = new SweepObject({
        epochIdCommitted: epochId,
        payoutOutputs: [
          { recipientScriptPubKey: leaves[0].recipientScriptPubKey, amountSats: 10000n, merkleProof: proofs[0] },
          { recipientScriptPubKey: leaves[0].recipientScriptPubKey, amountSats: 10000n, merkleProof: proofs[0] }
        ],
        residualOutput: { recipientScriptPubKey: residualDest, amountSats: 30000n }
      });

      const res = verifySweep(commitment, dupSweep);
      expect(res.ok).toBe(false);
      expect(res.reason).toMatch(/duplicate leaf index/i);
    });

    test('rejects aliased out-of-range Merkle index (index + 2^depth) and malformed siblings', () => {
      const leaves = [
        new PayoutLeaf({ epochId: 1n, recipientScriptPubKey: sampleSpk(1), amountSats: 5000n }),
        new PayoutLeaf({ epochId: 1n, recipientScriptPubKey: sampleSpk(2), amountSats: 5000n })
      ];
      const { root, proofs } = buildTreeWithProofs(leaves);
      const depth = proofs[0].siblings.length;
      const aliasedProof = {
        siblings: proofs[0].siblings,
        index: proofs[0].index + (1 << depth)
      };

      expect(PayoutMerkleTree.verifyProof(leaves[0].hash(), aliasedProof, root)).toBe(false);
      expect(PayoutMerkleTree.verifyProof(leaves[0].hash(), { siblings: [], index: 0 }, leaves[0].hash())).toBe(false);
      expect(
        PayoutMerkleTree.verifyProof(leaves[0].hash(), { siblings: [Buffer.alloc(16)], index: 0 }, root)
      ).toBe(false);
    });

    test('rejects truncated CommitmentPackage buffer and negative PayoutOutput/ResidualOutput', () => {
      expect(() => CommitmentPackage.deserialize(Buffer.alloc(10))).toThrow(/truncated/i);
      const valid = new CommitmentPackage({
        epochId: 1n,
        withdrawalRoot: Buffer.alloc(32, 1),
        capSats: 100n,
        residualDest: sampleSpk(1)
      }).serialize();
      expect(() => CommitmentPackage.deserialize(valid.slice(0, valid.length - 1))).toThrow(/invalid residualDest/i);
      expect(() => new PayoutOutput({ recipientScriptPubKey: sampleSpk(1), amountSats: -1n, merkleProof: null })).toThrow(/non-negative/i);
      expect(() => new ResidualOutput({ recipientScriptPubKey: sampleSpk(1), amountSats: -1n })).toThrow(/non-negative/i);
    });
  });

  describe('DlcOracleBridge signature downgrade & malformed hex defenses', () => {
    function makeKeypair() {
      let priv;
      do {
        priv = crypto.randomBytes(32);
      } while (!secp.isPrivate(priv));
      return { priv, pubHex: Buffer.from(secp.pointFromScalar(priv, true)).toString('hex') };
    }

    function signLegacyWithoutPayloadHash(priv, fields) {
      const canonical = JSON.stringify({
        eventId: String(fields.eventId || ''),
        outcome: String(fields.outcome || ''),
        outcomeIndex: Number(fields.outcomeIndex || 0),
        stateHash: String(fields.stateHash || ''),
        timestamp: Number(fields.timestamp || 0)
      });
      const digest = crypto.createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest();
      return Buffer.from(secp.sign(digest, priv)).toString('hex');
    }

    test('blocks attaching forged balancePayloadB64 + payloadHash to a legacy signature', () => {
      const { priv, pubHex } = makeKeypair();
      const base = {
        eventId: 'ev-legacy',
        outcome: 'SETTLED',
        outcomeIndex: 0,
        stateHash: 'state-1',
        timestamp: 1700000000
      };
      const signatureHex = signLegacyWithoutPayloadHash(priv, base);

      // Pure legacy bundle without payload fields still verifies
      expect(
        DlcOracleBridge.validateRelayBundle({ ...base, oraclePubkeyHex: pubHex, signatureHex }, 'state-1').valid
      ).toBe(true);

      // Attacker bolts forged payload + matching payloadHash onto legacy signature -> MUST FAIL
      const forgedPayload = Buffer.from(JSON.stringify({ stolen: true }), 'utf8');
      const forgedHash = crypto.createHash('sha256').update(forgedPayload).digest('hex');
      const attackBundle = {
        ...base,
        payloadHash: forgedHash,
        balancePayloadB64: forgedPayload.toString('base64'),
        oraclePubkeyHex: pubHex,
        signatureHex
      };
      const res = DlcOracleBridge.validateRelayBundle(attackBundle, 'state-1');
      expect(res.valid).toBe(false);
      expect(res.reason).toMatch(/signature/i);

      // Attacker bolts balancePayloadB64 without payloadHash -> MUST FAIL
      const resNoHash = DlcOracleBridge.validateRelayBundle(
        { ...base, balancePayloadB64: forgedPayload.toString('base64'), oraclePubkeyHex: pubHex, signatureHex },
        'state-1'
      );
      expect(resNoHash.valid).toBe(false);
    });

    test('rejects non-hex pubkey/signature safely without throwing', () => {
      const res = DlcOracleBridge.validateRelayBundle({
        eventId: 'e',
        outcome: 'o',
        outcomeIndex: 0,
        stateHash: 's',
        timestamp: 1,
        oraclePubkeyHex: 'z'.repeat(66),
        signatureHex: 'g'.repeat(128)
      });
      expect(res.valid).toBe(false);
    });
  });

  describe('BitVM bundle path traversal defense', () => {
    test('blocks bundle paths escaping TL_BITVM_BUNDLE_DIR and accepts valid in-dir bundle', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-bundle-test-'));
      const outsideFile = path.join(os.tmpdir(), `outside-${Date.now()}.json`);
      const prevDir = process.env.TL_BITVM_BUNDLE_DIR;
      process.env.TL_BITVM_BUNDLE_DIR = tmpDir;
      try {
        const doc = { selectedBucketPct: 50, sourceHashes: { a: '1' } };
        const hash = computeBundleHash(doc);
        const signed = { ...doc, bundleHash: hash };
        const goodPath = path.join(tmpDir, 'bundle.json');
        fs.writeFileSync(goodPath, JSON.stringify(signed), 'utf8');
        fs.writeFileSync(outsideFile, JSON.stringify(signed), 'utf8');

        const ok = await verifyBundleHash(hash, goodPath);
        expect(ok.valid).toBe(true);

        const escaped = await verifyBundleHash(hash, outsideFile);
        expect(escaped.valid).toBe(false);
        expect(escaped.reason).toMatch(/escapes allowed bundle directory/i);

        const badExt = await verifyBundleHash(hash, path.join(tmpDir, 'secret.txt'));
        expect(badExt.valid).toBe(false);
        expect(badExt.reason).toMatch(/\.json/i);

        const badHash = await verifyBundleHash('not-a-hex-hash', goodPath);
        expect(badHash.valid).toBe(false);
      } finally {
        if (prevDir === undefined) delete process.env.TL_BITVM_BUNDLE_DIR;
        else process.env.TL_BITVM_BUNDLE_DIR = prevDir;
        fs.rmSync(tmpDir, { recursive: true, force: true });
        if (fs.existsSync(outsideFile)) fs.unlinkSync(outsideFile);
      }
    });
  });

  describe('BitVM cache state-machine & negative pnl_sweep defenses', () => {
    function loadBitvmLogicHarness() {
      jest.resetModules();
      const ledger = new Map();
      const docs = new Map();
      const key = (a, p) => `${a}:${p}`;
      const getBal = (a, p) => Number(ledger.get(key(a, p)) || 0);
      const setBal = (a, p, v) => ledger.set(key(a, p), Number(v || 0));

      const dbStub = {
        findOneAsync: jest.fn(async (q) => docs.get(q?._id) || null),
        updateAsync: jest.fn(async (q, u) => {
          const id = q?._id || u?._id;
          const prev = docs.get(id) || { _id: id };
          docs.set(id, u && u.$set ? { ...prev, ...u.$set } : { ...prev, ...(u || {}) });
          return 1;
        })
      };
      jest.doMock('../src/db.js', () => ({ getDatabase: jest.fn(async () => dbStub) }));
      jest.doMock('../src/tally.js', () => ({
        updateBalance: jest.fn(async (a, p, d) => setBal(a, p, getBal(a, p) + Number(d || 0))),
        hasSufficientBalance: jest.fn(async (a, p, amt) => ({
          hasSufficient: Number.isFinite(Number(amt)) && Number(amt) >= 0 && getBal(a, p) >= Number(amt),
          reason: 'insufficient'
        }))
      }));
      jest.doMock('../src/property.js', () => ({ getInstance: () => ({ redeemTokens: jest.fn(), grantTokens: jest.fn() }) }));
      jest.doMock('../src/oracle.js', () => ({ relayTradeLayerState: jest.fn(async () => ({})) }));
      jest.doMock('../src/procedural.js', () => ({ ProceduralRegistry: { transitionContract: jest.fn(async () => ({})) } }));
      jest.doMock('../src/bitvmBundle.js', () => ({ verifyBundleHash: jest.fn(), computeBundleHash: jest.fn() }));
      jest.doMock('../src/channels.js', () => ({}));
      jest.doMock('../src/activation.js', () => ({ getInstance: () => ({}) }));
      jest.doMock('../src/orderbook.js', () => ({}));
      jest.doMock('../src/vesting.js', () => ({}));
      jest.doMock('../src/txUtils.js', () => ({}));
      jest.doMock('../src/txIndex.js', () => ({}));
      jest.doMock('../src/marginMap.js', () => ({}));
      jest.doMock('../src/contractRegistry.js', () => ({}));
      jest.doMock('../src/clearlist.js', () => ({}));
      jest.doMock('../src/scaling.js', () => ({ ScalingL2: {} }));
      jest.doMock('../src/volumeIndex.js', () => ({}));
      jest.doMock('../src/vaults.js', () => ({}));
      jest.doMock('../src/tradeHistoryManager.js', () => ({}));
      jest.doMock('../src/options.js', () => ({}));
      jest.doMock('../src/types.js', () => ({}));
      jest.doMock('../src/txEncoder.js', () => ({}));
      jest.doMock('../src/txDecoder.js', () => ({}));
      jest.doMock('../src/validity.js', () => ({}));

      const Logic = require('../src/logic.js');
      const firstDoc = () => [...docs.values()].find((d) => d && d.type === 'bitvmCache');
      return { Logic, setBal, getBal, firstDoc };
    }

    const mkBlob = (settlement) => JSON.stringify({ eventId: 'e', outcome: 'SETTLED', outcomeIndex: 0, stateHash: 's', timestamp: 1, settlement });

    test('blocks double uphold refund, post-uphold reject resurrection, and post-uphold challenge', async () => {
      const { Logic, setBal, getBal, firstDoc } = loadBitvmLogicHarness();
      setBal('loser', 5, 100);
      setBal('BITVM_CACHE::shared', 5, 50); // pooled liquidity from another cache

      await Logic.processStakeFraudProof('admin', {
        action: 2, oracleId: 1, relayType: 1, stateHash: 's',
        relayBlob: mkBlob({ mode: 'bitvm_cache', propertyId: 5, amount: 20, fromAddress: 'loser', toAddress: 'winner', cacheAddress: 'BITVM_CACHE::shared', challengeBlocks: 1 })
      }, 100);
      const cache = firstDoc();

      await Logic.processStakeFraudProof('challenger', {
        action: 2, oracleId: 1, relayType: 1, stateHash: 's',
        relayBlob: mkBlob({ mode: 'bitvm_challenge', cacheId: cache.cacheId, challengerAddress: 'challenger' })
      }, 101);

      await Logic.processStakeFraudProof('resolver', {
        action: 2, oracleId: 1, relayType: 1, stateHash: 's',
        relayBlob: mkBlob({ mode: 'bitvm_resolve', cacheId: cache.cacheId, verdict: 'uphold', resolverAddress: 'resolver' })
      }, 102);

      // Second uphold must fail (no double refund from shared cache)
      await expect(
        Logic.processStakeFraudProof('resolver', {
          action: 2, oracleId: 1, relayType: 1, stateHash: 's',
          relayBlob: mkBlob({ mode: 'bitvm_resolve', cacheId: cache.cacheId, verdict: 'uphold', resolverAddress: 'resolver' })
        }, 103)
      ).rejects.toThrow(/already resolved upheld/i);

      // Reject after uphold must fail (no resurrection to PENDING)
      await expect(
        Logic.processStakeFraudProof('resolver', {
          action: 2, oracleId: 1, relayType: 1, stateHash: 's',
          relayBlob: mkBlob({ mode: 'bitvm_resolve', cacheId: cache.cacheId, verdict: 'reject', resolverAddress: 'resolver' })
        }, 104)
      ).rejects.toThrow(/already resolved upheld/i);

      // Challenge after uphold must fail
      await expect(
        Logic.processStakeFraudProof('challenger', {
          action: 2, oracleId: 1, relayType: 1, stateHash: 's',
          relayBlob: mkBlob({ mode: 'bitvm_challenge', cacheId: cache.cacheId, challengerAddress: 'challenger' })
        }, 105)
      ).rejects.toThrow(/already resolved upheld/i);

      expect(getBal('loser', 5)).toBe(100);
      expect(getBal('BITVM_CACHE::shared', 5)).toBe(50);
    });

    test('blocks negative-amount pnl_sweep fund theft', async () => {
      const { Logic, setBal, getBal } = loadBitvmLogicHarness();
      setBal('attacker', 5, 0);
      setBal('victim', 5, 100);

      await expect(
        Logic.processStakeFraudProof('admin', {
          action: 2, oracleId: 1, relayType: 1, stateHash: 's',
          relayBlob: mkBlob({ mode: 'pnl_sweep', propertyId: 5, amount: -50, fromAddress: 'attacker', toAddress: 'victim' })
        }, 200)
      ).rejects.toThrow(/invalid pnl_sweep amount/i);

      expect(getBal('attacker', 5)).toBe(0);
      expect(getBal('victim', 5)).toBe(100);
    });
  });

  describe('TallyMap non-finite / negative / prototype-key defenses', () => {
    function loadTallyHarness() {
      jest.resetModules();
      jest.dontMock('../src/tally.js');
      jest.doMock('../src/db', () => ({ getDatabase: jest.fn(async () => ({ findOneAsync: jest.fn(async () => null), updateAsync: jest.fn(async () => 1) })) }));
      jest.doMock('../src/property.js', () => ({}));
      jest.doMock('../src/txUtils.js', () => ({}));
      jest.doMock('../src/insurance.js', () => ({}));
      const TallyMap = require('../src/tally.js');
      TallyMap.addresses = new Map([['alice', { 1: { amount: 10, available: 10, reserved: 5, margin: 5, vesting: 0, channelBalance: 5, channel: 5 } }]]);
      TallyMap.loadFromDB = jest.fn(async () => {});
      TallyMap.saveToDB = jest.fn(async () => {});
      TallyMap.recordTallyMapDelta = jest.fn(async () => {});
      return TallyMap;
    }

    test('rejects Infinity, NaN, and invalid/prototype propertyIds in updateBalance and updateChannelBalance', async () => {
      const TallyMap = loadTallyHarness();
      await expect(TallyMap.updateBalance('alice', 1, Infinity, 0, 0, 0, 'test', 1)).rejects.toThrow(/non-finite/i);
      await expect(TallyMap.updateBalance('alice', 1, -Infinity, 0, 0, 0, 'test', 1)).rejects.toThrow(/non-finite/i);
      await expect(TallyMap.updateBalance('alice', '__proto__', 1, 0, 0, 0, 'test', 1)).rejects.toThrow(/invalid propertyId/i);
      await expect(TallyMap.updateBalance('alice', -1, 1, 0, 0, 0, 'test', 1)).rejects.toThrow(/invalid propertyId/i);
      await expect(TallyMap.updateChannelBalance('alice', 1, NaN, 'test', 1)).rejects.toThrow(/non-finite/i);
      await expect(TallyMap.updateChannelBalance('alice', 1, Infinity, 'test', 1)).rejects.toThrow(/non-finite/i);
    });

    test('rejects negative, NaN, and Infinity requiredAmount in hasSufficient* checks', async () => {
      const TallyMap = loadTallyHarness();
      for (const bad of [-10, NaN, Infinity, -Infinity]) {
        expect((await TallyMap.hasSufficientBalance('alice', 1, bad)).hasSufficient).toBe(false);
        expect((await TallyMap.hasSufficientReserve('alice', 1, bad)).hasSufficient).toBe(false);
        expect((await TallyMap.hasSufficientMargin('alice', 1, bad)).hasSufficient).toBe(false);
        expect((await TallyMap.hasSufficientChannel('alice', 1, bad)).hasSufficient).toBe(false);
      }
    });
  });

  describe('L2 Scaling NaN/underflow & TxDecoder safety', () => {
    test('rejects NaN/Infinity netAmount and tx23 KING_SETTLE payer overdraft', async () => {
      jest.resetModules();
      jest.dontMock('../src/validity.js');
      jest.doMock('../src/txUtils.js', () => ({}));
      jest.doMock('../src/property.js', () => ({}));
      jest.doMock('../src/oracle.js', () => ({}));
      jest.doMock('../src/tally.js', () => ({}));
      jest.doMock('../src/orderbook.js', () => ({}));
      jest.doMock('../src/marginMap.js', () => ({}));
      jest.doMock('../src/clearlist.js', () => ({}));
      jest.doMock('../src/volumeIndex.js', () => ({}));
      jest.doMock('../src/vaults.js', () => ({}));
      jest.doMock('../src/vesting.js', () => ({}));
      jest.doMock('../src/contractRegistry.js', () => ({}));
      jest.doMock('../src/activation.js', () => ({ getInstance: () => ({ isTxTypeActive: jest.fn(async () => true) }) }));
      jest.doMock('../src/channels.js', () => ({
        getChannel: jest.fn(async () => ({ A: { 1: 10 }, B: { 1: 10 } })),
        getCommitAddresses: jest.fn(async () => ({ commitAddressA: 'A1', commitAddressB: 'B1' }))
      }));
      jest.doMock('../src/db', () => ({ getDatabase: jest.fn(async () => ({ findOneAsync: jest.fn(async () => null) })) }));
      jest.doMock('../src/scaling.js', () => ({
        ScalingL2: { isSettlementNeutralized: jest.fn(async () => false), getTradeStatus: jest.fn(async () => ({ status: 'live' })) },
        SettleType: { KEEP_ALIVE: 0, CLOSE_POSITION: 1, NET_SETTLE: 2, KING_SETTLE: 3 },
        SettleStatus: { PENDING: 'pending', LIVE: 'live', NEUTRALIZED: 'neutralized', SWEPT: 'swept' }
      }));

      const Validity = require('../src/validity.js');

      const nanNet = await Validity.validateSettleChannelPNL('ch1', {
        settleType: 2, txidNeutralized1: 't1', propertyId: 1, netAmount: NaN, columnAIsSeller: true, block: 100
      }, 'tx1');
      expect(nanNet.valid).toBe(false);

      const overdraftKing = await Validity.validateSettleChannelPNL('ch1', {
        settleType: 3, propertyId: 1, netAmount: 999, aPaysBDirection: true, channelRoot: 'r1', blockStart: 1, blockEnd: 100, block: 100
      }, 'tx2');
      expect(overdraftKing.valid).toBe(false);
      expect(overdraftKing.reason).toMatch(/exceeds payer balance/i);

      const infKing = await Validity.validateKingSettle('ch1', {
        block: 100, blockStart: 1, blockEnd: 100, propertyId: 1, netAmount: Infinity, aPaysBDirection: true, channelRoot: 'r1'
      }, 'tx3');
      expect(infKing.valid).toBe(false);
    });

    test('processKingSettle blocks non-finite netAmount and negative channel balance underflow', async () => {
      jest.resetModules();
      jest.dontMock('../src/scaling.js');
      const scalingDbStub = { findOneAsync: jest.fn(async () => null), updateAsync: jest.fn(async () => 1) };
      jest.doMock('../src/db.js', () => ({ getDatabase: jest.fn(async () => scalingDbStub) }));
      jest.doMock('../src/channels.js', () => ({}));
      jest.doMock('../src/contractRegistry.js', () => ({}));
      jest.doMock('../src/marginMap.js', () => ({}));
      jest.doMock('../src/tally.js', () => ({}));
      const { ScalingL2 } = require('../src/scaling.js');
      const mockChannels = {
        getChannel: jest.fn(async () => ({ A: { '1': 10 }, B: { '1': 10 } })),
        getCommitAddresses: jest.fn(async () => ({ commitAddressA: 'A1', commitAddressB: 'B1' })),
        updateChannel: jest.fn(async () => {})
      };

      await expect(
        ScalingL2.processKingSettle('ch1', {
          blockStart: 1, blockEnd: 10, propertyId: 1, netAmount: 25, aPaysBDirection: true, channelRoot: 'r1'
        }, 10, 'tx-od', { Channels: mockChannels, TallyMap: {}, Scaling: ScalingL2 })
      ).rejects.toThrow(/insufficient channel a balance/i);

      await expect(
        ScalingL2.processKingSettle('ch1', {
          blockStart: 1, blockEnd: 10, propertyId: 1, netAmount: NaN, aPaysBDirection: true, channelRoot: 'r1'
        }, 10, 'tx-nan', { Channels: mockChannels, TallyMap: {}, Scaling: ScalingL2 })
      ).rejects.toThrow(/non-finite netAmount/i);

      expect(mockChannels.updateChannel).not.toHaveBeenCalled();
    });

    test('txDecoder does not leak global decodeAmount and handles short payloads safely', () => {
      delete global.decodeAmount;
      const sendOut = Decode.decodeSend('0;addr1;1;a;0');
      expect(sendOut.address).toBe('addr1');
      expect(global.decodeAmount).toBeUndefined();

      expect(() => Decode.decodeCommitToken('1,a')).not.toThrow();
      expect(() => Decode.decodeTransfer('1,a,1')).not.toThrow();
      expect(() => Decode.decodeIssueOrRevokeAttestation('0,1,addr1')).not.toThrow();
    });
  });

  describe('HTTP server security middleware', () => {
    test('rejects NeDB/Mongo operators and prototype keys', () => {
      expect(hasUnsafeQueryKeys({ address: { $ne: null } })).toBe(true);
      expect(hasUnsafeQueryKeys({ $where: '1==1' })).toBe(true);
      expect(hasUnsafeQueryKeys(JSON.parse('{"__proto__":{"polluted":true}}'))).toBe(true);
      expect(hasUnsafeQueryKeys({ address: 'ltc1qtest', propertyId: 1 })).toBe(false);

      let status = 200;
      let payload = null;
      let nextCalled = false;
      const res = {
        status(code) { status = code; return this; },
        json(body) { payload = body; return this; }
      };
      noSqlInjectionGuardMiddleware({ body: { address: { $regex: '.*' } }, query: {}, params: {} }, res, () => { nextCalled = true; });
      expect(nextCalled).toBe(false);
      expect(status).toBe(400);
      expect(payload.error).toMatch(/unsafe query operator/i);
    });

    test('enforces optional API token in constant time and sets defensive headers', () => {
      const headers = {};
      let nextCalled = false;
      securityHeadersMiddleware({}, { setHeader(k, v) { headers[k] = v; } }, () => { nextCalled = true; });
      expect(nextCalled).toBe(true);
      expect(headers['X-Content-Type-Options']).toBe('nosniff');
      expect(headers['X-Frame-Options']).toBe('DENY');

      const prev = process.env.TL_RPC_API_TOKEN;
      process.env.TL_RPC_API_TOKEN = 'test-secret-token-123';
      try {
        const mw = optionalAuthMiddleware('TL_RPC_API_TOKEN');
        let code = 200;
        let passed = false;
        const mkRes = () => ({ status(c) { code = c; return this; }, json() { return this; } });

        mw({ headers: {} }, mkRes(), () => { passed = true; });
        expect(passed).toBe(false);
        expect(code).toBe(401);

        code = 200; passed = false;
        mw({ headers: { authorization: 'Bearer wrong' } }, mkRes(), () => { passed = true; });
        expect(passed).toBe(false);
        expect(code).toBe(401);

        code = 200; passed = false;
        mw({ headers: { authorization: 'Bearer test-secret-token-123' } }, mkRes(), () => { passed = true; });
        expect(passed).toBe(true);
        expect(code).toBe(200);
      } finally {
        if (prev === undefined) delete process.env.TL_RPC_API_TOKEN;
        else process.env.TL_RPC_API_TOKEN = prev;
      }

      expect(encodePathSegment('..')).toBe('%2E%2E');
      expect(encodePathSegment('../admin')).toBe('..%2Fadmin');
      const prevHost = process.env.TL_LISTENER_HOST;
      delete process.env.TL_LISTENER_HOST;
      expect(resolveListenerHost()).toBe('127.0.0.1');
      if (prevHost !== undefined) process.env.TL_LISTENER_HOST = prevHost;
    });
  });
});
