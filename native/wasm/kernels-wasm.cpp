// irodori-web: the kernels for WebAssembly's 128-bit SIMD, in the shape of the AVX-512 set of irodori-cpu.
//
// A product's weight is packed by groups of eight output channels. f32: for each input value, the group's eight
// weights together. Q8: a Q8_0 block of the group (32 input values by eight channels) as int8 with the eight channels'
// scales, turned to float32 a group at a time before the rows run through it. int8: for each pair of input values the
// group's sixteen, which i32x4.dot_i16x8_s multiplies with the input's pair held as int16. A tile of a few output rows
// by a group's eight channels sums in registers. The input is copied once for each product, with zero rows for the
// taps of a convolution to read past its ends, with its snake applied and, for int8, rounded as the plain kernels
// round it: each row's integer sums are the plain kernels', converted with a multiply and an add rather than a fused one.

#include <wasm_simd128.h>

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstring>
#include <initializer_list>
#include <limits>
#include <memory>
#include <new>
#include <stdexcept>
#include <vector>

#include "gguf.h"
#include "kernels.h"
#include "numeric.h"
#include "parallel.h"

namespace irodori {

namespace {

#define INLINE inline __attribute__((always_inline))
// A job is a call of its own, never inlined into the loop that runs the jobs: V8 runs a function in its baseline tier
// until a call of it has run long enough, and moves to optimized code at its next call, which a loop running inside a
// single call, as the codec's products did on one thread, would wait seconds for.
#define JOB __attribute__((noinline))

constexpr int64_t kCols = 8;    // output channels of a group, two vectors
constexpr int kRowsF = 4;       // rows of a float32 tile
constexpr int kRowsI = 6;       // rows of an int8 tile
constexpr int64_t kChunk = 96;  // rows of a job, a multiple of both

int64_t groups_of(int64_t out) { return (out + kCols - 1) / kCols; }

/**
 * The product of `factors`, the values a buffer holds, or std::bad_alloc where their bytes, `unit` each, do not fit in
 * ptrdiff_t, 31 bits here: a product of a few GB, cast to the 32-bit size_t, wrapped to a small buffer that the rows
 * then ran past.
 */
size_t sized(std::initializer_list<int64_t> factors, size_t unit) {
    const uint64_t most = (uint64_t) std::numeric_limits<std::ptrdiff_t>::max() / unit;
    uint64_t n = 1;
    for (const int64_t f : factors) {
        if (f < 0 || (f > 0 && n > most / (uint64_t) f)) throw std::bad_alloc();
        n *= (uint64_t) f;
    }
    return (size_t) n;
}
int64_t pairs_of(int64_t in) { return (in + 1) / 2; }

INLINE v128_t splat(float f) { return wasm_f32x4_splat(f); }
INLINE v128_t add(v128_t a, v128_t b) { return wasm_f32x4_add(a, b); }
INLINE v128_t sub(v128_t a, v128_t b) { return wasm_f32x4_sub(a, b); }
INLINE v128_t mul(v128_t a, v128_t b) { return wasm_f32x4_mul(a, b); }

/** e^x, Cephes' expf: within 2 ulp; below -87.3 it is e^-87.3, above 88.3 e^88.3. */
INLINE v128_t exp_ps(v128_t x) {
    x = wasm_f32x4_min(wasm_f32x4_max(x, splat(-87.3f)), splat(88.3f));
    const v128_t fx = wasm_f32x4_floor(add(mul(x, splat(1.44269504088896341f)), splat(0.5f)));
    x = sub(x, mul(fx, splat(0.693359375f)));
    x = sub(x, mul(fx, splat(-2.12194440e-4f)));
    const v128_t z = mul(x, x);
    v128_t y = splat(1.9875691500e-4f);
    y = add(mul(y, x), splat(1.3981999507e-3f));
    y = add(mul(y, x), splat(8.3334519073e-3f));
    y = add(mul(y, x), splat(4.1665795894e-2f));
    y = add(mul(y, x), splat(1.6666665459e-1f));
    y = add(mul(y, x), splat(5.0000001201e-1f));
    y = add(add(mul(y, z), x), splat(1.0f));
    const v128_t n = wasm_i32x4_shl(wasm_i32x4_add(wasm_i32x4_trunc_sat_f32x4(fx), wasm_i32x4_splat(127)), 23);
    return mul(y, n);
}

/** sin^2 x, Cephes' sinf reduced by pi / 4 in three parts, which holds to a few ulp while |x| < 8192; at most 1. */
INLINE v128_t sin2_ps(v128_t x) {
    x = wasm_f32x4_abs(x);
    v128_t j = wasm_i32x4_trunc_sat_f32x4(mul(x, splat(1.27323954473516f)));
    j = wasm_v128_and(wasm_i32x4_add(j, wasm_i32x4_splat(1)), wasm_i32x4_splat(~1));
    const v128_t y = wasm_f32x4_convert_i32x4(j);
    const v128_t cosine = wasm_i32x4_eq(wasm_v128_and(j, wasm_i32x4_splat(2)), wasm_i32x4_splat(2));
    x = sub(x, mul(y, splat(0.78515625f)));
    x = sub(x, mul(y, splat(2.4187564849853515625e-4f)));
    x = sub(x, mul(y, splat(3.77489497744594108e-8f)));
    const v128_t z = mul(x, x);
    v128_t c = splat(2.443315711809948e-5f);
    c = add(mul(c, z), splat(-1.388731625493765e-3f));
    c = add(mul(c, z), splat(4.166664568298827e-2f));
    c = add(sub(mul(mul(c, z), z), mul(z, splat(0.5f))), splat(1.0f));
    v128_t s = splat(-1.9515295891e-4f);
    s = add(mul(s, z), splat(8.3321608736e-3f));
    s = add(mul(s, z), splat(-1.6666654611e-1f));
    s = add(mul(mul(s, z), x), x);
    const v128_t r = wasm_v128_bitselect(c, s, cosine);
    return wasm_f32x4_min(mul(r, r), splat(1.0f));
}

float sin2_scalar(float x) {
    const v128_t r = sin2_ps(splat(x));
    return wasm_f32x4_extract_lane(r, 0);
}

float exp_scalar(float x) { return wasm_f32x4_extract_lane(exp_ps(splat(x)), 0); }

INLINE float hsum(v128_t v) {
    return (wasm_f32x4_extract_lane(v, 0) + wasm_f32x4_extract_lane(v, 1)) +
           (wasm_f32x4_extract_lane(v, 2) + wasm_f32x4_extract_lane(v, 3));
}

INLINE float hmax(v128_t v) {
    return std::max(std::max(wasm_f32x4_extract_lane(v, 0), wasm_f32x4_extract_lane(v, 1)),
                    std::max(wasm_f32x4_extract_lane(v, 2), wasm_f32x4_extract_lane(v, 3)));
}

// ---- packing ----

void source_row(const Source & w, int64_t tap, int64_t o, float * row) {
    const int64_t at = (tap * w.out + o) * w.in;
    if (w.type == DType::F32) {
        std::copy(static_cast<const float *>(w.data) + at, static_cast<const float *>(w.data) + at + w.in, row);
    } else if (w.type == DType::F16) {
        const uint16_t * h = static_cast<const uint16_t *>(w.data) + at;
        for (int64_t i = 0; i < w.in; i++) row[i] = f16_to_f32(h[i]);
    } else if (w.type == DType::Q8_0) {
        const Q8Block * b = static_cast<const Q8Block *>(w.data) + at / kQ8Block;
        for (int64_t i = 0; i < w.in; i++) row[i] = f16_to_f32(b[i / kQ8Block].d) * b[i / kQ8Block].q[i % kQ8Block];
    } else {
        throw std::logic_error("the WebAssembly kernels read F32, F16 and Q8_0 weights");
    }
}

/** fn(r) for each of the weight's rows (an output channel of a tap), on the threads. */
template <typename F> void each_row(const Source & w, F && fn) {
    const int64_t rows = w.k * w.out, chunk = 16;
    parallel_for((rows + chunk - 1) / chunk, [&](int64_t c) {
        for (int64_t r = c * chunk; r < std::min(rows, c * chunk + chunk); r++) fn(r);
    });
}

// The weight is always copied, never read in place, so that the file's bytes can be freed once it is packed.
void pack(const Source & w, Format format, Packed & p) {
    p.format = format;
    p.in = w.in;
    p.out = w.out;
    p.k = w.k;
    p.store.clear();
    p.scales.clear();
    p.sums.clear();
    const int64_t groups = groups_of(w.out);
    if (format == Format::F32) {
        p.store.assign(sized({w.k, groups, w.in, kCols, (int64_t) sizeof(float)}, 1), 0);
        float * dst = reinterpret_cast<float *>(p.store.data());
        each_row(w, [&](int64_t r) {
            const int64_t tap = r / w.out, o = r % w.out;
            std::vector<float> row((size_t) w.in);
            source_row(w, tap, o, row.data());
            float * d = dst + (tap * groups + o / kCols) * w.in * kCols + o % kCols;
            for (int64_t i = 0; i < w.in; i++) d[i * kCols] = row[(size_t) i];
        });
    } else if (format == Format::Q8) {
        if (w.type != DType::Q8_0 || w.in % kQ8Block != 0) throw std::logic_error("a Q8 weight is packed from Q8_0 rows of whole blocks");
        const int64_t blocks = w.in / kQ8Block;
        p.store.assign(sized({w.k, groups, blocks, kQ8Block, kCols}, 1), 0);
        p.scales.assign(sized({w.k, groups, blocks, kCols}, sizeof(float)), 0.0f);
        int8_t * dst = reinterpret_cast<int8_t *>(p.store.data());
        const Q8Block * src = static_cast<const Q8Block *>(w.data);
        each_row(w, [&](int64_t r) {
            const int64_t tap = r / w.out, o = r % w.out, g = o / kCols, c = o % kCols;
            const Q8Block * row = src + r * blocks;
            for (int64_t b = 0; b < blocks; b++) {
                const int64_t at = (tap * groups + g) * blocks + b;
                p.scales[(size_t) (at * kCols + c)] = f16_to_f32(row[b].d);
                for (int64_t i = 0; i < kQ8Block; i++) dst[(at * kQ8Block + i) * kCols + c] = row[b].q[i];
            }
        });
    } else if (format == Format::Int8) {
        const int64_t pairs = pairs_of(w.in);
        p.store.assign(sized({w.k, groups, pairs, 2, kCols}, 1), 0);
        p.scales.assign(sized({w.k, groups, kCols}, sizeof(float)), 0.0f);
        int8_t * dst = reinterpret_cast<int8_t *>(p.store.data());
        each_row(w, [&](int64_t r) {
            const int64_t tap = r / w.out, o = r % w.out, g = o / kCols, c = o % kCols;
            std::vector<float> row((size_t) w.in);
            std::vector<int8_t> q((size_t) w.in);
            source_row(w, tap, o, row.data());
            p.scales[(size_t) (tap * groups * kCols + o)] = quantize(row.data(), w.in, q.data());
            int8_t * d = dst + (tap * groups + g) * pairs * 2 * kCols + c * 2;
            for (int64_t i = 0; i < w.in; i++) d[(i / 2) * 2 * kCols + i % 2] = q[(size_t) i];
        });
    } else {
        throw std::logic_error("the WebAssembly kernels pack f32, Q8 and int8 weights");
    }
    p.values = p.store.data();
}

// ---- the input ----

/** The rows a product reads: float32 rows of `width` values, or int8 values held as int16 with a scale for each row. */
struct Input {
    const float * f = nullptr;
    const int16_t * q = nullptr;
    const float * s = nullptr;
    int64_t width = 0;
};

struct Buffers {
    std::vector<float> f;
    std::vector<int16_t> q;
    std::vector<float> s;
};

thread_local Buffers t_buffers;

/** One row of x, or of its snake, into dst. */
JOB void snake_row(const float * x, int64_t n, const Snake * s, float * dst) {
    if (!s) {
        if (dst != x) std::memcpy(dst, x, (size_t) n * sizeof(float));
        return;
    }
    int64_t i = 0;
    for (; i + 4 <= n; i += 4) {
        const v128_t v = wasm_v128_load(x + i);
        const v128_t a = wasm_v128_load(s->alpha + i), inv = wasm_v128_load(s->inv_alpha + i);
        wasm_v128_store(dst + i, add(v, mul(sin2_ps(mul(v, a)), inv)));
    }
    for (; i < n; i++) dst[i] = x[i] + sin2_scalar(x[i] * s->alpha[i]) * s->inv_alpha[i];
}

/** q = round(v * 127 / max |v|), ties to even, as quantize() rounds; the row's scale. */
JOB float quantize_row(const float * v, int64_t n, int16_t * q, int64_t width) {
    v128_t most4 = wasm_f32x4_splat(0.0f);
    int64_t i = 0;
    for (; i + 4 <= n; i += 4) most4 = wasm_f32x4_max(most4, wasm_f32x4_abs(wasm_v128_load(v + i)));
    float most = hmax(most4);
    for (; i < n; i++) most = std::fmax(most, std::fabs(v[i]));
    const float inverse = most > 0 ? 127.0f / most : 0.0f;
    const v128_t inv = splat(inverse);
    i = 0;
    for (; i + 8 <= n; i += 8) {
        const v128_t a = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_nearest(mul(wasm_v128_load(v + i), inv)));
        const v128_t b = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_nearest(mul(wasm_v128_load(v + i + 4), inv)));
        wasm_v128_store(q + i, wasm_i16x8_narrow_i32x4(a, b));
    }
    for (; i < n; i++) q[i] = (int16_t) std::nearbyint(v[i] * inverse);
    for (; i < width; i++) q[i] = 0;
    return most / 127.0f;
}

