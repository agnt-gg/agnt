#pragma once
#include <cstdint>

// =============================================================================
// AGNT-REFLEX: Portable CPU-First Pre-Model Runtime (Frozen Q8 Base + Rank-8 LoRA)
//   - Runs on any x64/ARM64 CPU (AVX2/FMA, NEON, or portable scalar C++17)
//   - Base model: 3.18M params quantized row-wise to INT8 (~3.1 MB, L3-cache resident)
//   - Online LoRA: 133,120 FP32 params (~520 KB) updated live via AdamW
//   - Skill Cartridges: ~266 KB FP16 LoRA deltas, hot-swapped in <1 ms
// =============================================================================

static constexpr uint32_t AGRF_MAGIC = 0x46524741u; // "AGRF"
static constexpr uint32_t AGRC_MAGIC = 0x43524741u; // "AGRC"
static constexpr uint32_t AGRF_VER   = 1u;

static constexpr int RF_V  = 4096;
static constexpr int RF_D  = 256;
static constexpr int RF_L  = 4;
static constexpr int RF_H  = 4;
static constexpr int RF_DH = RF_D / RF_H; // 64
static constexpr int RF_F  = 512;
static constexpr int RF_T  = 128;
static constexpr int RF_R  = 8;           // Online LoRA rank

struct BaseOffsets {
    static constexpr int TOK_EMB    = 0;                                // [V, D]
    static constexpr int POS_EMB    = TOK_EMB + RF_V * RF_D;            // [T, D]
    static constexpr int LAYER_BASE = POS_EMB + RF_T * RF_D;
    static constexpr int L_LN1      = 0;                                // [D]
    static constexpr int L_WQKV     = L_LN1 + RF_D;                     // [3*D, D]
    static constexpr int L_WO       = L_WQKV + 3 * RF_D * RF_D;         // [D, D]
    static constexpr int L_LN2      = L_WO + RF_D * RF_D;               // [D]
    static constexpr int L_W1       = L_LN2 + RF_D;                     // [F, D]
    static constexpr int L_W2       = L_W1 + RF_F * RF_D;               // [D, F]
    static constexpr int LAYER_SZ   = L_W2 + RF_D * RF_F;               // 524,800
    static constexpr int LNF_W      = LAYER_BASE + RF_L * LAYER_SZ;     // [D]
    static constexpr int TOTAL      = LNF_W + RF_D;                     // 3,180,800
};

// Flat contiguous layout for trainable Rank-8 LoRA adapters (133,120 FP32 params)
struct LoraOffsets {
    static constexpr int A_QKV      = 0;                                // [R, D]
    static constexpr int B_QKV      = A_QKV + RF_R * RF_D;              // [3*D, R]
    static constexpr int A_O        = B_QKV + 3 * RF_D * RF_R;          // [R, D]
    static constexpr int B_O        = A_O + RF_R * RF_D;                // [D, R]
    static constexpr int A_W1       = B_O + RF_D * RF_R;                // [R, D]
    static constexpr int B_W1       = A_W1 + RF_R * RF_D;               // [F, R]
    static constexpr int A_W2       = B_W1 + RF_F * RF_R;               // [R, F]
    static constexpr int B_W2       = A_W2 + RF_R * RF_F;               // [D, R]
    static constexpr int LAYER_SZ   = B_W2 + RF_D * RF_R;               // 24,576
    static constexpr int A_HEAD     = RF_L * LAYER_SZ;                  // [R, D]
    static constexpr int B_HEAD     = A_HEAD + RF_R * RF_D;             // [V, R]
    static constexpr int TOTAL      = B_HEAD + RF_V * RF_R;             // 133,120
};

struct AgrfHeader {
    uint32_t magic;
    uint32_t version;
    uint32_t vocab_size;
    uint32_t d_model;
    uint32_t n_layers;
    uint32_t n_heads;
    uint32_t d_ff;
    uint32_t max_seq;
    uint32_t total_params;
    uint32_t train_steps;
    float    val_loss;
    uint32_t reserved;
};
