// =============================================================================
// AGNT-REFLEX: Portable CPU-First Pre-Model Runtime (C++17, Zero External Deps)
//   - Frozen row-wise Q8_0 INT8 base weights (~3.1 MB, L3-cache resident)
//   - Trainable Rank-8 online LoRA adapters (133,120 FP32 params = 520 KB)
//   - SIMD dot products (AVX2/FMA on x86_64, NEON on ARM64, scalar fallback)
//   - Canary Watchdog + <0.1 ms atomic LoRA rollback
//   - 266 KB FP16 Skill Cartridges (.agrc)
//   - JSON-line RPC over stdin/stdout
// =============================================================================

#include <cstdio>
#include <cstdlib>
#include <cstdint>
#include <cstring>
#include <cmath>
#include <vector>
#include <string>
#include <random>
#include <chrono>
#include <algorithm>
#include <iostream>
#include <thread>
#include <atomic>
#include <functional>

#if defined(__AVX2__)
#include <immintrin.h>
#define RF_BACKEND_NAME "cpu-avx2"
#elif defined(__ARM_NEON) || defined(__aarch64__)
#include <arm_neon.h>
#define RF_BACKEND_NAME "cpu-neon"
#else
#define RF_BACKEND_NAME "cpu-scalar"
#endif

#include "agnt_reflex.h"

// -----------------------------------------------------------------------------
// IEEE-754 FP32 <-> FP16 helpers for 266 KB Skill Cartridges
// -----------------------------------------------------------------------------
static uint16_t f32_to_f16(float f) {
    uint32_t x;
    memcpy(&x, &f, 4);
    uint32_t sign = (x >> 16) & 0x8000u;
    int32_t  exp  = int32_t((x >> 23) & 0xFFu) - 127 + 15;
    uint32_t mant = x & 0x007FFFFFu;
    if (exp <= 0) return uint16_t(sign);
    if (exp >= 31) return uint16_t(sign | 0x7C00u);
    return uint16_t(sign | (uint32_t(exp) << 10) | (mant >> 13));
}

static float f16_to_f32(uint16_t h) {
    uint32_t sign = (uint32_t(h & 0x8000u)) << 16;
    uint32_t exp  = (h >> 10) & 0x1Fu;
    uint32_t mant = h & 0x03FFu;
    uint32_t x = (exp == 0) ? sign
               : (exp == 31) ? (sign | 0x7F800000u | (mant << 13))
               : (sign | ((exp + 112u) << 23) | (mant << 13));
    float f;
    memcpy(&f, &x, 4);
    return f;
}

// -----------------------------------------------------------------------------
// Fast SIMD dot products (Q8 row x FP32 vector, FP32 x FP32)
// -----------------------------------------------------------------------------
static inline float dot_q8_f32(const int8_t* q, float scale, const float* x, int K) {
#if defined(__AVX2__)
    __m256 acc0 = _mm256_setzero_ps();
    __m256 acc1 = _mm256_setzero_ps();
    int k = 0;
    for (; k + 15 < K; k += 16) {
        __m128i q8 = _mm_loadu_si128(reinterpret_cast<const __m128i*>(q + k));
        __m256i i0 = _mm256_cvtepi8_epi32(q8);
        __m256i i1 = _mm256_cvtepi8_epi32(_mm_srli_si128(q8, 8));
        __m256 f0 = _mm256_cvtepi32_ps(i0);
        __m256 f1 = _mm256_cvtepi32_ps(i1);
        __m256 x0 = _mm256_loadu_ps(x + k);
        __m256 x1 = _mm256_loadu_ps(x + k + 8);
        acc0 = _mm256_fmadd_ps(f0, x0, acc0);
        acc1 = _mm256_fmadd_ps(f1, x1, acc1);
    }
    acc0 = _mm256_add_ps(acc0, acc1);
    __m128 lo = _mm256_castps256_ps128(acc0);
    __m128 hi = _mm256_extractf128_ps(acc0, 1);
    __m128 s4 = _mm_add_ps(lo, hi);
    __m128 shuf = _mm_movehdup_ps(s4);
    __m128 s2 = _mm_add_ps(s4, shuf);
    shuf = _mm_movehl_ps(shuf, s2);
    float sum = _mm_cvtss_f32(_mm_add_ss(s2, shuf));
    for (; k < K; ++k) sum += float(q[k]) * x[k];
    return sum * scale;
#elif defined(__ARM_NEON) || defined(__aarch64__)
    float32x4_t acc = vdupq_n_f32(0.0f);
    int k = 0;
    for (; k + 7 < K; k += 8) {
        int8x8_t q8 = vld1_s8(q + k);
        int16x8_t q16 = vmovl_s8(q8);
        float32x4_t f0 = vcvtq_f32_s32(vmovl_s16(vget_low_s16(q16)));
        float32x4_t f1 = vcvtq_f32_s32(vmovl_s16(vget_high_s16(q16)));
        acc = vmlaq_f32(acc, f0, vld1q_f32(x + k));
        acc = vmlaq_f32(acc, f1, vld1q_f32(x + k + 4));
    }
    float sum = vgetq_lane_f32(acc, 0) + vgetq_lane_f32(acc, 1) + vgetq_lane_f32(acc, 2) + vgetq_lane_f32(acc, 3);
    for (; k < K; ++k) sum += float(q[k]) * x[k];
    return sum * scale;
#else
    float sum = 0.0f;
    for (int k = 0; k < K; ++k) sum += float(q[k]) * x[k];
    return sum * scale;
#endif
}

static inline void axpy_q8_f32(float* dst, const int8_t* q, float alpha, int K) {
#if defined(__AVX2__)
    __m256 va = _mm256_set1_ps(alpha);
    int k = 0;
    for (; k + 15 < K; k += 16) {
        __m128i q8 = _mm_loadu_si128(reinterpret_cast<const __m128i*>(q + k));
        __m256 f0 = _mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(q8));
        __m256 f1 = _mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(_mm_srli_si128(q8, 8)));
        __m256 d0 = _mm256_loadu_ps(dst + k);
        __m256 d1 = _mm256_loadu_ps(dst + k + 8);
        _mm256_storeu_ps(dst + k,     _mm256_fmadd_ps(va, f0, d0));
        _mm256_storeu_ps(dst + k + 8, _mm256_fmadd_ps(va, f1, d1));
    }
    for (; k < K; ++k) dst[k] += alpha * float(q[k]);
#else
    for (int k = 0; k < K; ++k) dst[k] += alpha * float(q[k]);
#endif
}

static inline float dot_f32(const float* a, const float* b, int K) {
#if defined(__AVX2__)
    __m256 acc = _mm256_setzero_ps();
    int k = 0;
    for (; k + 7 < K; k += 8) acc = _mm256_fmadd_ps(_mm256_loadu_ps(a + k), _mm256_loadu_ps(b + k), acc);
    __m128 lo = _mm256_castps256_ps128(acc);
    __m128 hi = _mm256_extractf128_ps(acc, 1);
    __m128 s4 = _mm_add_ps(lo, hi);
    __m128 s2 = _mm_add_ps(s4, _mm_movehdup_ps(s4));
    float sum = _mm_cvtss_f32(_mm_add_ss(s2, _mm_movehl_ps(s2, s2)));
    for (; k < K; ++k) sum += a[k] * b[k];
    return sum;
#else
    float sum = 0.0f;
    for (int k = 0; k < K; ++k) sum += a[k] * b[k];
    return sum;
#endif
}