/**
 * The input of a product with weight w: rows [before, before + t) hold x, or its snake, and `before` rows ahead and
 * `after` rows behind them zeros.
 */
Input prepare(const Packed & w, const float * x, int64_t t, const Snake * s, int64_t before, int64_t after) {
    Buffers & b = t_buffers;
    const int64_t rows = before + t + after, in = w.in, chunk = 32;
    Input input;
    if (w.format == Format::Int8) {
        const int64_t width = pairs_of(in) * 2;
        b.q.resize(sized({rows, width}, sizeof(int16_t)));
        b.s.resize(sized({rows}, sizeof(float)));
        std::fill(b.q.begin(), b.q.begin() + before * width, 0);
        std::fill(b.q.begin() + (before + t) * width, b.q.end(), 0);
        std::fill(b.s.begin(), b.s.begin() + before, 0.0f);
        std::fill(b.s.begin() + before + t, b.s.end(), 0.0f);
        int16_t * q = b.q.data();
        float * scales = b.s.data();
        parallel_for((t + chunk - 1) / chunk, [&](int64_t c) {
            std::vector<float> row((size_t) in);
            for (int64_t r = c * chunk; r < std::min(t, c * chunk + chunk); r++) {
                const float * v = x + r * in;
                if (s) {
                    snake_row(v, in, s, row.data());
                    v = row.data();
                }
                scales[before + r] = quantize_row(v, in, q + (before + r) * width, width);
            }
        });
        input.q = b.q.data();
        input.s = b.s.data();
        input.width = width;
        return input;
    }
    input.width = in;
    if (!s && before == 0 && after == 0) {
        input.f = x;
        return input;
    }
    b.f.resize(sized({rows, in}, sizeof(float)));
    std::fill(b.f.begin(), b.f.begin() + before * in, 0.0f);
    std::fill(b.f.begin() + (before + t) * in, b.f.end(), 0.0f);
    float * f = b.f.data();
    parallel_for((t + chunk - 1) / chunk, [&](int64_t c) {
        for (int64_t r = c * chunk; r < std::min(t, c * chunk + chunk); r++) snake_row(x + r * in, in, s, f + (before + r) * in);
    });
    input.f = b.f.data();
    return input;
}

