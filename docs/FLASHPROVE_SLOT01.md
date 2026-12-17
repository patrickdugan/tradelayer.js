# TradeLayer Slot 0x01 FlashProve Inference-Proof Settlement

## Summary

Integrates Anthropic's FlashProve CPU verifier (`deps/FlashProve/bin/cp_verify`, pinned at `9e2bdd8f` / `v0.16.0-rc.26`) as TradeLayer's **Slot 0x01** inference-proof settlement backend with cryptographic payout binding so an unprivileged relayer cannot swap payout addresses, substitute models, or replay proofs on Bitcoin regtest.

## FlashProve Verifier Build & Verification

- **Pinned revision:** `https://github.com/anthropics/FlashProve` commit `9e2bdd8f` (`v0.16.0-rc.26`) in `deps/FlashProve`
- **Non-root build:** built with `verifier/build.sh` as non-root Linux user (`g++ 13.3.0`, hardened PIE/FORTIFY_SOURCE=3, `-DSERVING_BUILD=1`), source digest:
  `build=452777a07d778a9499cfb1df4123814f5175510aa780bc1982fb4c239518d980` (`dw=8`)
- **Stored example verification (`examples/accepted-proof`):**
  - Commitment ID (`ID.txt`): `79a5a2bc7a469b40df73dedf40abeb740671e8ae8077738bd3743897aeb22183`
  - Empty-environment execution (`env -i deps/FlashProve/bin/cp_verify ... -id <ID> -bits 128 -j 4`) exited `0` with:
    - `covered: r=60 e=64 T=64 ... tokens=61..63 y=yes ... policy=exact-match above-clip=0`
    - `commitment: 49 closeness rounds ...; the table has a record: ...`
    - `proof of work: up to 32 bits counted in 38 rounds; with it the least round has 128.00 bits, without it 96.23 bits`
    - `result-v1 status=0 claim=exact-match id=79a5a2bc7a469b40df73dedf40abeb740671e8ae8077738bd3743897aeb22183 bits=128 work=32 work-rounds=38 least-round=128.00 least-round-without-work=96.23 commitment-assumed-rounds=49 record=1 r=60 e=64 T=64 tokens=61..63 y=yes policy=exact-match C=256 theta=256 cap=0 s=16 sh=8 sT=4 F=24 above-clip=0 leaf=0 stages=key,leaf,request dw=8 build=452777a07d778a9499cfb1df4123814f5175510aa780bc1982fb4c239518d980`
    - Final verdict line: `YES`

## On-Chain Declarative Transactions (`<= 80 B` OP_RETURN)

Both transactions use TradeLayer's `"tl"` marker followed by a non-ASCII binary frame v1 tag (`0x01`) so legacy printable-ASCII transaction types (`0..35`) remain 100% backward compatible.

| Tx Type | Selector | Binary OP_RETURN Push | ScriptPubKey | On-Chain Fields |
|---|---:|---:|---:|---|
| `INF_ESCROW_CREATE` | `36` (`0x24`) | **50 B** (`<= 80 B`) | **52 B** (`<= 83 B`) | `"tl"(2) \|\| 0x01(1) \|\| 0x24(1) \|\| property_id(u32be) \|\| amount_sats(u64be) \|\| slot_id(u8=1) \|\| policy_mode(u8=1\|2) \|\| escrow_policy_hash(32)` |
| `INF_SETTLE` | `37` (`0x25`) | **76 B** (`<= 80 B`) | **79 B** (`<= 83 B`) | `"tl"(2) \|\| 0x01(1) \|\| 0x25(1) \|\| escrow_id(32) \|\| nonce(u64be) \|\| bundle_hash(32)` |

### Cryptographic Binding & Replay Protection