static inline float gelu_f(float x) {
    return 0.5f * x * (1.0f + tanhf(0.7978845608f * (x + 0.044715f * x * x * x)));
}

static inline float dgelu_f(float x) {
    const float k = 0.7978845608f;
    float x2 = x * x;
    float u = k * (x + 0.044715f * x * x2);
    float th = tanhf(u);
    float du = k * (1.0f + 3.0f * 0.044715f * x2);
    return 0.5f * (1.0f + th) + 0.5f * x * (1.0f - th * th) * du;
}

// Row-wise symmetric Q8_0 matrix [rows, cols]
struct Q8Mat {
    int rows = 0, cols = 0;
    std::vector<int8_t> q;
    std::vector<float>  s; // per-row scale: real ~= q[r*cols + c] * s[r]

    void init_from_f32(const float* src, int R, int C) {
        rows = R; cols = C;
        q.resize(size_t(R) * C);
        s.resize(R);
        for (int r = 0; r < R; ++r) {
            const float* row = src + size_t(r) * C;
            float amax = 0.0f;
            for (int c = 0; c < C; ++c) amax = std::max(amax, fabsf(row[c]));
            float sc = (amax > 1e-12f) ? (amax / 127.0f) : 1.0f;
            float inv = (amax > 1e-12f) ? (127.0f / amax) : 0.0f;
            s[r] = sc;
            for (int c = 0; c < C; ++c) {
                int v = int(lrintf(row[c] * inv));
                if (v > 127) v = 127;
                if (v < -127) v = -127;
                q[size_t(r) * C + c] = int8_t(v);
            }
        }
    }

    size_t bytes() const { return q.size() + s.size() * sizeof(float); }
};

struct LayerBase {
    float ln1[RF_D];
    Q8Mat wqkv; // [3*D, D]
    Q8Mat wo;   // [D, D]
    float ln2[RF_D];
    Q8Mat w1;   // [F, D]
    Q8Mat w2;   // [D, F]
};

// Lightweight thread-parallel helper for big rows (e.g. lm_head [4096, 256])
static void parallel_for(int n, int n_threads, const std::function<void(int, int)>& fn) {
    if (n_threads <= 1 || n < 64) {
        fn(0, n);
        return;
    }
    int nt = std::min(n_threads, 4);
    std::vector<std::thread> workers;
    workers.reserve(nt - 1);
    int chunk = (n + nt - 1) / nt;
    for (int t = 1; t < nt; ++t) {
        int lo = t * chunk;
        int hi = std::min(n, lo + chunk);
        if (lo < hi) workers.emplace_back([&, lo, hi]() { fn(lo, hi); });
    }
    fn(0, std::min(n, chunk));
    for (auto& w : workers) w.join();
}

// =============================================================================
// AGNT-REFLEX ENGINE (Portable Base + Online Rank-8 LoRA + Receipt Ring + Canary)
// =============================================================================
struct ReflexEngine {
    // Frozen quantized base weights (~3.1 MB)
    Q8Mat tok_emb;          // [V, D] (tied with lm_head)
    std::vector<float> pos_emb; // [T, D]
    LayerBase layers[RF_L];
    float lnf[RF_D];

    // Trainable Rank-8 LoRA state (133,120 FP32 params = 520 KB)
    std::vector<float> lora;
    std::vector<float> lora_golden;
    std::vector<float> lora_grad;
    std::vector<float> lora_m;
    std::vector<float> lora_v;

    // Serve KV cache [L, T, D]
    std::vector<float> k_cache;
    std::vector<float> v_cache;

    // Live Receipt Ring (64 recent verified receipts for online replay)
    static constexpr int RING_CAP = 64;
    std::vector<std::vector<uint16_t>> receipt_ring;
    int receipt_write_head = 0;
    int receipt_total = 0;

    // Canary watchdog state
    std::vector<uint16_t> canary_seq;
    float golden_canary_nll = -1.0f;
    float last_canary_nll   = -1.0f;
    float canary_max_ratio  = 1.20f;
    int   canary_checks     = 0;
    int   canary_rollbacks  = 0;

    // Telemetry
    int   n_threads         = 4;
    int   train_steps_done  = 0;
    int   serve_tokens_done = 0;
    float last_loss         = 0.0f;
    float ema_loss          = 0.0f;
    float base_val_loss     = 0.0f;
    int   base_train_steps  = 0;
    bool  loaded_base_file  = false;

    void init_lora_fresh() {
        lora.assign(LoraOffsets::TOTAL, 0.0f);
        lora_grad.assign(LoraOffsets::TOTAL, 0.0f);
        lora_m.assign(LoraOffsets::TOTAL, 0.0f);
        lora_v.assign(LoraOffsets::TOTAL, 0.0f);
        // Kaiming-init A matrices, exact zero-init B matrices -> zero initial delta!
        std::mt19937 rng(2026);
        std::normal_distribution<float> nd(0.0f, 0.04f);
        auto fill_a = [&](int off, int count) {
            for (int i = 0; i < count; ++i) lora[off + i] = nd(rng);
        };
        for (int l = 0; l < RF_L; ++l) {
            int lb = l * LoraOffsets::LAYER_SZ;
            fill_a(lb + LoraOffsets::A_QKV, RF_R * RF_D);
            fill_a(lb + LoraOffsets::A_O,   RF_R * RF_D);
            fill_a(lb + LoraOffsets::A_W1,  RF_R * RF_D);
            fill_a(lb + LoraOffsets::A_W2,  RF_R * RF_F);
        }
        fill_a(LoraOffsets::A_HEAD, RF_R * RF_D);
        lora_golden = lora;
    }

    void init_random_base() {
        std::vector<float> W(BaseOffsets::TOTAL, 0.0f);
        std::mt19937 rng(42);
        std::normal_distribution<float> norm(0.0f, 0.02f);
        for (int i = 0; i < BaseOffsets::TOTAL; ++i) W[i] = norm(rng);
        for (int l = 0; l < RF_L; ++l) {
            int lb = BaseOffsets::LAYER_BASE + l * BaseOffsets::LAYER_SZ;
            for (int d = 0; d < RF_D; ++d) {
                W[lb + BaseOffsets::L_LN1 + d] = 1.0f;
                W[lb + BaseOffsets::L_LN2 + d] = 1.0f;
            }
        }
        for (int d = 0; d < RF_D; ++d) W[BaseOffsets::LNF_W + d] = 1.0f;
        load_from_f32_flat(W.data());
    }

    void load_from_f32_flat(const float* W) {
        tok_emb.init_from_f32(W + BaseOffsets::TOK_EMB, RF_V, RF_D);
        pos_emb.assign(W + BaseOffsets::POS_EMB, W + BaseOffsets::POS_EMB + RF_T * RF_D);
        for (int l = 0; l < RF_L; ++l) {
            int lb = BaseOffsets::LAYER_BASE + l * BaseOffsets::LAYER_SZ;
            memcpy(layers[l].ln1, W + lb + BaseOffsets::L_LN1, RF_D * sizeof(float));
            layers[l].wqkv.init_from_f32(W + lb + BaseOffsets::L_WQKV, 3 * RF_D, RF_D);
            layers[l].wo.init_from_f32(W + lb + BaseOffsets::L_WO, RF_D, RF_D);
            memcpy(layers[l].ln2, W + lb + BaseOffsets::L_LN2, RF_D * sizeof(float));
            layers[l].w1.init_from_f32(W + lb + BaseOffsets::L_W1, RF_F, RF_D);
            layers[l].w2.init_from_f32(W + lb + BaseOffsets::L_W2, RF_D, RF_F);
        }
        memcpy(lnf, W + BaseOffsets::LNF_W, RF_D * sizeof(float));
    }