// ---- products ----

/** One tap's contribution: output row r reads input row first + r. */
struct Term {
    int64_t tap, first;
};

/** y rows r (at y + r * y_stride) = bias + the terms' products, or, accumulating, y + (bias + the terms' products). */
struct Product {
    const Packed * w;
    Input in;
    std::vector<Term> terms;
    int64_t rows;
    float * y;
    int64_t y_stride;
    const float * bias;
    bool accumulate;
};

struct Job {
    int product;
    int64_t g0, g1, r0, r1;
};

/** acc[r] += x[r][i] w[i][0..8) over i < n: x's rows `xs` apart, w's rows `ws` apart. */
template <int R>
INLINE void tile_f32(const float * x, int64_t xs, const float * w, int64_t ws, int64_t n, v128_t (&acc)[R][2]) {
    const float * xr[R];
    for (int r = 0; r < R; r++) xr[r] = x + r * xs;
    for (int64_t i = 0; i < n; i++) {
        const v128_t w0 = wasm_v128_load(w + i * ws), w1 = wasm_v128_load(w + i * ws + 4);
#pragma clang loop unroll(full)
        for (int r = 0; r < R; r++) {
            const v128_t v = wasm_v128_load32_splat(xr[r] + i);
            acc[r][0] = add(acc[r][0], mul(v, w0));
            acc[r][1] = add(acc[r][1], mul(v, w1));
        }
    }
}