- **Deterministic `escrow_id`**: `sha256("TL-INF-ESCROW-V1\0" || txid || "\0" || sender || "\0" || property_id || amount_sats || slot_id || policy_mode || escrow_policy_hash)`.
- **Immutable policy commitment**: `sha256(policy.json) === escrow.escrow_policy_hash`, locking `slot_id = 1`, `policy_mode`, trusted `model_commitment_id`, PoW/coverage thresholds, and (Mode 1) `fixed_payout_manifest_hash` or (Mode 2) `(magic, min_reply_tokens, vocab_bits, token_base, token_offset)`.
- **Mode 1 (fixed payees)**: verifies `payout_commitment === policy.fixed_payout_manifest_hash` where `payout_commitment = sha256(canonical_sorted_payouts_json)` before invoking `cp_verify` or moving balances.
- **Mode 2 (prompt-bound dynamic payees)**: parses `.req` as 32-bit little-endian uint32 words (`tokens[0..T-1], r, e`), enforces `e - r >= policy.min_reply_tokens`, decodes the 52-byte MSB-first bit-packed header `magic(4) || escrow_id_prefix(8) || nonce(u64be) || payout_commitment(32)` from the prefix of `tokens[0..r]`, rejects non-zero trailing pad bits, and asserts exact equality with `(escrow_id[0..8], tx_nonce, payout_commitment)`.
- **Replay nullifier**: `req_nullifier = sha256(req_bytes || y_bytes)` stored in `escrow.spent_req_hashes` inside the consensus DB (`consensus.db`) and canonically included in `ConsensusDatabase.stateConsensusHash()` and `main_hash`.
- **Verifier isolation & strict output parsing**: `src/flashproveVerifier.js` invokes `deps/FlashProve/bin/cp_verify` via `execFile` with `env: {}`, `shell: false`, strict timeout + `SIGKILL`, and passes `policy.model_commitment_id` via `-id` (never from `manifest.json` or verifier stdout). Rejects non-zero exit codes, `TEST BUILD:` banners, unauthorized `WITHIN LIMITS`, insufficient PoW/soundness bits, or `result-v1`/`covered:` range mismatches.

## Implemented Files

- `src/flashproveVerifier.js` — `.req`/`.y` LE uint32 codec, Mode 2 token-header encoder/decoder, clean-env `cp_verify` runner, strict `result-v1`/`covered:`/`proof of work:`/`commitment:` output parser.
- `src/inferenceEscrow.js` — `INF_ESCROW_CREATE` / `INF_SETTLE` binary OP_RETURN codec, exact `BigInt` satoshi overflow checks, canonical payout hashing, sidecar bundle integrity & policy enforcement, consensus DB persistence.
- `src/txIndex.js`, `src/txEncoder.js`, `src/txDecoder.js`, `src/types.js`, `src/activation.js`, `src/validity.js`, `src/logic.js`, `src/consensus.js`, `src/main.js`, `src/db.js` — TradeLayer pipeline wiring, regtest `bcrt` address support, NeDB Node 24 compat shim, and `main_hash` persistence.
- `tests/flashproveSlot01.test.js` — Jest security unit & integration suite covering all 6 required scenarios plus OP_RETURN framing, stdout parser hardening, and overflow safety.
- `tests/flashproveSlot01Regtest.integration.js` — End-to-end live Bitcoin Core `regtest` verification script.

## Verification Evidence

1. **Tx-type coverage audit (`node tests/txTypeCoverageAudit.js`):** PASS (`0..37` aligned across `encodePayload`, `decodePayload`, and `Logic.typeSwitch`).
2. **Jest security & regression suites (`tests/flashproveSlot01.test.js`, `tests/txIndexRegression.test.js`):** 2/2 suites passed, 12/12 tests passed against compiled `deps/FlashProve/bin/cp_verify`:
   - OP_RETURN frame sizes verified (`50 B` and `76 B`, both `<= 80 B`).
   - Mode 1 valid settlement: `cp_verify` verdict `YES`, exact payee credits (`60`, `40`), relayer `0`, `escrow.balance = 0`, `nonce = 1`, `req_nullifier` recorded, `main_hash` updated.
   - Mode 1 relayer swap attack: rejected (`Mode 1 payout binding mismatch`), zero state mutation, `main_hash` unchanged.
   - Mode 2 prompt-bound dynamic payees: 1-byte payee edit rejected by header commitment check; wrong nonce rejected; edited `.req` rejected by real `cp_verify` (exit code `1`).
   - Replay attack (`nonce = 2` with same `req`/`y`/`proof`): rejected by `spent_req_hashes`, `main_hash` unchanged.
   - Wrong model attack (1-bit flipped `model_commitment_id`, even with spoofed ID in `manifest.json`): rejected by real `cp_verify -id` (`NO: model-statement`), `main_hash` unchanged.
   - Missing sidecar bundle: deterministic no-op with zero crash and unchanged `main_hash`.
   - Strict stdout parser tests: rejected `TEST BUILD:`, rejected unauthorized `WITHIN LIMITS`, rejected bad PoW / range mismatches.
3. **Live Bitcoin Core regtest (`tests/flashproveSlot01Regtest.integration.js`):** PASS (`bitcoind v31.1.0 -regtest`):
   - Mined real 50 B `INF_ESCROW_CREATE` (block 103) and 76 B `INF_SETTLE` (block 106) OP_RETURN transactions; verified `cp_verify` verdict `YES` and exact balances (`funder: 830`, `alice: 45`, `bob: 25`, `attacker: 0`, `relayer: 0`).
   - Confirmed mined regtest attack transactions for relayer swap (block 104), missing sidecar (block 105), replay (block 107), and wrong model (block 109) all deterministically no-op with `main_hash_unchanged: true`.
