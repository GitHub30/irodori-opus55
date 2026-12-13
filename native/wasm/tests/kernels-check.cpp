// irodori-web: irodori-cpu's tests/kernels-check.cpp for the WebAssembly kernels, which it checks against the plain ones,
// at f32 and int8 and from every weight type: random weights and inputs through a linear layer, a dilated convolution
// and a transposed one, and the attention and the activations. int8 converts each row's integer sums, the plain kernels'
// own, with a multiply and an add rather than a fused one, so it is held to an SNR bound as float32 is. The codec's
// residual units must give their parts' values to the bit in the same set.
//
// usage: node kernels-check.js

#include <cmath>
#include <cstdio>
#include <random>
#include <string>
#include <vector>

#include "kernels.h"
#include "numeric.h"

using namespace irodori;

namespace {

double snr(const std::vector<float> & a, const std::vector<float> & b) {
    double signal = 0, noise = 0;
    for (size_t i = 0; i < a.size(); i++) {
        signal += (double) b[i] * b[i];
        noise += (double) (a[i] - b[i]) * (a[i] - b[i]);
    }
    return noise == 0 ? INFINITY : 10 * std::log10(signal / noise);
}

/** A weight of `type` with values of about unit size, ne = [in, out, k], and the storage that holds it. */
struct Weight {
    std::vector<float> f32;
    std::vector<uint16_t> f16;
    std::vector<Q8Block> q8;
    Source source;
};

Weight weight(DType type, int64_t in, int64_t out, int64_t k, std::mt19937 & g) {
    std::normal_distribution<float> d(0.0f, 1.0f / std::sqrt((float) (in * k)));
    Weight w;
    w.f32.resize((size_t) (in * out * k));
    for (float & v : w.f32) v = d(g);
    w.source = {type, w.f32.data(), in, out, k};
    if (type == DType::F16) {
        for (float v : w.f32) w.f16.push_back(f16_bits(v));
        w.source.data = w.f16.data();
    } else if (type == DType::Q8_0) {
        for (size_t at = 0; at < w.f32.size(); at += kQ8Block) {
            Q8Block b;
            const float scale = quantize(&w.f32[at], kQ8Block, b.q);
            b.d = f16_bits(scale);
            w.q8.push_back(b);
        }
        w.source.data = w.q8.data();
    }
    return w;
}

}  // namespace