/** acc[r] += x[r][2i, 2i + 1] . w[i][c][0, 1] for each channel c, over pairs i < n, as integers. */
template <int R>
INLINE void tile_i8(const int16_t * x, int64_t xs, const int8_t * w, int64_t n, v128_t (&acc)[R][2]) {
    const int16_t * xr[R];
    for (int r = 0; r < R; r++) xr[r] = x + r * xs;
    for (int64_t i = 0; i < n; i++) {
        const v128_t w0 = wasm_i16x8_load8x8(w + i * 16), w1 = wasm_i16x8_load8x8(w + i * 16 + 8);
#pragma clang loop unroll(full)
        for (int r = 0; r < R; r++) {
            const v128_t v = wasm_v128_load32_splat(xr[r] + 2 * i);
            acc[r][0] = wasm_i32x4_add(acc[r][0], wasm_i32x4_dot_i16x8(w0, v));
            acc[r][1] = wasm_i32x4_add(acc[r][1], wasm_i32x4_dot_i16x8(w1, v));
        }
    }
}

/** The bias of group g's channels, zeros past the last channel. */
INLINE void group_bias(const Product & p, int64_t g, float (&b)[kCols]) {
    const int64_t n = std::min<int64_t>(kCols, p.w->out - g * kCols);
    for (int64_t c = 0; c < kCols; c++) b[c] = p.bias && c < n ? p.bias[g * kCols + c] : 0.0f;
}