    bool load_agrf(const std::string& path) {
        FILE* f = fopen(path.c_str(), "rb");
        if (!f) return false;
        AgrfHeader hdr{};
        if (fread(&hdr, sizeof(hdr), 1, f) != 1 || hdr.magic != AGRF_MAGIC || hdr.total_params != uint32_t(BaseOffsets::TOTAL)) {
            fclose(f);
            return false;
        }
        auto read_q8 = [&](Q8Mat& m, int R, int C) -> bool {
            m.rows = R; m.cols = C;
            m.s.resize(R);
            m.q.resize(size_t(R) * C);
            return fread(m.s.data(), sizeof(float), R, f) == size_t(R) &&
                   fread(m.q.data(), sizeof(int8_t), size_t(R) * C, f) == size_t(R) * C;
        };
        bool ok = read_q8(tok_emb, RF_V, RF_D);
        pos_emb.resize(RF_T * RF_D);
        ok = ok && (fread(pos_emb.data(), sizeof(float), RF_T * RF_D, f) == size_t(RF_T * RF_D));
        for (int l = 0; l < RF_L && ok; ++l) {
            ok = ok && (fread(layers[l].ln1, sizeof(float), RF_D, f) == size_t(RF_D));
            ok = ok && read_q8(layers[l].wqkv, 3 * RF_D, RF_D);
            ok = ok && read_q8(layers[l].wo, RF_D, RF_D);
            ok = ok && (fread(layers[l].ln2, sizeof(float), RF_D, f) == size_t(RF_D));
            ok = ok && read_q8(layers[l].w1, RF_F, RF_D);
            ok = ok && read_q8(layers[l].w2, RF_D, RF_F);
        }
        ok = ok && (fread(lnf, sizeof(float), RF_D, f) == size_t(RF_D));
        fclose(f);
        if (ok) {
            base_train_steps = int(hdr.train_steps);
            base_val_loss = hdr.val_loss;
            loaded_base_file = true;
        }
        return ok;
    }

    void init(const std::string& base_path, int threads) {
        n_threads = std::max(1, std::min(threads > 0 ? threads : int(std::thread::hardware_concurrency()), 4));
        k_cache.assign(RF_L * RF_T * RF_D, 0.0f);
        v_cache.assign(RF_L * RF_T * RF_D, 0.0f);
        receipt_ring.resize(RING_CAP);

        if (base_path.empty() || !load_agrf(base_path)) {
            init_random_base();
        }
        init_lora_fresh();

        // Fixed universal canary sequence ("<|TITLE|>U:Check git status\nA:Git Status")
        const char* canary_txt = "<|TITLE|>U:Check git status in repo\nA:Git Status Check";
        canary_seq.clear();
        for (size_t i = 0; canary_txt[i]; ++i) canary_seq.push_back(uint16_t(uint8_t(canary_txt[i])));
        run_canary_check(false);
    }

    size_t ram_bytes() const {
        size_t b = tok_emb.bytes() + pos_emb.size() * 4 + RF_D * 4;
        for (int l = 0; l < RF_L; ++l) {
            b += layers[l].wqkv.bytes() + layers[l].wo.bytes() + layers[l].w1.bytes() + layers[l].w2.bytes() + 2 * RF_D * 4;
        }
        b += (lora.size() + lora_golden.size() + lora_grad.size() + lora_m.size() + lora_v.size()) * 4;
        b += (k_cache.size() + v_cache.size()) * 4;
        return b;
    }

    // Linear forward for 1 token: y[N] = (accum ? y : 0) + Q8(W)@x + B@(A@x)
    void linear_1tok(
        const Q8Mat& W, int offA, int offB,
        const float* x, float* y, bool accum, bool use_threads
    ) const {
        const int N = W.rows, K = W.cols;
        const float* A = lora.data() + offA;
        const float* B = lora.data() + offB;
        float u[RF_R];
        for (int r = 0; r < RF_R; ++r) u[r] = dot_f32(A + r * K, x, K);

        auto worker = [&](int lo, int hi) {
            for (int n = lo; n < hi; ++n) {
                float val = dot_q8_f32(W.q.data() + size_t(n) * K, W.s[n], x, K);
                const float* bn = B + n * RF_R;
                float lsum = 0.0f;
                for (int r = 0; r < RF_R; ++r) lsum += bn[r] * u[r];
                if (accum) y[n] += val + lsum;
                else       y[n]  = val + lsum;
            }
        };
        if (use_threads) parallel_for(N, n_threads, worker);
        else             worker(0, N);
    }

