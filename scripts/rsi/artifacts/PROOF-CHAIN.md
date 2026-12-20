# AGNT RSI Proof Chain Audit Report

- **Chain integrity:** VERIFIED
- **Head hash:** `2cf00aaf3ae757c36f3434ed725b801834af4e63603d46db6dc2d6e83ca4ea51`
- **Total receipts:** 12 (5 KEPT, 1 CALIBRATED, 6 REJECTED)
- **Global Kill Criterion (>= 3 held-out + adversary-survived KEPT wins):** PASSED (4/3)

| # | Wedge | Slug | Verdict | Dev Δ (LCB95 / p) | Holdout Δ (LCB95 / p) | Obligations | Hash |
|---|---|---|---|---|---|---|---|
| 0 | STAGE-1-CALIBRATION | `stage1-aa-dual-server-calibration` | **CALIBRATED** | 0 (0 / p=1) | — | 3/3 | `b13f69a1da63` |
| 1 | WEDGE-A | `wedge-a-memory-ablation-ratchet` | **REJECTED** | 0.305704 (0.210256 / p=0.000125) | 0.31228 (0.212792 / p=0.00025) | 3/5 | `d95edac2c2d4` |
| 2 | WEDGE-A | `wedge-a-memory-ablation-ratchet` | **REJECTED** | 0.348616 (0.235696 / p=0.000125) | 0.3514 (0.24088 / p=0.000125) | 4/5 | `ffb158777552` |
| 3 | WEDGE-A | `wedge-a-memory-ablation-ratchet` | **REJECTED** | 0.348616 (0.235696 / p=0.000125) | 0.3514 (0.24088 / p=0.000125) | 4/5 | `c8663b6d00c8` |
| 4 | WEDGE-A | `wedge-a-memory-ablation-ratchet` | **KEPT** | 0.38716 (0.271624 / p=0.000125) | 0.400776 (0.296344 / p=0.000125) | 5/5 | `ac210d263fa4` |
| 5 | WEDGE-B1 | `wedge-b1-editfile-cas-recovery` | **KEPT** | 0.5 (0.5 / p=0.000001) | 0.5 (0.5 / p=0.000001) | 5/5 | `8035b9183b86` |
| 6 | WEDGE-B2+C2 | `wedge-b2-c2-shell-preflight-lemma` | **KEPT** | 0.65 (0.45 / p=0.000916) | 0.65 (0.45 / p=0.000916) | 5/5 | `28b22b896eee` |
| 7 | WEDGE-C1 | `wedge-c-dual-kernel-formal-invariants` | **REJECTED** | — | — | 4/5 | `81a934119aab` |
| 8 | WEDGE-C1 | `wedge-c-dual-kernel-formal-invariants` | **REJECTED** | — | — | 4/5 | `52c264eaac29` |
| 9 | WEDGE-C1 | `wedge-c-dual-kernel-formal-invariants` | **REJECTED** | — | — | 4/5 | `a0ecc2f06e18` |
| 10 | WEDGE-C1 | `wedge-c-dual-kernel-formal-invariants` | **KEPT** | — | — | 5/5 | `d7b0b62b39a3` |
| 11 | AUTO-WINDOWS_SHELL | `windows-shell-targeted-fix-mxwg74xu-0` | **KEPT** | 0.5 (0.366667 / p=0.000125) | 0.533333 (0.366667 / p=0.000125) | 6/6 | `2cf00aaf3ae7` |

## Receipt Details

### #0 — STAGE-1-CALIBRATION: `stage1-aa-dual-server-calibration` (CALIBRATED)

- **prevHash:** `GENESIS`
- **contentHash:** `b13f69a1da63c540d594ae2ce7efe0c3a1c284e232d6e0856ab9805c1215a73d`
- **gitHead:** `1421707b`
- **Summary:** Dual isolated PORT=0 AGNT servers booted in 5301ms (ports 59605, 59606); retired evolution routes 404; A/A null test rejected false promotion (std=0, keep=false).

### #1 — WEDGE-A: `wedge-a-memory-ablation-ratchet` (REJECTED)

- **prevHash:** `b13f69a1da63c540d594ae2ce7efe0c3a1c284e232d6e0856ab9805c1215a73d`
- **contentHash:** `d95edac2c2d47f44c7403c9767800e32716ed2c42e9f3c055f6aa06438d97afd`
- **gitHead:** `1421707b`
- **devSuiteSha256:** `6e9e1e184cbf4f721f5c1e3d17fc24885fef162e2f82fd7553f41f8f8da3358e`
- **holdoutSuiteSha256:** `fd1aced803882176893dda3a3f156e22afa41de94ad1eb3cc8c201d18ec4b4b6`
- **Summary:** Wedge A over 100141 live agent_memory rows: Dev Δ=0.305704 (LCB95=0.210256, p=0.000125), Holdout Δ=0.31228 (LCB95=0.212792, p=0.00025); sludge 110→0, tokens 769.24→857.04/turn, recall 1→1 (dev) / 1→1 (holdout).