INLINE void store_group(const Product & p, int64_t g, int64_t r, const float (&v)[kCols]) {
    const int64_t n = std::min<int64_t>(kCols, p.w->out - g * kCols);
    float * y = p.y + r * p.y_stride + g * kCols;
    if (p.accumulate) {
        for (int64_t c = 0; c < n; c++) y[c] += v[c];
    } else {
        for (int64_t c = 0; c < n; c++) y[c] = v[c];
    }
}

template <int R>
JOB void rows_f32(const Product & p, const float * const * ws, int64_t g, int64_t r) {
    v128_t acc[R][2];
    for (int i = 0; i < R; i++) acc[i][0] = acc[i][1] = wasm_f32x4_splat(0.0f);
    for (size_t t = 0; t < p.terms.size(); t++) {
        tile_f32<R>(p.in.f + (p.terms[t].first + r) * p.in.width, p.in.width, ws[t], kCols, p.w->in, acc);
    }
    float b[kCols];
    group_bias(p, g, b);
    const v128_t b0 = wasm_v128_load(b), b1 = wasm_v128_load(b + 4);
    for (int i = 0; i < R; i++) {
        float v[kCols];
        wasm_v128_store(v, add(b0, acc[i][0]));
        wasm_v128_store(v + 4, add(b1, acc[i][1]));
        store_group(p, g, r + i, v);
    }
}

template <int R>
JOB void rows_i8(const Product & p, int64_t g, int64_t r) {
    const Packed & w = *p.w;
    const int64_t groups = groups_of(w.out), pairs = pairs_of(w.in);
    float b[kCols];
    group_bias(p, g, b);
    v128_t f[R][2];
    for (int i = 0; i < R; i++) {
        f[i][0] = wasm_v128_load(b);
        f[i][1] = wasm_v128_load(b + 4);
    }
    for (const Term & t : p.terms) {
        v128_t acc[R][2];
        for (int i = 0; i < R; i++) acc[i][0] = acc[i][1] = wasm_i32x4_splat(0);
        const int8_t * wt = static_cast<const int8_t *>(w.values) + (t.tap * groups + g) * pairs * 2 * kCols;
        tile_i8<R>(p.in.q + (t.first + r) * p.in.width, p.in.width, wt, pairs, acc);
        const float * sw = w.scales.data() + (t.tap * groups + g) * kCols;
        const v128_t s0 = wasm_v128_load(sw), s1 = wasm_v128_load(sw + 4);
        for (int i = 0; i < R; i++) {
            const v128_t sx = wasm_v128_load32_splat(p.in.s + t.first + r + i);
            f[i][0] = add(f[i][0], mul(wasm_f32x4_convert_i32x4(acc[i][0]), mul(s0, sx)));
            f[i][1] = add(f[i][1], mul(wasm_f32x4_convert_i32x4(acc[i][1]), mul(s1, sx)));
        }
    }
    for (int i = 0; i < R; i++) {
        float v[kCols];
        wasm_v128_store(v, f[i][0]);
        wasm_v128_store(v + 4, f[i][1]);
        store_group(p, g, r + i, v);
    }
}

thread_local std::vector<float> t_slab;