int main() {
    const char * why = nullptr;
    bool ok = true;
    std::mt19937 g(7);
    std::normal_distribution<float> unit(0.0f, 1.0f);
    for (Precision p : {Precision::F32, Precision::Int8}) {
        Kernels fast;
        try {
            fast = select_kernels(p, &why);
        } catch (const std::exception & e) {
            std::printf("%s: %s\n", precision_name(p), e.what());
            continue;
        }
        if (std::string(fast.name) == "plain") {
            std::printf("%s: the plain kernels are the fastest here; nothing to compare\n", precision_name(p));
            continue;
        }
        const Kernels & plain = plain_kernels();
        for (DType type : {DType::F32, DType::F16, DType::Q8_0}) {
            // in 96 and 1280 are whole blocks; 70 is not, as the speaker encoder's 1996 is not.
            struct Shape {
                const char * name;
                int64_t in, out, k, dilation, stride, t;
            };
            for (const Shape & s : {Shape{"linear", 1280, 200, 1, 1, 0, 37}, Shape{"linear", 70, 33, 1, 1, 0, 13}, Shape{"conv k7 d3", 96, 64, 7, 3, 0, 50},
                                    Shape{"transposed s4", 96, 48, 8, 0, 4, 21}}) {
                if (type == DType::Q8_0 && (s.in * s.out * s.k) % kQ8Block != 0) continue;
                if (type == DType::Q8_0 && s.in % kQ8Block != 0) continue;
                Weight w = weight(type, s.in, s.out, s.k, g);
                const Format f = format_for(p, type, "weight");
                Packed a, b;
                fast.pack(w.source, f, a);
                plain.pack(w.source, f, b);
                std::vector<float> x((size_t) (s.t * s.in)), bias((size_t) s.out);
                for (float & v : x) v = unit(g);
                for (float & v : bias) v = 0.1f * unit(g);
                const int64_t rows = s.stride ? s.t * s.stride : s.t;
                std::vector<float> ya((size_t) (rows * s.out)), yb(ya.size());
                if (s.stride) {
                    fast.conv_transpose(x.data(), s.t, a, bias.data(), s.stride, ya.data());
                    plain.conv_transpose(x.data(), s.t, b, bias.data(), s.stride, yb.data());
                } else {
                    fast.conv1d(x.data(), s.t, a, bias.data(), s.dilation, ya.data());
                    plain.conv1d(x.data(), s.t, b, bias.data(), s.dilation, yb.data());
                }
                const double d = snr(ya, yb);
                // The summation order alone leaves float32 sums of a thousand products about 120 dB apart; int8's blocks
                // add in the same order in both, but a transposed convolution's taps do not.
                const double bound = 100;
                const bool pass = d >= bound;
                ok = ok && pass;
                std::printf("%-5s from %-4s %-14s %s SNR %s\n", precision_name(p), type == DType::F32 ? "F32" : type == DType::F16 ? "F16" : "Q8_0", s.name,
                            pass ? "ok    " : "FAILED", std::isinf(d) ? "equal" : (std::to_string(d) + " dB").c_str());
            }

            // Two units on 250 rows, which the fused units take in chunks of 96, the last one short, the second's input
            // rounded as the first writes its sums.
            const int64_t t = 250, c = 96;
            const Format f = format_for(p, type, "weight");
            std::vector<Weight> ws;
            std::vector<Packed> packed(4);
            std::vector<std::vector<float>> params;
            for (int i = 0; i < 4; i++) {
                ws.push_back(weight(type, c, c, i % 2 ? 1 : 7, g));
                fast.pack(ws.back().source, f, packed[(size_t) i]);
            }
            // alpha, inv_alpha and the bias of each of the four snakes and convolutions.
            for (int i = 0; i < 4; i++) {
                std::vector<float> alpha((size_t) c), inv((size_t) c), bias((size_t) c);
                for (int64_t k = 0; k < c; k++) {
                    alpha[(size_t) k] = 0.5f + std::fabs(unit(g));
                    inv[(size_t) k] = 1.0f / alpha[(size_t) k];
                    bias[(size_t) k] = 0.1f * unit(g);
                }
                params.push_back(alpha);
                params.push_back(inv);
                params.push_back(bias);
            }
            auto snake_of = [&](int i) { return Snake{params[(size_t) (3 * i)].data(), params[(size_t) (3 * i + 1)].data()}; };
            auto bias_of = [&](int i) { return params[(size_t) (3 * i + 2)].data(); };
            const ResidualUnit units[2] = {{snake_of(0), &packed[0], bias_of(0), 3, snake_of(1), &packed[1], bias_of(1)},
                                           {snake_of(2), &packed[2], bias_of(2), 9, snake_of(3), &packed[3], bias_of(3)}};
            std::vector<float> x((size_t) (t * c));
            for (float & v : x) v = unit(g);
            std::vector<float> fused = x, parts = x, work(x.size()), h(x.size()), y(x.size());
            fast.residual_units(fused.data(), t, units, 2, work.data());
            for (const ResidualUnit & u : units) {
                fast.snake_conv1d(parts.data(), t, u.snake1, work.data(), *u.conv1, u.bias1, u.dilation, h.data());
                fast.snake_conv1d(h.data(), t, u.snake2, h.data(), *u.conv2, u.bias2, 1, y.data());
                for (size_t i = 0; i < parts.size(); i++) parts[i] += y[i];
            }
            const bool same = fused == parts;
            ok = ok && same;
            std::printf("%-5s from %-4s %-14s %s\n", precision_name(p), type == DType::F32 ? "F32" : type == DType::F16 ? "F16" : "Q8_0", "residual units",
                        same ? "ok     equal to their parts" : "FAILED not equal to their parts");
        }
    }
    {
        const Kernels fast = select_kernels(Precision::F32), & plain = plain_kernels();
        struct A {
            int64_t n_q, n_kv, heads, head_dim;
        };
        for (const A & a : {A{37, 53, 3, 64}, A{5, 3, 2, 8}, A{70, 129, 4, 32}, A{9, 11, 2, 12}}) {
            std::vector<float> q((size_t) (a.n_q * a.heads * a.head_dim)), k((size_t) (a.n_kv * a.heads * a.head_dim)), v(k.size());
            for (float & x : q) x = unit(g);
            for (float & x : k) x = unit(g);
            for (float & x : v) x = unit(g);
            std::vector<float> ya(q.size()), yb(q.size());
            const float scale = 1.0f / std::sqrt((float) a.head_dim);
            fast.attention(q.data(), a.n_q, k.data(), v.data(), a.n_kv, a.heads, a.head_dim, scale, ya.data());
            plain.attention(q.data(), a.n_q, k.data(), v.data(), a.n_kv, a.heads, a.head_dim, scale, yb.data());
            const double d = snr(ya, yb);
            const bool pass = d >= 100;
            ok = ok && pass;
            std::printf("attention %lldx%lld heads %lld dim %lld %s SNR %.1f dB\n", (long long) a.n_q, (long long) a.n_kv, (long long) a.heads,
                        (long long) a.head_dim, pass ? "ok    " : "FAILED", d);
        }
        const int64_t n = 70001;
        std::vector<float> a0((size_t) n), b0((size_t) n);
        for (float & x : a0) x = 4 * unit(g);
        for (float & x : b0) x = unit(g);
        std::vector<float> a1 = a0, a2 = a0;
        fast.swiglu(a1.data(), b0.data(), n);
        plain.swiglu(a2.data(), b0.data(), n);
        double d = snr(a1, a2);
        ok = ok && d >= 100;
        std::printf("swiglu %s SNR %.1f dB\n", d >= 100 ? "ok    " : "FAILED", d);
        a1 = a0, a2 = a0;
        fast.sigmoid_gate(a1.data(), b0.data(), n);
        plain.sigmoid_gate(a2.data(), b0.data(), n);
        d = snr(a1, a2);
        ok = ok && d >= 100;
        std::printf("sigmoid_gate %s SNR %.1f dB\n", d >= 100 ? "ok    " : "FAILED", d);
        const int64_t t = 301, c = 66;
        std::vector<float> x((size_t) (t * c)), alpha((size_t) c), inv((size_t) c);
        for (float & v : x) v = 3 * unit(g);
        for (int64_t i = 0; i < c; i++) {
            alpha[(size_t) i] = 0.2f + 2 * std::fabs(unit(g));
            inv[(size_t) i] = 1.0f / alpha[(size_t) i];
        }
        std::vector<float> s1(x.size()), s2(x.size());
        fast.snake(x.data(), s1.data(), t, c, alpha.data(), inv.data());
        plain.snake(x.data(), s2.data(), t, c, alpha.data(), inv.data());
        d = snr(s1, s2);
        ok = ok && d >= 100;
        std::printf("snake %s SNR %.1f dB\n", d >= 100 ? "ok    " : "FAILED", d);
    }
    std::printf(ok ? "ok\n" : "FAILED\n");
    return ok ? 0 : 1;
}