### #2 — WEDGE-A: `wedge-a-memory-ablation-ratchet` (REJECTED)

- **prevHash:** `d95edac2c2d47f44c7403c9767800e32716ed2c42e9f3c055f6aa06438d97afd`
- **contentHash:** `ffb15877755203cf92042e15a38869aeaccbd08a9003b3272fb1f9153e947dab`
- **gitHead:** `1421707b`
- **devSuiteSha256:** `6e9e1e184cbf4f721f5c1e3d17fc24885fef162e2f82fd7553f41f8f8da3358e`
- **holdoutSuiteSha256:** `fd1aced803882176893dda3a3f156e22afa41de94ad1eb3cc8c201d18ec4b4b6`
- **Summary:** Wedge A over 100141 live agent_memory rows: Dev Δ=0.348616 (LCB95=0.235696, p=0.000125), Holdout Δ=0.3514 (LCB95=0.24088, p=0.000125); sludge 110→0, tokens 769.24→670.36/turn, recall 1→1 (dev) / 1→1 (holdout).

### #3 — WEDGE-A: `wedge-a-memory-ablation-ratchet` (REJECTED)

- **prevHash:** `ffb15877755203cf92042e15a38869aeaccbd08a9003b3272fb1f9153e947dab`
- **contentHash:** `c8663b6d00c8ac6edf220ae7ccf1f40d44fdc41119d5f958dbd3bdab56d24239`
- **gitHead:** `1421707b`
- **devSuiteSha256:** `6e9e1e184cbf4f721f5c1e3d17fc24885fef162e2f82fd7553f41f8f8da3358e`
- **holdoutSuiteSha256:** `fd1aced803882176893dda3a3f156e22afa41de94ad1eb3cc8c201d18ec4b4b6`
- **Summary:** Wedge A over 100141 live agent_memory rows: Dev Δ=0.348616 (LCB95=0.235696, p=0.000125), Holdout Δ=0.3514 (LCB95=0.24088, p=0.000125); sludge 110→0, tokens 769.24→670.36/turn, recall 1→1 (dev) / 1→1 (holdout).

### #4 — WEDGE-A: `wedge-a-memory-ablation-ratchet` (KEPT)

- **prevHash:** `c8663b6d00c8ac6edf220ae7ccf1f40d44fdc41119d5f958dbd3bdab56d24239`
- **contentHash:** `ac210d263fa47b6e1d184fb02016bf5a46d62e05685203643e13f2ea9e8090ca`
- **gitHead:** `1421707b`
- **devSuiteSha256:** `6e9e1e184cbf4f721f5c1e3d17fc24885fef162e2f82fd7553f41f8f8da3358e`
- **holdoutSuiteSha256:** `fd1aced803882176893dda3a3f156e22afa41de94ad1eb3cc8c201d18ec4b4b6`
- **Summary:** Wedge A over 100141 live agent_memory rows: Dev Δ=0.38716 (LCB95=0.271624, p=0.000125), Holdout Δ=0.400776 (LCB95=0.296344, p=0.000125); sludge 110→0, tokens 544.6→275.48/turn, recall 1→1 (dev) / 1→1 (holdout).

### #5 — WEDGE-B1: `wedge-b1-editfile-cas-recovery` (KEPT)

- **prevHash:** `ac210d263fa47b6e1d184fb02016bf5a46d62e05685203643e13f2ea9e8090ca`
- **contentHash:** `8035b9183b86481c65c1d1647efb392a5cafcf608b1a89b182a972de645c6f3f`
- **gitHead:** `378e6e37`
- **devSuiteSha256:** `1f6a97cec1e375742fa0882ce0df81db857a0604ff918b19873cd36a5054a5e1`
- **holdoutSuiteSha256:** `471545c103b7154afbd39f9bdeb5738d5ef16a526183bfb08f57bbdc719dde30`
- **Summary:** Wedge B1 (edit_file CAS + staleRecovery across 40 hermetic fixtures grounded in 614 prod stale_read failures): Dev Δ=0.5 (LCB95=0.5, p=0.000001), Holdout Δ=0.5 (LCB95=0.5, p=0.000001); eliminated 100% of redundant full-file re-reads while preserving 4/4 fail-closed planted negatives and 3/3 blind adversary attacks.

### #6 — WEDGE-B2+C2: `wedge-b2-c2-shell-preflight-lemma` (KEPT)

- **prevHash:** `8035b9183b86481c65c1d1647efb392a5cafcf608b1a89b182a972de645c6f3f`
- **contentHash:** `28b22b896eee4f8a1cf6c84060577dc4058b0d19e679bf1cde6d443bc063cb3b`
- **gitHead:** `378e6e37`
- **devSuiteSha256:** `020309d44acbf4a48c379cc245f7b33627572f91cc88714299ab4d1fba666835`
- **holdoutSuiteSha256:** `880e8504dfa2fd00f399f76c5941b3eb09d580c40da52f2fcc9f564b70db16a3`
- **Summary:** Wedge B2/C2 (compiled Windows cmd.exe preflight validator across 40 fixtures including 4 real mined prod failures): Dev Δ=0.65 (LCB95=0.45, p=0.000916), Holdout Δ=0.65 (LCB95=0.45, p=0.000916), 0 false positives, 5/5 planted negatives, 4/4 blind adversary survived, tool description prose shrank 795B→333B.