JOB void run_job(const Product & p, const Job & j) {
    const Packed & w = *p.w;
    const int64_t groups = groups_of(w.out);
    if (w.format == Format::Int8) {
        for (int64_t g = j.g0; g < j.g1; g++) {
            int64_t r = j.r0;
            for (; r + kRowsI <= j.r1; r += kRowsI) rows_i8<kRowsI>(p, g, r);
            switch (j.r1 - r) {
                case 5: rows_i8<5>(p, g, r); break;
                case 4: rows_i8<4>(p, g, r); break;
                case 3: rows_i8<3>(p, g, r); break;
                case 2: rows_i8<2>(p, g, r); break;
                case 1: rows_i8<1>(p, g, r); break;
            }
        }
        return;
    }
    const size_t n_terms = p.terms.size();
    std::vector<const float *> ws(n_terms);
    for (int64_t g = j.g0; g < j.g1; g++) {
        if (w.format == Format::F32) {
            for (size_t t = 0; t < n_terms; t++) {
                ws[t] = static_cast<const float *>(w.values) + (p.terms[t].tap * groups + g) * w.in * kCols;
            }
        } else {
            // Q8: the group's blocks of each term's tap, as float32.
            const int64_t blocks = w.in / kQ8Block;
            t_slab.resize(sized({(int64_t) n_terms, w.in, kCols}, sizeof(float)));
            for (size_t t = 0; t < n_terms; t++) {
                float * slab = t_slab.data() + t * (size_t) (w.in * kCols);
                ws[t] = slab;
                for (int64_t b = 0; b < blocks; b++) {
                    const int64_t at = (p.terms[t].tap * groups + g) * blocks + b;
                    const int8_t * q = static_cast<const int8_t *>(w.values) + at * kQ8Block * kCols;
                    const v128_t s0 = wasm_v128_load(w.scales.data() + at * kCols), s1 = wasm_v128_load(w.scales.data() + at * kCols + 4);
                    for (int64_t i = 0; i < kQ8Block; i++) {
                        const v128_t h = wasm_i16x8_load8x8(q + i * kCols);
                        const v128_t lo = wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(h));
                        const v128_t hi = wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(h));
                        wasm_v128_store(slab + (b * kQ8Block + i) * kCols, mul(lo, s0));
                        wasm_v128_store(slab + (b * kQ8Block + i) * kCols + 4, mul(hi, s1));
                    }
                }
            }
        }
        int64_t r = j.r0;
        for (; r + kRowsF <= j.r1; r += kRowsF) rows_f32<kRowsF>(p, ws.data(), g, r);
        switch (j.r1 - r) {
            case 3: rows_f32<3>(p, ws.data(), g, r); break;
            case 2: rows_f32<2>(p, ws.data(), g, r); break;
            case 1: rows_f32<1>(p, ws.data(), g, r); break;
        }
    }
}

/** The products' rows and groups split into jobs, a few for each thread, and run. */
void run(const std::vector<Product> & ps) {
    std::vector<Job> jobs;
    int64_t row_chunks = 0;
    for (const Product & p : ps) row_chunks += (p.rows + kChunk - 1) / kChunk;
    const int64_t want = 4 * (int64_t) threads();
    for (size_t i = 0; i < ps.size(); i++) {
        const Product & p = ps[i];
        const int64_t groups = groups_of(p.w->out);
        const int64_t splits = std::min<int64_t>(groups, std::max<int64_t>(1, (want + row_chunks - 1) / std::max<int64_t>(row_chunks, 1)));
        const int64_t per = (groups + splits - 1) / splits;
        for (int64_t r = 0; r < p.rows; r += kChunk) {
            for (int64_t g = 0; g < groups; g += per) {
                jobs.push_back({(int) i, g, std::min(groups, g + per), r, std::min(p.rows, r + kChunk)});
            }
        }
    }
    parallel_for((int64_t) jobs.size(), [&](int64_t j) { run_job(ps[(size_t) jobs[(size_t) j].product], jobs[(size_t) j]); });
}

void check(const Packed & w) {
    if (w.format != Format::F32 && w.format != Format::Q8 && w.format != Format::Int8) {
        throw std::logic_error("the WebAssembly kernels multiply f32, Q8 and int8 weights");
    }
}

void convolve(const float * x, int64_t t, const Snake * s, const Packed & w, const float * bias, int64_t dilation, float * y,
              bool accumulate) {
    check(w);
    const int64_t pad = (w.k - 1) * dilation / 2, after = (w.k - 1) * dilation - pad;
    Product p{&w, prepare(w, x, t, s, pad, after), {}, t, y, w.out, bias, accumulate};
    for (int64_t tap = 0; tap < w.k; tap++) p.terms.push_back({tap, tap * dilation});
    run({p});
}

// Output n = f s + tap - s / 2 of input frame f: with q = n + s / 2 = m s + p, the phase p's outputs take tap p of
// frame m and tap p + s of frame m - 1, two terms over the input with a zero row at each end.
void convolve_transposed(const float * x, int64_t t, const Snake * s, const Packed & w, const float * bias, int64_t stride,
                         float * y) {
    check(w);
    if (w.k != 2 * stride) throw std::logic_error("a transposed convolution's width is twice its stride");
    const int64_t pad = stride / 2;
    const Input in = prepare(w, x, t, s, 1, 1);
    std::vector<Product> ps;
    for (int64_t p = 0; p < stride; p++) {
        const int64_t m0 = p >= pad ? 0 : 1, m1 = (t * stride + pad - 1 - p) / stride;
        if (m1 < m0) continue;
        ps.push_back({&w, in, {{p, 1 + m0}, {p + stride, m0}}, m1 - m0 + 1, y + (m0 * stride + p - pad) * w.out, stride * w.out, bias, false});
    }
    run(ps);
}