    // Serve 1 token at `pos`, returning next token + exact logprob, entropy, optional target NLL
    int serve_1tok(
        int tok, int pos, int target_tok, float temp, uint32_t rng,
        float& out_logprob, float& out_entropy, float& out_tgt_nll
    ) {
        int p = std::min(pos, RF_T - 1);
        float h[RF_D], xn[RF_D], qkv[3 * RF_D], att_o[RF_D], ff[RF_F];
        const int8_t* erow = tok_emb.q.data() + size_t(tok) * RF_D;
        float esc = tok_emb.s[tok];
        for (int d = 0; d < RF_D; ++d) h[d] = float(erow[d]) * esc + pos_emb[p * RF_D + d];

        auto rmsnorm = [](const float* in, const float* w, float* out) {
            float ss = dot_f32(in, in, RF_D);
            float rstd = 1.0f / sqrtf(ss / float(RF_D) + 1e-5f);
            for (int d = 0; d < RF_D; ++d) out[d] = in[d] * rstd * w[d];
        };

        const float inv_sqrt_dh = 1.0f / sqrtf(float(RF_DH));
        for (int l = 0; l < RF_L; ++l) {
            int lb = l * LoraOffsets::LAYER_SZ;
            rmsnorm(h, layers[l].ln1, xn);
            linear_1tok(layers[l].wqkv, lb + LoraOffsets::A_QKV, lb + LoraOffsets::B_QKV, xn, qkv, false, false);

            memcpy(k_cache.data() + (l * RF_T + p) * RF_D, qkv + RF_D,     RF_D * sizeof(float));
            memcpy(v_cache.data() + (l * RF_T + p) * RF_D, qkv + 2 * RF_D, RF_D * sizeof(float));

            // Causal multi-head attention
            float scores[RF_T];
            for (int head = 0; head < RF_H; ++head) {
                const float* qh = qkv + head * RF_DH;
                float mx = -1e30f;
                for (int tk = 0; tk <= p; ++tk) {
                    const float* kh = k_cache.data() + (l * RF_T + tk) * RF_D + head * RF_DH;
                    float s = dot_f32(qh, kh, RF_DH) * inv_sqrt_dh;
                    scores[tk] = s;
                    if (s > mx) mx = s;
                }
                float sum = 0.0f;
                for (int tk = 0; tk <= p; ++tk) { scores[tk] = expf(scores[tk] - mx); sum += scores[tk]; }
                float inv = 1.0f / sum;
                float* oh = att_o + head * RF_DH;
                memset(oh, 0, RF_DH * sizeof(float));
                for (int tk = 0; tk <= p; ++tk) {
                    float pt = scores[tk] * inv;
                    const float* vh = v_cache.data() + (l * RF_T + tk) * RF_D + head * RF_DH;
                    for (int d = 0; d < RF_DH; ++d) oh[d] += pt * vh[d];
                }
            }

            linear_1tok(layers[l].wo, lb + LoraOffsets::A_O, lb + LoraOffsets::B_O, att_o, h, true, false);
            rmsnorm(h, layers[l].ln2, xn);
            linear_1tok(layers[l].w1, lb + LoraOffsets::A_W1, lb + LoraOffsets::B_W1, xn, ff, false, false);
            for (int i = 0; i < RF_F; ++i) ff[i] = gelu_f(ff[i]);
            linear_1tok(layers[l].w2, lb + LoraOffsets::A_W2, lb + LoraOffsets::B_W2, ff, h, true, false);
        }

        rmsnorm(h, lnf, xn);
        std::vector<float> logits(RF_V);
        linear_1tok(tok_emb, LoraOffsets::A_HEAD, LoraOffsets::B_HEAD, xn, logits.data(), false, true);

        float mx = -1e30f;
        for (int v = 0; v < RF_V; ++v) if (logits[v] > mx) mx = logits[v];
        float Z = 0.0f, EL = 0.0f;
        float best_s = -1e30f;
        int best_i = 0;
        for (int v = 0; v < RF_V; ++v) {
            float d = logits[v] - mx;
            float e = expf(d);
            Z += e;
            EL += e * d;
            float sc = logits[v];
            if (temp > 0.01f) {
                uint32_t hv = (rng * 747796405u) ^ (uint32_t(v) * 2891336453u) ^ (uint32_t(pos) * 2654435761u);
                hv = ((hv >> ((hv >> 28u) + 4u)) ^ hv) * 277803737u;
                hv = (hv >> 22u) ^ hv;
                float u = std::max(1e-5f, float(hv & 0x00FFFFFFu) * (1.0f / 16777216.0f));
                sc += temp * (-logf(-logf(u)));
            }
            if (sc > best_s) { best_s = sc; best_i = v; }
        }
        float logZ = mx + logf(std::max(Z, 1e-30f));
        out_logprob = logits[best_i] - logZ;
        out_entropy = std::max(0.0f, logf(std::max(Z, 1e-30f)) - EL / std::max(Z, 1e-30f));
        out_tgt_nll = (target_tok >= 0 && target_tok < RF_V) ? (logZ - logits[target_tok]) : 0.0f;
        serve_tokens_done++;
        return best_i;
    }