### #7 — WEDGE-C1: `wedge-c-dual-kernel-formal-invariants` (REJECTED)

- **prevHash:** `28b22b896eee4f8a1cf6c84060577dc4058b0d19e679bf1cde6d443bc063cb3b`
- **contentHash:** `81a934119aab6e01ab99362959643f38d8d4eb0f293b9772a00720d65f83e50f`
- **gitHead:** `bc348790`
- **devSuiteSha256:** `9744724d78a6f6f9f79c5436f8ff4db0ade254c09e0118a78366d104bc269426`
- **Summary:** Wedge C1 dual-kernel formal verification: Z3 5.0.0 & cvc5 1.3.4 (both SHA-256 pin-verified) proved UNSAT on terminal-state absorption + prefix-cache immutability and SAT on planted buggy negative control; 500-seed wire-prefix property fuzzer + 200-trial activeRuns stress test green.

### #8 — WEDGE-C1: `wedge-c-dual-kernel-formal-invariants` (REJECTED)

- **prevHash:** `81a934119aab6e01ab99362959643f38d8d4eb0f293b9772a00720d65f83e50f`
- **contentHash:** `52c264eaac29a177beb190c44e9694365d54efb4cc235c56865ceb380a1626ad`
- **gitHead:** `bc348790`
- **devSuiteSha256:** `9744724d78a6f6f9f79c5436f8ff4db0ade254c09e0118a78366d104bc269426`
- **Summary:** Wedge C1 dual-kernel formal verification: Z3 5.0.0 & cvc5 1.3.4 (both SHA-256 pin-verified) proved UNSAT on terminal-state absorption + prefix-cache immutability and SAT on planted buggy negative control; 500-seed wire-prefix property fuzzer + 200-trial activeRuns stress test green.

### #9 — WEDGE-C1: `wedge-c-dual-kernel-formal-invariants` (REJECTED)

- **prevHash:** `52c264eaac29a177beb190c44e9694365d54efb4cc235c56865ceb380a1626ad`
- **contentHash:** `a0ecc2f06e18134babf900964763dc2f89d7ec2156d54fe40001d640c8e935b5`
- **gitHead:** `bc348790`
- **devSuiteSha256:** `9744724d78a6f6f9f79c5436f8ff4db0ade254c09e0118a78366d104bc269426`
- **Summary:** Wedge C1 dual-kernel formal verification: Z3 5.0.0 & cvc5 1.3.4 (both SHA-256 pin-verified) proved UNSAT on terminal-state absorption + prefix-cache immutability and SAT on planted buggy negative control; 500-seed wire-prefix property fuzzer + 200-trial activeRuns stress test green.

### #10 — WEDGE-C1: `wedge-c-dual-kernel-formal-invariants` (KEPT)

- **prevHash:** `a0ecc2f06e18134babf900964763dc2f89d7ec2156d54fe40001d640c8e935b5`
- **contentHash:** `d7b0b62b39a3890fa506a69355e8d02e548ec5a1023fd22cb1c5a4441a22fa3c`
- **gitHead:** `bc348790`
- **devSuiteSha256:** `9744724d78a6f6f9f79c5436f8ff4db0ade254c09e0118a78366d104bc269426`
- **Summary:** Wedge C1 dual-kernel formal verification: Z3 5.0.0 & cvc5 1.3.4 (both SHA-256 pin-verified) proved UNSAT on terminal-state absorption + prefix-cache immutability and SAT on planted buggy negative control; 500-seed wire-prefix property fuzzer + 200-trial activeRuns stress test green.

### #11 — AUTO-WINDOWS_SHELL: `windows-shell-targeted-fix-mxwg74xu-0` (KEPT)

- **prevHash:** `d7b0b62b39a3890fa506a69355e8d02e548ec5a1023fd22cb1c5a4441a22fa3c`
- **contentHash:** `2cf00aaf3ae757c36f3434ed725b801834af4e63603d46db6dc2d6e83ca4ea51`
- **gitHead:** `e8b41ece`
- **devSuiteSha256:** `0e9c6139d12d680aca75d34de3138259ff77e46fd4ae44ee666df8959b017f57`
- **holdoutSuiteSha256:** `d17a6f58f20c503273105cb3d741b41d5dea82e0a172bd7d7840f60a16f85cf6`
- **Summary:** Autonomous cycle (claude proposer vs codex blind adversary) on ore-tool-3774d0d88d: Dev Δ=0.5 (p=0.000125), Sealed Vault Holdout Δ=0.533333 (p=0.000125), 3-kernel formal gate (Z3+cvc5+Lean4) green.