void conv1d(const float * x, int64_t t, const Packed & w, const float * bias, int64_t dilation, float * y) {
    convolve(x, t, nullptr, w, bias, dilation, y, false);
}

void conv_transpose(const float * x, int64_t t, const Packed & w, const float * bias, int64_t stride, float * y) {
    convolve_transposed(x, t, nullptr, w, bias, stride, y);
}

void snake(const float * x, float * y, int64_t t, int64_t c, const float * alpha, const float * inv_alpha) {
    const Snake s{alpha, inv_alpha};
    const int64_t chunk = std::max<int64_t>(1, 16384 / std::max<int64_t>(c, 1));
    parallel_for((t + chunk - 1) / chunk, [&](int64_t k) {
        // Value by value, so y may be x.
        for (int64_t r = k * chunk; r < std::min(t, k * chunk + chunk); r++) snake_row(x + r * c, c, &s, y + r * c);
    });
}

void snake_conv1d(const float * x, int64_t t, const Snake & s, float *, const Packed & w, const float * bias, int64_t dilation,
                  float * y) {
    convolve(x, t, &s, w, bias, dilation, y, false);
}

void snake_conv_transpose(const float * x, int64_t t, const Snake & s, float *, const Packed & w, const float * bias,
                          int64_t stride, float * y) {
    convolve_transposed(x, t, &s, w, bias, stride, y);
}

// Each unit's second product adds its sums to x as snake_conv1d's output would be added: x + (bias + sums).
void residual_units(float * x, int64_t t, const ResidualUnit * us, int n, float *) {
    for (int j = 0; j < n; j++) {
        const ResidualUnit & u = us[j];
        if (u.conv2->out != u.conv1->in || u.conv2->k != 1) throw std::logic_error("a residual unit's second product is a linear layer back to its channels");
        std::unique_ptr<float[]> h(new float[sized({t, u.conv1->out}, sizeof(float))]);
        convolve(x, t, &u.snake1, *u.conv1, u.bias1, u.dilation, h.get(), false);
        convolve(h.get(), t, &u.snake2, *u.conv2, u.bias2, 1, x, true);
    }
}

// ---- attention ----

thread_local std::vector<float> t_keys, t_scores;

template <int R>
JOB void attend(const float * q, int64_t r0, const float * kt, int64_t nk, const float * v, int64_t n_kv, int64_t width, int64_t h,
            int64_t head_dim, float scale, float * y, float * s) {
    const v128_t sc = splat(scale);
    for (int64_t jg = 0; jg < nk / kCols; jg++) {
        v128_t acc[R][2];
        for (int i = 0; i < R; i++) acc[i][0] = acc[i][1] = splat(0.0f);
        tile_f32<R>(q + r0 * width + h * head_dim, width, kt + jg * kCols, nk, head_dim, acc);
        for (int i = 0; i < R; i++) {
            wasm_v128_store(s + i * nk + jg * kCols, mul(acc[i][0], sc));
            wasm_v128_store(s + i * nk + jg * kCols + 4, mul(acc[i][1], sc));
        }
    }
    float inv[R];
    for (int i = 0; i < R; i++) {
        float * row = s + i * nk;
        float most = -INFINITY;
        for (int64_t j = 0; j < n_kv; j++) most = std::max(most, row[j]);
        const v128_t m = splat(most);
        v128_t sum4 = splat(0.0f);
        int64_t j = 0;
        for (; j + 4 <= n_kv; j += 4) {
            const v128_t e = exp_ps(sub(wasm_v128_load(row + j), m));
            wasm_v128_store(row + j, e);
            sum4 = add(sum4, e);
        }
        float sum = hsum(sum4);
        for (; j < n_kv; j++) sum += (row[j] = exp_scalar(row[j] - most));
        for (; j < nk; j++) row[j] = 0;
        inv[i] = 1.0f / sum;
    }
    for (int64_t eg = 0; eg < head_dim / kCols; eg++) {
        v128_t acc[R][2];
        for (int i = 0; i < R; i++) acc[i][0] = acc[i][1] = splat(0.0f);
        tile_f32<R>(s, nk, v + h * head_dim + eg * kCols, width, n_kv, acc);
        for (int i = 0; i < R; i++) {
            float * yr = y + (r0 + i) * width + h * head_dim + eg * kCols;
            wasm_v128_store(yr, mul(acc[i][0], splat(inv[i])));
            wasm_v128_store(yr + 4, mul(acc[i][1], splat(inv[i])));
        }
    }
}