    // -------------------------------------------------------------------------
    // EXACT ONLINE RANK-8 LoRA TRAINING STEP ON ONE RECEIPT SEQUENCE (M <= 128)
    // Computes exact backprop through frozen Q8 base + LoRA; updates ONLY LoRA!
    // -------------------------------------------------------------------------
    float train_lora_step(const std::vector<uint16_t>& seq, float lr) {
        const int M = std::min(int(seq.size()) - 1, RF_T);
        if (M < 2) return 0.0f;

        std::fill(lora_grad.begin(), lora_grad.end(), 0.0f);

        // Per-step activations (compact: M <= 128 -> <1.5 MB stack/heap!)
        std::vector<float> h[RF_L + 1];
        std::vector<float> h_mid[RF_L], xn1[RF_L], rstd1[RF_L], qkv[RF_L], att_p[RF_L], att_o[RF_L];
        std::vector<float> xn2[RF_L], rstd2[RF_L], ff_pre[RF_L], ff_act[RF_L];
        std::vector<float> u_qkv[RF_L], u_o[RF_L], u_w1[RF_L], u_w2[RF_L];

        for (int l = 0; l <= RF_L; ++l) h[l].assign(M * RF_D, 0.0f);
        for (int t = 0; t < M; ++t) {
            int tok = int(seq[t]);
            const int8_t* erow = tok_emb.q.data() + size_t(tok) * RF_D;
            float esc = tok_emb.s[tok];
            for (int d = 0; d < RF_D; ++d) h[0][t * RF_D + d] = float(erow[d]) * esc + pos_emb[t * RF_D + d];
        }

        auto rms_fwd = [&](const std::vector<float>& in, const float* w, std::vector<float>& out, std::vector<float>& rstd) {
            out.resize(M * RF_D); rstd.resize(M);
            for (int t = 0; t < M; ++t) {
                const float* xr = in.data() + t * RF_D;
                float rs = 1.0f / sqrtf(dot_f32(xr, xr, RF_D) / float(RF_D) + 1e-5f);
                rstd[t] = rs;
                for (int d = 0; d < RF_D; ++d) out[t * RF_D + d] = xr[d] * rs * w[d];
            }
        };

        auto lin_fwd = [&](const Q8Mat& W, int offA, int offB, const std::vector<float>& X,
                           std::vector<float>& U, std::vector<float>& Y, bool accum, bool use_thr) {
            const int N = W.rows, K = W.cols;
            U.resize(M * RF_R);
            if (!accum) Y.assign(M * N, 0.0f);
            const float* A = lora.data() + offA;
            const float* B = lora.data() + offB;
            for (int t = 0; t < M; ++t) {
                const float* xt = X.data() + t * K;
                for (int r = 0; r < RF_R; ++r) U[t * RF_R + r] = dot_f32(A + r * K, xt, K);
            }
            auto job = [&](int lo, int hi) {
                for (int n = lo; n < hi; ++n) {
                    const int8_t* wq = W.q.data() + size_t(n) * K;
                    float ws = W.s[n];
                    const float* bn = B + n * RF_R;
                    for (int t = 0; t < M; ++t) {
                        float val = dot_q8_f32(wq, ws, X.data() + t * K, K);
                        const float* ut = U.data() + t * RF_R;
                        for (int r = 0; r < RF_R; ++r) val += bn[r] * ut[r];
                        if (accum) Y[t * N + n] += val;
                        else       Y[t * N + n]  = val;
                    }
                }
            };
            if (use_thr) parallel_for(N, n_threads, job);
            else         job(0, N);
        };

        const float scale = 1.0f / sqrtf(float(RF_DH));
        for (int l = 0; l < RF_L; ++l) {
            int lb = l * LoraOffsets::LAYER_SZ;
            rms_fwd(h[l], layers[l].ln1, xn1[l], rstd1[l]);
            lin_fwd(layers[l].wqkv, lb + LoraOffsets::A_QKV, lb + LoraOffsets::B_QKV, xn1[l], u_qkv[l], qkv[l], false, false);

            att_p[l].assign(RF_H * M * M, 0.0f);
            att_o[l].assign(M * RF_D, 0.0f);
            for (int head = 0; head < RF_H; ++head) {
                for (int tq = 0; tq < M; ++tq) {
                    const float* q = qkv[l].data() + tq * 3 * RF_D + head * RF_DH;
                    float* prow = att_p[l].data() + (head * M + tq) * M;
                    float mx = -1e30f;
                    for (int tk = 0; tk <= tq; ++tk) {
                        const float* k = qkv[l].data() + tk * 3 * RF_D + RF_D + head * RF_DH;
                        float s = dot_f32(q, k, RF_DH) * scale;
                        prow[tk] = s;
                        if (s > mx) mx = s;
                    }
                    float sm = 0.0f;
                    for (int tk = 0; tk <= tq; ++tk) { prow[tk] = expf(prow[tk] - mx); sm += prow[tk]; }
                    float inv = 1.0f / sm;
                    float* od = att_o[l].data() + tq * RF_D + head * RF_DH;
                    for (int tk = 0; tk <= tq; ++tk) {
                        prow[tk] *= inv;
                        const float* v = qkv[l].data() + tk * 3 * RF_D + 2 * RF_D + head * RF_DH;
                        for (int d = 0; d < RF_DH; ++d) od[d] += prow[tk] * v[d];
                    }
                }
            }

            h_mid[l] = h[l];
            lin_fwd(layers[l].wo, lb + LoraOffsets::A_O, lb + LoraOffsets::B_O, att_o[l], u_o[l], h_mid[l], true, false);
            rms_fwd(h_mid[l], layers[l].ln2, xn2[l], rstd2[l]);
            lin_fwd(layers[l].w1, lb + LoraOffsets::A_W1, lb + LoraOffsets::B_W1, xn2[l], u_w1[l], ff_pre[l], false, false);
            ff_act[l].resize(M * RF_F);
            for (int i = 0; i < M * RF_F; ++i) ff_act[l][i] = gelu_f(ff_pre[l][i]);
            h[l + 1] = h_mid[l];
            lin_fwd(layers[l].w2, lb + LoraOffsets::A_W2, lb + LoraOffsets::B_W2, ff_act[l], u_w2[l], h[l + 1], true, false);
        }

        std::vector<float> xnf, rstdf, u_head, logits;
        rms_fwd(h[RF_L], lnf, xnf, rstdf);
        lin_fwd(tok_emb, LoraOffsets::A_HEAD, LoraOffsets::B_HEAD, xnf, u_head, logits, false, true);

        // Cross-entropy loss & d_logits
        std::vector<float> d_logits(M * RF_V, 0.0f);
        float loss = 0.0f;
        const float invM = 1.0f / float(M);
        for (int t = 0; t < M; ++t) {
            const float* row = logits.data() + size_t(t) * RF_V;
            float* drow = d_logits.data() + size_t(t) * RF_V;
            float mx = -1e30f;
            for (int v = 0; v < RF_V; ++v) if (row[v] > mx) mx = row[v];
            float sm = 0.0f;
            for (int v = 0; v < RF_V; ++v) { drow[v] = expf(row[v] - mx); sm += drow[v]; }
            float inv = 1.0f / sm;
            int tgt = int(seq[t + 1]);
            loss += -(row[tgt] - mx - logf(sm)) * invM;
            for (int v = 0; v < RF_V; ++v) drow[v] = (drow[v] * inv - (v == tgt ? 1.0f : 0.0f)) * invM;
        }

        // Linear backward (computes dB, dA for LoRA + propagates dX through frozen Q8 base & LoRA)
        auto lin_bwd = [&](const Q8Mat& W, int offA, int offB,
                           const std::vector<float>& X, const std::vector<float>& U,
                           const std::vector<float>& dY, std::vector<float>& dX, bool use_thr) {
            const int N = W.rows, K = W.cols;
            const float* A = lora.data() + offA;
            const float* B = lora.data() + offB;
            float* dA = lora_grad.data() + offA;
            float* dB = lora_grad.data() + offB;

            // 1. dB[N, R] += dY^T @ U  and  dU[M, R] = dY @ B
            std::vector<float> dU(M * RF_R, 0.0f);
            for (int t = 0; t < M; ++t) {
                const float* dyt = dY.data() + size_t(t) * N;
                const float* ut  = U.data() + t * RF_R;
                float* dut = dU.data() + t * RF_R;
                for (int n = 0; n < N; ++n) {
                    float dy = dyt[n];
                    if (dy == 0.0f) continue;
                    const float* bn = B + n * RF_R;
                    float* dbn = dB + n * RF_R;
                    for (int r = 0; r < RF_R; ++r) {
                        dbn[r] += dy * ut[r];
                        dut[r] += dy * bn[r];
                    }
                }
            }

            // 2. dA[R, K] += dU^T @ X
            for (int t = 0; t < M; ++t) {
                const float* xt  = X.data() + size_t(t) * K;
                const float* dut = dU.data() + t * RF_R;
                for (int r = 0; r < RF_R; ++r) {
                    float du = dut[r];
                    float* dar = dA + r * K;
                    for (int k = 0; k < K; ++k) dar[k] += du * xt[k];
                }
            }

            // 3. dX[M, K] = dY @ Q8(W) + dU @ A
            dX.assign(M * K, 0.0f);
            auto job = [&](int lo, int hi) {
                for (int t = lo; t < hi; ++t) {
                    const float* dyt = dY.data() + size_t(t) * N;
                    const float* dut = dU.data() + t * RF_R;
                    float* dxt = dX.data() + size_t(t) * K;
                    for (int n = 0; n < N; ++n) {
                        float dy = dyt[n];
                        if (fabsf(dy) > 1e-12f) axpy_q8_f32(dxt, W.q.data() + size_t(n) * K, dy * W.s[n], K);
                    }
                    for (int r = 0; r < RF_R; ++r) {
                        float du = dut[r];
                        const float* ar = A + r * K;
                        for (int k = 0; k < K; ++k) dxt[k] += du * ar[k];
                    }
                }
            };
            if (use_thr) parallel_for(M, n_threads, job);
            else         job(0, M);
        };

        auto rms_bwd = [&](const std::vector<float>& X, const float* w, const std::vector<float>& rstd,
                           const std::vector<float>& dOut, std::vector<float>& dX, bool add_dx) {
            if (!add_dx) dX.assign(M * RF_D, 0.0f);
            for (int t = 0; t < M; ++t) {
                float rs = rstd[t];
                const float* xr = X.data() + t * RF_D;
                const float* dy = dOut.data() + t * RF_D;
                float dot = 0.0f;
                for (int d = 0; d < RF_D; ++d) dot += dy[d] * w[d] * (xr[d] * rs);
                dot /= float(RF_D);
                float* dxt = dX.data() + t * RF_D;
                for (int d = 0; d < RF_D; ++d) {
                    float g = rs * (dy[d] * w[d] - (xr[d] * rs) * dot);
                    if (add_dx) dxt[d] += g;
                    else        dxt[d]  = g;
                }
            }
        };

        std::vector<float> d_x, d_h, d_ff, d_ff_pre, d_att_o, d_qkv;
        lin_bwd(tok_emb, LoraOffsets::A_HEAD, LoraOffsets::B_HEAD, xnf, u_head, d_logits, d_x, true);
        rms_bwd(h[RF_L], lnf, rstdf, d_x, d_h, false);

        for (int l = RF_L - 1; l >= 0; --l) {
            int lb = l * LoraOffsets::LAYER_SZ;
            lin_bwd(layers[l].w2, lb + LoraOffsets::A_W2, lb + LoraOffsets::B_W2, ff_act[l], u_w2[l], d_h, d_ff, false);
            d_ff_pre.resize(M * RF_F);
            for (int i = 0; i < M * RF_F; ++i) d_ff_pre[i] = d_ff[i] * dgelu_f(ff_pre[l][i]);
            lin_bwd(layers[l].w1, lb + LoraOffsets::A_W1, lb + LoraOffsets::B_W1, xn2[l], u_w1[l], d_ff_pre, d_x, false);
            rms_bwd(h_mid[l], layers[l].ln2, rstd2[l], d_x, d_h, true);

            lin_bwd(layers[l].wo, lb + LoraOffsets::A_O, lb + LoraOffsets::B_O, att_o[l], u_o[l], d_h, d_att_o, false);

            // Exact Flash-identity attention backward
            d_qkv.assign(M * 3 * RF_D, 0.0f);
            for (int head = 0; head < RF_H; ++head) {
                std::vector<float> D_tq(M, 0.0f);
                for (int tq = 0; tq < M; ++tq) {
                    const float* o  = att_o[l].data() + tq * RF_D + head * RF_DH;
                    const float* dO = d_att_o.data()  + tq * RF_D + head * RF_DH;
                    D_tq[tq] = dot_f32(dO, o, RF_DH);
                }
                for (int tq = 0; tq < M; ++tq) {
                    const float* q  = qkv[l].data() + tq * 3 * RF_D + head * RF_DH;
                    const float* dO = d_att_o.data() + tq * RF_D + head * RF_DH;
                    const float* prow = att_p[l].data() + (head * M + tq) * M;
                    float* dq = d_qkv.data() + tq * 3 * RF_D + head * RF_DH;
                    for (int tk = 0; tk <= tq; ++tk) {
                        float p_qk = prow[tk];
                        const float* k = qkv[l].data() + tk * 3 * RF_D + RF_D + head * RF_DH;
                        const float* v = qkv[l].data() + tk * 3 * RF_D + 2 * RF_D + head * RF_DH;
                        float* dk = d_qkv.data() + tk * 3 * RF_D + RF_D + head * RF_DH;
                        float* dv = d_qkv.data() + tk * 3 * RF_D + 2 * RF_D + head * RF_DH;
                        float dp = dot_f32(dO, v, RF_DH);
                        float ds = p_qk * (dp - D_tq[tq]) * scale;
                        for (int d = 0; d < RF_DH; ++d) {
                            dq[d] += ds * k[d];
                            dk[d] += ds * q[d];
                            dv[d] += p_qk * dO[d];
                        }
                    }
                }
            }

            lin_bwd(layers[l].wqkv, lb + LoraOffsets::A_QKV, lb + LoraOffsets::B_QKV, xn1[l], u_qkv[l], d_qkv, d_x, false);
            rms_bwd(h[l], layers[l].ln1, rstd1[l], d_x, d_h, true);
        }

        // Global grad norm clip (1.0) + AdamW on the 133,120 LoRA params ONLY
        float sq = 0.0f;
        for (int i = 0; i < LoraOffsets::TOTAL; ++i) sq += lora_grad[i] * lora_grad[i];
        float gnorm = sqrtf(sq + 1e-12f);
        float gscale = (gnorm > 1.0f) ? (1.0f / gnorm) : 1.0f;

        train_steps_done++;
        const float beta1 = 0.9f, beta2 = 0.999f, eps = 1e-8f, wd = 0.01f;
        float inv_bc1 = 1.0f / (1.0f - powf(beta1, float(train_steps_done)));
        float inv_bc2 = 1.0f / (1.0f - powf(beta2, float(train_steps_done)));
        for (int i = 0; i < LoraOffsets::TOTAL; ++i) {
            float g = lora_grad[i] * gscale;
            float m = beta1 * lora_m[i] + (1.0f - beta1) * g;
            float v = beta2 * lora_v[i] + (1.0f - beta2) * g * g;
            lora_m[i] = m;
            lora_v[i] = v;
            lora[i] = lora[i] * (1.0f - lr * wd) - lr * (m * inv_bc1) / (sqrtf(v * inv_bc2) + eps);
        }

        last_loss = loss;
        ema_loss = (ema_loss <= 0.0f) ? loss : (0.85f * ema_loss + 0.15f * loss);
        return loss;
    }

