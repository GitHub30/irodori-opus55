// irodori-web: the C interface that the browser's speech worker calls, over irodori-cpu's Synthesizer.
//
// Every call returns JSON, {"ok":true,...} or {"ok":false,"error":{"code","option","message"}}, valid until the next
// call. Audio goes out through the host's hooks as the codec gives it (Module.irodoriAudio), and the sampler's steps
// (Module.irodoriStep); Module.irodoriCancelled() stops a synthesis at its next step or window.

#include <emscripten/emscripten.h>
#include <emscripten/heap.h>

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

#include "encoder.h"
#include "error.h"
#include "gguf.h"
#include "json.h"
#include "kernels.h"
#include "loudness.h"
#include "options.h"
#include "progress.h"
#include "resample.h"
#include "synthesizer.h"
#include "voice-file.h"
#include "../tools/sha256.h"

using namespace irodori;

// The host's side (js-file.cpp).
extern "C" void irodori_js_step(int step, int steps);
extern "C" void irodori_js_audio(const float * samples, int n);
extern "C" int irodori_js_cancelled();

namespace {

struct Cancelled : std::runtime_error {
    Cancelled() : std::runtime_error("the synthesis was cancelled") {}
};

struct State {
    std::unique_ptr<Gguf> model;
    Kernels kernels;
    std::unique_ptr<Synthesizer> synth;
    std::unique_ptr<Options> options;
    std::map<int, Voice> voices;
    int next_voice = 1;
    int64_t window = 128;
    std::string reply;
    std::vector<float> latent;  // irodori_encode_audio's, or the last synthesis's
    std::unique_ptr<Sha256> sha;
};

State & state() {
    static State s;
    return s;
}

const char * reply(std::string s) {
    State & st = state();
    st.reply = std::move(s);
    return st.reply.c_str();
}

const char * error(const std::string & code, const std::string & option, const std::string & message) {
    return reply("{\"ok\":false,\"error\":{\"code\":" + json_string(code) + ",\"option\":" + (option.empty() ? std::string("null") : json_string(option)) +
                 ",\"message\":" + json_string(message) + "}}");
}

template <typename F> const char * guarded(F && fn) {
    try {
        return fn();
    } catch (const Cancelled & e) {
        return error("cancelled", "", e.what());
    } catch (const RequestError & e) {
        return error(e.code, e.option, e.what());
    } catch (const std::bad_alloc &) {
        return error("memory", "", "out of memory: close other tabs, or choose fewer threads or the int8 precision");
    } catch (const std::exception & e) {
        return error("internal", "", e.what());
    }
}

std::string number(double v) {
    if (!std::isfinite(v)) return "null";
    char b[40];
    std::snprintf(b, sizeof b, "%.17g", v);
    return b;
}

void check_open() {
    if (!state().synth) throw std::runtime_error("no model is open");
}

}  // namespace