void plain_attention(const float * q, int64_t n_q, const float * k, const float * v, int64_t n_kv, int64_t heads,
                     int64_t head_dim, float scale, float * y) {
    plain_kernels().attention(q, n_q, k, v, n_kv, heads, head_dim, scale, y);
}

void attention(const float * q, int64_t n_q, const float * k, const float * v, int64_t n_kv, int64_t heads, int64_t head_dim,
               float scale, float * y) {
    if (head_dim % kCols != 0 || n_kv == 0) {
        plain_attention(q, n_q, k, v, n_kv, heads, head_dim, scale, y);
        return;
    }
    const int64_t width = heads * head_dim, nk = (n_kv + kCols - 1) / kCols * kCols;
    // Each head's keys transposed, [head_dim, nk], so that a tile sums a query against eight keys at once.
    std::vector<float> & kt = t_keys;
    kt.resize(sized({heads, head_dim, nk}, sizeof(float)));
    parallel_for(heads, [&](int64_t h) {
        float * d = kt.data() + h * head_dim * nk;
        for (int64_t e = 0; e < head_dim; e++) {
            float * de = d + e * nk;
            for (int64_t j = 0; j < n_kv; j++) de[j] = k[j * width + h * head_dim + e];
            for (int64_t j = n_kv; j < nk; j++) de[j] = 0;
        }
    });
    const int64_t blocks = (n_q + kRowsF - 1) / kRowsF;
    const float * keys = kt.data();
    parallel_for(heads * blocks, [&](int64_t job) {
        const int64_t h = job / blocks, r0 = (job % blocks) * kRowsF, n = std::min<int64_t>(kRowsF, n_q - r0);
        std::vector<float> & s = t_scores;
        s.resize(sized({kRowsF, nk}, sizeof(float)));
        const float * kh = keys + h * head_dim * nk;
        switch (n) {
            case 4: attend<4>(q, r0, kh, nk, v, n_kv, width, h, head_dim, scale, y, s.data()); break;
            case 3: attend<3>(q, r0, kh, nk, v, n_kv, width, h, head_dim, scale, y, s.data()); break;
            case 2: attend<2>(q, r0, kh, nk, v, n_kv, width, h, head_dim, scale, y, s.data()); break;
            case 1: attend<1>(q, r0, kh, nk, v, n_kv, width, h, head_dim, scale, y, s.data()); break;
        }
    });
}

// ---- elementwise ----

template <typename F> void elementwise(int64_t n, F && fn) {
    const int64_t chunk = 16384;
    if (n <= chunk) {
        fn(0, n);
        return;
    }
    parallel_for((n + chunk - 1) / chunk, [&](int64_t c) { fn(c * chunk, std::min(n, c * chunk + chunk)); });
}

void swiglu(float * a, const float * b, int64_t n) {
    elementwise(n, [&](int64_t i0, int64_t i1) {
        int64_t i = i0;
        for (; i + 4 <= i1; i += 4) {
            const v128_t x = wasm_v128_load(a + i);
            const v128_t e = exp_ps(wasm_f32x4_neg(x));
            wasm_v128_store(a + i, mul(wasm_f32x4_div(x, add(splat(1.0f), e)), wasm_v128_load(b + i)));
        }
        for (; i < i1; i++) a[i] = a[i] / (1.0f + exp_scalar(-a[i])) * b[i];
    });
}

void sigmoid_gate(float * y, const float * g, int64_t n) {
    elementwise(n, [&](int64_t i0, int64_t i1) {
        int64_t i = i0;
        for (; i + 4 <= i1; i += 4) {
            const v128_t e = exp_ps(wasm_f32x4_neg(wasm_v128_load(g + i)));
            wasm_v128_store(y + i, mul(wasm_v128_load(y + i), wasm_f32x4_div(splat(1.0f), add(splat(1.0f), e))));
        }
        for (; i < i1; i++) y[i] *= 1.0f / (1.0f + exp_scalar(-g[i]));
    });
}

}  // namespace

const Kernels & wasm_kernels() {
    static const Kernels k{"wasm-simd128", Precision::F32, pack, conv1d, conv_transpose, snake, snake_conv1d,
                           snake_conv_transpose, residual_units, attention, swiglu, sigmoid_gate};
    return k;
}

}  // namespace irodori