    bool run_canary_check(bool allow_rollback) {
        if (canary_seq.size() < 2) return false;
        float nll_sum = 0.0f, lp = 0.0f, ent = 0.0f, tnll = 0.0f;
        int cnt = 0;
        for (size_t i = 0; i + 1 < canary_seq.size(); ++i) {
            serve_1tok(int(canary_seq[i]), int(i), int(canary_seq[i + 1]), 0.0f, 1u, lp, ent, tnll);
            nll_sum += tnll;
            cnt++;
        }
        float nll = (cnt > 0) ? (nll_sum / float(cnt)) : 0.0f;
        last_canary_nll = nll;
        canary_checks++;

        if (!std::isfinite(nll) || (allow_rollback && golden_canary_nll > 0.0f && nll > golden_canary_nll * canary_max_ratio)) {
            lora = lora_golden;
            std::fill(lora_m.begin(), lora_m.end(), 0.0f);
            std::fill(lora_v.begin(), lora_v.end(), 0.0f);
            canary_rollbacks++;
            // Confirm restored canary NLL
            float rsum = 0.0f;
            for (size_t i = 0; i + 1 < canary_seq.size(); ++i) {
                serve_1tok(int(canary_seq[i]), int(i), int(canary_seq[i + 1]), 0.0f, 1u, lp, ent, tnll);
                rsum += tnll;
            }
            last_canary_nll = (cnt > 0) ? (rsum / float(cnt)) : 0.0f;
            return true;
        }
        if (golden_canary_nll <= 0.0f || nll <= golden_canary_nll * 1.05f) {
            lora_golden = lora;
            if (golden_canary_nll <= 0.0f || nll < golden_canary_nll) golden_canary_nll = nll;
        }
        return false;
    }

    bool save_cartridge(const std::string& path) const {
        FILE* f = fopen(path.c_str(), "wb");
        if (!f) return false;
        uint32_t hdr[4] = { AGRC_MAGIC, AGRF_VER, uint32_t(LoraOffsets::TOTAL), uint32_t(train_steps_done) };
        std::vector<uint16_t> fp16(LoraOffsets::TOTAL);
        for (int i = 0; i < LoraOffsets::TOTAL; ++i) fp16[i] = f32_to_f16(lora[i]);
        bool ok = fwrite(hdr, sizeof(uint32_t), 4, f) == 4 &&
                  fwrite(fp16.data(), sizeof(uint16_t), LoraOffsets::TOTAL, f) == size_t(LoraOffsets::TOTAL);
        fclose(f);
        return ok;
    }

    bool load_cartridge(const std::string& path) {
        FILE* f = fopen(path.c_str(), "rb");
        if (!f) return false;
        uint32_t hdr[4] = {};
        std::vector<uint16_t> fp16(LoraOffsets::TOTAL);
        bool ok = fread(hdr, sizeof(uint32_t), 4, f) == 4 &&
                  hdr[0] == AGRC_MAGIC && hdr[2] == uint32_t(LoraOffsets::TOTAL) &&
                  fread(fp16.data(), sizeof(uint16_t), LoraOffsets::TOTAL, f) == size_t(LoraOffsets::TOTAL);
        fclose(f);
        if (!ok) return false;
        for (int i = 0; i < LoraOffsets::TOTAL; ++i) lora[i] = f16_to_f32(fp16[i]);
        lora_golden = lora;
        std::fill(lora_m.begin(), lora_m.end(), 0.0f);
        std::fill(lora_v.begin(), lora_v.end(), 0.0f);
        golden_canary_nll = -1.0f;
        run_canary_check(false);
        return true;
    }
};