extern "C" {

/** Opens Module.irodoriFiles[file] at `precision` (f32 or int8) on `threads` threads, decoding `window` frames at a time. */
EMSCRIPTEN_KEEPALIVE const char * irodori_open(int file, const char * precision, int threads, int window) {
    return guarded([&] {
        State & st = state();
        st.options.reset();
        st.synth.reset();
        st.voices.clear();
        st.model.reset();
        set_threads(std::max(1, threads));
        const char * why = nullptr;
        st.kernels = select_kernels(parse_precision(precision), &why);
        st.window = std::max(16, window);
        st.model = std::make_unique<Gguf>("js:" + std::to_string(file));
        if (st.model->str("general.architecture") != "irodori-tts") throw std::runtime_error("this is not an Irodori-TTS model file");
        st.synth = std::make_unique<Synthesizer>(*st.model, st.kernels);
        st.options = std::make_unique<Options>(*st.model, *st.synth);
        const Synthesizer & s = *st.synth;
        return reply(std::string("{\"ok\":true,\"name\":") + json_string(st.model->str("general.name")) + ",\"sample_rate\":" + std::to_string(s.sample_rate()) +
                     ",\"meanflow\":" + (s.meanflow() ? "true" : "false") + ",\"caption\":" + (s.has_caption() ? "true" : "false") +
                     ",\"style\":" + (s.has_style() ? "true" : "false") + ",\"tags\":" + (s.has_tags() ? "true" : "false") +
                     ",\"steps\":" + std::to_string(s.default_steps()) + ",\"kernels\":" + json_string(st.kernels.name) +
                     ",\"precision\":" + json_string(precision_name(st.kernels.precision)) + ",\"threads\":" + std::to_string(threads) +
                     ",\"codec_sha256\":" + json_string(st.model->str("irodori-tts.codec.sha256")) +
                     ",\"speaker_dim\":" + std::to_string(st.model->u64("irodori-tts.speaker.dim")) +
                     ",\"latent_dim\":" + std::to_string(st.model->u64("irodori-tts.latent_dim")) +
                     ",\"reference_lufs\":" + number(model_lufs(*st.model)) +
                     ",\"reference_max_seconds\":" + number(st.model->f64("irodori-tts.reference.max_seconds")) +
                     ",\"heap\":" + std::to_string((double) emscripten_get_heap_size()) + "}");
    });
}

/**
 * The speech of a flat JSON object: "text", "voice" ("none" or a voice's number) and speech.cpp's options, a "seed"
 * among them.
 */
EMSCRIPTEN_KEEPALIVE const char * irodori_synthesize(const char * json) {
    return guarded([&] {
        check_open();
        State & st = state();
        const auto request = parse_flat_object(json);
        const auto text = request.find("text");
        if (text == request.end() || !std::holds_alternative<std::string>(text->second)) throw RequestError("invalid_argument", "a synthesis needs a text", "text");
        Values values;
        for (const auto & [key, value] : request) {
            if (key != "text" && key != "voice") values[key] = value;
        }
        Voice voice;
        const auto v = request.find("voice");
        if (v != request.end() && std::holds_alternative<std::string>(v->second) && std::get<std::string>(v->second) != "none") {
            const std::string & name = std::get<std::string>(v->second);
            const auto found = st.voices.find(std::atoi(name.c_str()));
            if (found == st.voices.end()) throw RequestError("invalid_argument", "no voice " + name + " was added", "voice");
            voice = found->second;
        }
        const Request r = st.options->request(std::get<std::string>(text->second), values, 0);
        Progress progress;
        progress.window = st.window;
        progress.step = [](int step, int steps) {
            if (irodori_js_cancelled()) throw Cancelled();
            irodori_js_step(step, steps);
        };
        progress.audio = [](const float * samples, int64_t n) {
            irodori_js_audio(samples, (int) n);
            if (irodori_js_cancelled()) throw Cancelled();
        };
        g_progress = &progress;
        Synthesizer::Result result;
        try {
            result = st.synth->synthesize(r, voice);
        } catch (...) {
            g_progress = nullptr;
            throw;
        }
        g_progress = nullptr;
        const int64_t dim = (int64_t) st.model->u64("irodori-tts.latent_dim");
        st.latent = std::move(result.latent);
        // As a reference, the latent holds at most the frames of max_ref_seconds, where the runtime cuts one.
        const double most = std::ceil(st.model->f64("irodori-tts.reference.max_seconds") * (double) st.model->u64("speech.sample_rate") /
                                      (double) st.model->u64("irodori-tts.codec.hop_length"));
        if ((double) (st.latent.size() / dim) > most) st.latent.resize((size_t) most * dim);
        return reply("{\"ok\":true,\"seed\":" + std::to_string(r.seed) + ",\"samples\":" + std::to_string(result.samples.size()) +
                     ",\"frames\":" + std::to_string(result.frames) + ",\"latent\":" + std::to_string((uintptr_t) st.latent.data()) +
                     ",\"latent_frames\":" + std::to_string((int64_t) st.latent.size() / dim) + ",\"text_seconds\":" + number(result.text_seconds) +
                     ",\"sampling_seconds\":" + number(result.sampling_seconds) + ",\"codec_seconds\":" + number(result.codec_seconds) + "}");
    });
}

/** A voice from a reference's latent [frames, latent_dim]: its number. */
EMSCRIPTEN_KEEPALIVE const char * irodori_voice_from_latent(const float * latent, int frames) {
    return guarded([&] {
        check_open();
        State & st = state();
        const int64_t dim = (int64_t) st.model->u64("irodori-tts.latent_dim");
        if (frames <= 0) throw std::runtime_error("the latent has no frames");
        const Voice voice = st.synth->voice_from_latent(std::vector<float>(latent, latent + frames * dim));
        const int id = st.next_voice++;
        st.voices[id] = voice;
        return reply("{\"ok\":true,\"voice\":\"" + std::to_string(id) + "\",\"tokens\":" + std::to_string(voice.tokens) + "}");
    });
}

/** A voice from a speaker condition [tokens, speaker_dim] itself, as a voice file of source "embedding" holds it. */
EMSCRIPTEN_KEEPALIVE const char * irodori_voice_from_speaker(const float * speaker, int tokens) {
    return guarded([&] {
        check_open();
        State & st = state();
        const int64_t dim = (int64_t) st.model->u64("irodori-tts.speaker.dim");
        if (tokens <= 0) throw std::runtime_error("the speaker condition has no tokens");
        Voice voice;
        voice.speaker.assign(speaker, speaker + tokens * dim);
        voice.tokens = tokens;
        const int id = st.next_voice++;
        st.voices[id] = voice;
        return reply("{\"ok\":true,\"voice\":\"" + std::to_string(id) + "\",\"tokens\":" + std::to_string(tokens) + "}");
    });
}

EMSCRIPTEN_KEEPALIVE void irodori_voice_remove(int id) { state().voices.erase(id); }

/**
 * The latent of a reference recording, mono at `rate`: resampled to the codec's rate, brought to `lufs` when
 * `normalize`, else its peak bounded, and encoded, as speech.cpp's `speech voice` makes a voice file. The latent stays
 * at "pointer" until the next call.
 */
EMSCRIPTEN_KEEPALIVE const char * irodori_encode_audio(const float * samples, int n, int rate, int normalize, double lufs) {
    return guarded([&] {
        check_open();
        State & st = state();
        const double max_seconds = st.model->f64("irodori-tts.reference.max_seconds");
        const double seconds = (double) n / rate;
        if (n <= 0) throw std::runtime_error("the recording is empty");
        if (seconds > max_seconds) {
            throw RequestError("out_of_range", "the recording is " + number(seconds) + " s long; a reference is at most " + number(max_seconds) + " s", "reference");
        }
        std::vector<float> audio;
        {
            const CodecEncoder encoder(*st.model, st.kernels);
            audio = Resampler(rate, encoder.sample_rate())(std::vector<float>(samples, samples + n));
            audio = normalize ? normalize_loudness(audio, encoder.sample_rate(), lufs) : bound_peak(std::move(audio));
            st.latent = encoder.encode(audio);
        }
        st.model->release();
        const int64_t dim = (int64_t) st.model->u64("irodori-tts.latent_dim");
        return reply("{\"ok\":true,\"pointer\":" + std::to_string((uintptr_t) st.latent.data()) + ",\"frames\":" + std::to_string(st.latent.size() / dim) +
                     ",\"seconds\":" + number(seconds) + "}");
    });
}

EMSCRIPTEN_KEEPALIVE void irodori_sha256_begin() { state().sha = std::make_unique<Sha256>(); }

EMSCRIPTEN_KEEPALIVE void irodori_sha256_update(const uint8_t * data, int n) {
    if (state().sha) state().sha->update(data, (size_t) n);
}

EMSCRIPTEN_KEEPALIVE const char * irodori_sha256_end() {
    State & st = state();
    if (!st.sha) return reply("");
    const std::string hex = st.sha->hex();
    st.sha.reset();
    return reply(hex);
}

EMSCRIPTEN_KEEPALIVE void * irodori_alloc(int n) { return std::malloc((size_t) std::max(1, n)); }

EMSCRIPTEN_KEEPALIVE void irodori_free(void * p) { std::free(p); }

EMSCRIPTEN_KEEPALIVE double irodori_heap_size() { return (double) emscripten_get_heap_size(); }

}  // extern "C"