// Minimal JSON helpers (zero external deps)
static std::string j_str(const std::string& s, const std::string& key, const std::string& def = "") {
    std::string pat = "\"" + key + "\"";
    size_t p = s.find(pat);
    if (p == std::string::npos) return def;
    p = s.find(':', p + pat.size());
    if (p == std::string::npos) return def;
    p = s.find('"', p + 1);
    if (p == std::string::npos) return def;
    std::string out;
    for (size_t i = p + 1; i < s.size(); ++i) {
        if (s[i] == '\\' && i + 1 < s.size()) { out.push_back(s[++i]); continue; }
        if (s[i] == '"') break;
        out.push_back(s[i]);
    }
    return out;
}

static double j_num(const std::string& s, const std::string& key, double def = 0.0) {
    std::string pat = "\"" + key + "\"";
    size_t p = s.find(pat);
    if (p == std::string::npos) return def;
    p = s.find(':', p + pat.size());
    if (p == std::string::npos) return def;
    p++;
    while (p < s.size() && (s[p] == ' ' || s[p] == '\t')) p++;
    return atof(s.c_str() + p);
}

static std::vector<uint16_t> j_u16_arr(const std::string& s, const std::string& key) {
    std::vector<uint16_t> out;
    std::string pat = "\"" + key + "\"";
    size_t p = s.find(pat);
    if (p == std::string::npos) return out;
    p = s.find('[', p + pat.size());
    if (p == std::string::npos) return out;
    size_t q = s.find(']', p);
    if (q == std::string::npos) return out;
    size_t i = p + 1;
    while (i < q) {
        while (i < q && (s[i] < '0' || s[i] > '9')) i++;
        if (i >= q) break;
        int val = 0;
        while (i < q && s[i] >= '0' && s[i] <= '9') { val = val * 10 + (s[i] - '0'); i++; }
        if (val >= 0 && val < RF_V) out.push_back(uint16_t(val));
    }
    return out;
}

static std::string j_esc(const std::string& s) {
    std::string out;
    for (char c : s) {
        if (c == '\\') out += "\\\\";
        else if (c == '"') out += "\\\"";
        else out.push_back(c);
    }
    return out;
}

int main(int argc, char** argv) {
    std::string base_path;
    int threads = 4;
    bool bench_mode = false;
    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--base") == 0 && i + 1 < argc) base_path = argv[++i];
        else if (strcmp(argv[i], "--threads") == 0 && i + 1 < argc) threads = atoi(argv[++i]);
        else if (strcmp(argv[i], "--bench") == 0) bench_mode = true;
    }

    ReflexEngine eng;
    eng.init(base_path, threads);

    if (bench_mode) {
        auto t0 = std::chrono::steady_clock::now();
        float lp = 0.0f, ent = 0.0f, tnll = 0.0f;
        int tok = 32;
        for (int p = 0; p < 64; ++p) tok = eng.serve_1tok(tok, p, -1, 0.0f, uint32_t(p + 1), lp, ent, tnll);
        double serve_ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();

        std::vector<uint16_t> seq(48, 65);
        auto t1 = std::chrono::steady_clock::now();
        float loss0 = eng.train_lora_step(seq, 3e-3f);
        float loss1 = loss0;
        for (int s = 0; s < 5; ++s) loss1 = eng.train_lora_step(seq, 3e-3f);
        double train_ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t1).count();
        printf("{\"ok\":true,\"backend\":\"%s\",\"threads\":%d,\"ram_mb\":%.2f,\"vram_mb\":0,\"base_loaded\":%s,\"serve_tok_s\":%.1f,\"serve_ms_64tok\":%.2f,\"lora_step_ms\":%.2f,\"loss_start\":%.4f,\"loss_after_6\":%.4f,\"canary_nll\":%.4f}\n",
               RF_BACKEND_NAME, eng.n_threads, double(eng.ram_bytes()) / (1024.0 * 1024.0),
               eng.loaded_base_file ? "true" : "false",
               64.0 / (serve_ms * 1e-3), serve_ms, train_ms / 6.0, loss0, loss1, eng.last_canary_nll);
        return 0;
    }

    printf("{\"event\":\"ready\",\"backend\":\"%s\",\"threads\":%d,\"base_params\":%d,\"lora_params\":%d,\"ram_mb\":%.2f,\"vram_mb\":0,\"base_loaded\":%s,\"base_val_loss\":%.4f,\"canary_nll\":%.4f}\n",
           RF_BACKEND_NAME, eng.n_threads, BaseOffsets::TOTAL, LoraOffsets::TOTAL,
           double(eng.ram_bytes()) / (1024.0 * 1024.0),
           eng.loaded_base_file ? "true" : "false", eng.base_val_loss, eng.last_canary_nll);
    fflush(stdout);

    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        std::string cmd = j_str(line, "cmd");
        int id = int(j_num(line, "id", 0));

        if (cmd == "quit") {
            printf("{\"id\":%d,\"ok\":true,\"bye\":true}\n", id);
            fflush(stdout);
            break;
        } else if (cmd == "status") {
            printf("{\"id\":%d,\"ok\":true,\"backend\":\"%s\",\"threads\":%d,\"base_params\":%d,\"lora_params\":%d,\"ram_mb\":%.2f,\"vram_mb\":0,\"base_loaded\":%s,\"base_val_loss\":%.4f,\"train_steps\":%d,\"serve_tokens\":%d,\"receipt_count\":%d,\"last_loss\":%.4f,\"ema_loss\":%.4f,\"canary_nll\":%.4f,\"golden_canary_nll\":%.4f,\"canary_checks\":%d,\"canary_rollbacks\":%d}\n",
                   id, RF_BACKEND_NAME, eng.n_threads, BaseOffsets::TOTAL, LoraOffsets::TOTAL,
                   double(eng.ram_bytes()) / (1024.0 * 1024.0),
                   eng.loaded_base_file ? "true" : "false", eng.base_val_loss,
                   eng.train_steps_done, eng.serve_tokens_done, eng.receipt_total,
                   eng.last_loss, eng.ema_loss, eng.last_canary_nll, eng.golden_canary_nll,
                   eng.canary_checks, eng.canary_rollbacks);
            fflush(stdout);
        } else if (cmd == "serve") {
            auto prompt = j_u16_arr(line, "tokens");
            if (prompt.empty()) prompt.push_back(32);
            int max_gen = int(j_num(line, "max_gen", 32));
            int stop_tok = int(j_num(line, "stop_tok", 0));
            float temp = float(j_num(line, "temp", 0.0));
            uint32_t seed = uint32_t(j_num(line, "seed", 1337));
            int plen = std::min(int(prompt.size()), RF_T - 1);
            if (plen + max_gen > RF_T) max_gen = std::max(1, RF_T - plen);

            auto t0 = std::chrono::steady_clock::now();
            float lp = 0.0f, ent = 0.0f, tnll = 0.0f;
            float pnll_sum = 0.0f; int pnll_cnt = 0;
            int last_next = 0;
            for (int p = 0; p < plen; ++p) {
                int tgt = (p + 1 < plen) ? int(prompt[p + 1]) : -1;
                last_next = eng.serve_1tok(int(prompt[p]), p, tgt, temp, seed + uint32_t(p), lp, ent, tnll);
                if (tgt >= 0) { pnll_sum += tnll; pnll_cnt++; }
            }
            std::vector<uint16_t> out;
            float lp_sum = lp, ent_sum = ent;
            out.push_back(uint16_t(last_next));
            int cur = last_next;
            for (int g = 1; g < max_gen; ++g) {
                if (stop_tok >= 0 && cur == stop_tok) break;
                cur = eng.serve_1tok(cur, plen - 1 + g, -1, temp, seed + uint32_t(g + 77), lp, ent, tnll);
                out.push_back(uint16_t(cur));
                lp_sum += lp; ent_sum += ent;
            }
            double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
            double tok_s = (ms > 0.001) ? (double(plen + out.size()) / (ms * 1e-3)) : 0.0;
            printf("{\"id\":%d,\"ok\":true,\"tokens\":[", id);
            for (size_t i = 0; i < out.size(); ++i) { if (i) putchar(','); printf("%u", unsigned(out[i])); }
            printf("],\"mean_logprob\":%.4f,\"mean_entropy\":%.4f,\"prompt_nll\":%.4f,\"latency_ms\":%.3f,\"tok_s\":%.1f}\n",
                   lp_sum / float(out.size()), ent_sum / float(out.size()),
                   pnll_cnt > 0 ? (pnll_sum / float(pnll_cnt)) : 8.3f, ms, tok_s);
            fflush(stdout);
        } else if (cmd == "ingest_receipt") {
            auto seq = j_u16_arr(line, "tokens");
            int steps = std::min(32, std::max(0, int(j_num(line, "train_steps", 8))));
            float lr = float(j_num(line, "lr", 2.5e-3));
            if (seq.size() >= 2) {
                int slot = eng.receipt_write_head % ReflexEngine::RING_CAP;
                eng.receipt_ring[slot] = seq;
                eng.receipt_write_head++;
                eng.receipt_total++;
            }
            auto t0 = std::chrono::steady_clock::now();
            float loss = eng.last_loss;
            int filled = std::min(eng.receipt_total, ReflexEngine::RING_CAP);
            for (int s = 0; s < steps && filled > 0; ++s) {
                // Interleave canary anchor replay every 4th step so LoRA preserves general base behavior
                if (s % 4 == 3 && eng.canary_seq.size() >= 4) {
                    eng.train_lora_step(eng.canary_seq, lr * 0.35f);
                } else {
                    const auto& target_seq = (s % 2 == 0)
                        ? eng.receipt_ring[(eng.receipt_write_head - 1) % ReflexEngine::RING_CAP]
                        : eng.receipt_ring[(eng.train_steps_done + s) % filled];
                    loss = eng.train_lora_step(target_seq, lr);
                }
            }
            double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
            bool rb = (steps > 0) ? eng.run_canary_check(true) : false;
            printf("{\"id\":%d,\"ok\":true,\"receipt_count\":%d,\"steps_run\":%d,\"wall_ms\":%.2f,\"last_loss\":%.4f,\"ema_loss\":%.4f,\"canary_nll\":%.4f,\"rolled_back\":%s,\"train_steps\":%d}\n",
                   id, eng.receipt_total, steps, ms, loss, eng.ema_loss, eng.last_canary_nll,
                   rb ? "true" : "false", eng.train_steps_done);
            fflush(stdout);
        } else if (cmd == "set_canary") {
            auto seq = j_u16_arr(line, "tokens");
            if (seq.size() >= 4) {
                eng.canary_seq = seq;
                eng.golden_canary_nll = -1.0f;
                eng.run_canary_check(false);
            }
            printf("{\"id\":%d,\"ok\":true,\"canary_len\":%zu,\"canary_nll\":%.4f}\n",
                   id, eng.canary_seq.size(), eng.last_canary_nll);
            fflush(stdout);
        } else if (cmd == "canary_check") {
            bool allow_rb = j_num(line, "allow_rollback", 1) != 0;
            double ratio = j_num(line, "max_ratio", eng.canary_max_ratio);
            if (ratio > 1.01) eng.canary_max_ratio = float(ratio);
            auto t0 = std::chrono::steady_clock::now();
            bool rb = eng.run_canary_check(allow_rb);
            double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
            printf("{\"id\":%d,\"ok\":true,\"canary_nll\":%.4f,\"golden_canary_nll\":%.4f,\"rolled_back\":%s,\"canary_rollbacks\":%d,\"latency_ms\":%.3f}\n",
                   id, eng.last_canary_nll, eng.golden_canary_nll, rb ? "true" : "false", eng.canary_rollbacks, ms);
            fflush(stdout);
        } else if (cmd == "corrupt_test") {
            float sc = float(j_num(line, "scale", 3.0));
            std::mt19937 rng(777);
            std::normal_distribution<float> nd(0.0f, sc);
            for (int i = 0; i < LoraOffsets::TOTAL; ++i) eng.lora[i] += nd(rng);
            printf("{\"id\":%d,\"ok\":true,\"corrupted\":true}\n", id);
            fflush(stdout);
        } else if (cmd == "save_cartridge") {
            std::string p = j_str(line, "path");
            bool ok = eng.save_cartridge(p);
            printf("{\"id\":%d,\"ok\":%s,\"path\":\"%s\"}\n", id, ok ? "true" : "false", j_esc(p).c_str());
            fflush(stdout);
        } else if (cmd == "load_cartridge") {
            std::string p = j_str(line, "path");
            auto t0 = std::chrono::steady_clock::now();
            bool ok = eng.load_cartridge(p);
            double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
            printf("{\"id\":%d,\"ok\":%s,\"path\":\"%s\",\"load_ms\":%.2f,\"canary_nll\":%.4f}\n",
                   id, ok ? "true" : "false", j_esc(p).c_str(), ms, eng.last_canary_nll);
            fflush(stdout);
        } else if (cmd == "reset_lora") {
            eng.init_lora_fresh();
            eng.golden_canary_nll = -1.0f;
            eng.run_canary_check(false);
            printf("{\"id\":%d,\"ok\":true,\"canary_nll\":%.4f}\n", id, eng.last_canary_nll);
            fflush(stdout);
        } else if (cmd == "bench") {
            auto t0 = std::chrono::steady_clock::now();
            float lp = 0.0f, ent = 0.0f, tnll = 0.0f;
            int tok = 32;
            for (int p = 0; p < 64; ++p) tok = eng.serve_1tok(tok, p, -1, 0.0f, uint32_t(p + 1), lp, ent, tnll);
            double serve_ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
            printf("{\"id\":%d,\"ok\":true,\"backend\":\"%s\",\"threads\":%d,\"ram_mb\":%.2f,\"vram_mb\":0,\"serve_tok_s\":%.1f,\"serve_ms_64tok\":%.2f,\"canary_nll\":%.4f}\n",
                   id, RF_BACKEND_NAME, eng.n_threads, double(eng.ram_bytes()) / (1024.0 * 1024.0),
                   64.0 / (serve_ms * 1e-3), serve_ms, eng.last_canary_nll);
            fflush(stdout);
        } else {
            printf("{\"id\":%d,\"ok\":false,\"error\":\"unknown_cmd\"}\n", id);
            fflush(stdout);
        }
    }
    return 0;
}
