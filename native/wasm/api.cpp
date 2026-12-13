// irodori-web: the C interface that the browser's speech worker calls, over irodori-cpu's Synthesizer.
//
// Every call returns JSON, {"ok":true,...} or {"ok":false,"error":{"code","option","message"}}, valid until the next
// call. Audio goes out through the host's hooks as the codec gives it (Module.irodoriAudio), and the sampler's steps
// (Module.irodoriStep); Module.irodoriCancelled() stops a synthesis at its next step or window.

#include <emscripten/emscripten.h>
#include <emscripten/heap.h>

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <limits>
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

// The host's side (js-file.cpp): the hooks give 0, or 1 where the page's hook threw, 2 where it ran out of memory.
extern "C" int irodori_js_step(int step, int steps);
extern "C" int irodori_js_audio(const float * samples, int n);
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

// The reply where even an error's could not be made: it needs no memory.
constexpr const char * kNoMemory = "{\"ok\":false,\"error\":{\"code\":\"memory\",\"option\":null,\"message\":\"out of memory\"}}";

template <typename F> const char * guarded(F && fn) {
    try {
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
        } catch (...) {
            return error("internal", "", "the runtime failed");
        }
    } catch (...) {
        // Making the error's reply ran out of memory; no C++ exception leaves for JavaScript.
        return kNoMemory;
    }
}

/** Hands a hook's result on: an exception of the page's becomes one of the runtime's. */
void hooked(int result, const char * what) {
    if (result == 2) throw std::bad_alloc();
    if (result != 0) throw std::runtime_error(what);
}

/**
 * g_progress, cleared however the synthesis ends: a JavaScript exception, which unwinds C++ frames without reaching a
 * catch, left it pointing at the progress of a frame that was gone.
 */
struct ProgressScope {
    explicit ProgressScope(Progress * p) { g_progress = p; }
    ~ProgressScope() { g_progress = nullptr; }
    ProgressScope(const ProgressScope &) = delete;
    ProgressScope & operator=(const ProgressScope &) = delete;
};

/** The frames of irodori-tts.reference.max_seconds, at which the runtime cuts a reference's latent. */
int64_t reference_frames(const Gguf & m) {
    return (int64_t) std::ceil(m.f64("irodori-tts.reference.max_seconds") * (double) m.u64("speech.sample_rate") /
                               (double) m.u64("irodori-tts.codec.hop_length"));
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
            hooked(irodori_js_step(step, steps), "the page's step hook failed");
        };
        progress.audio = [](const float * samples, int64_t n) {
            hooked(irodori_js_audio(samples, (int) n), "the page's audio hook failed");
            if (irodori_js_cancelled()) throw Cancelled();
        };
        Synthesizer::Result result;
        {
            const ProgressScope scope(&progress);
            result = st.synth->synthesize(r, voice);
        }
        const int64_t dim = (int64_t) st.model->u64("irodori-tts.latent_dim");
        st.latent = std::move(result.latent);
        // As a reference, the latent holds at most the frames of max_ref_seconds, where the runtime cuts one.
        const int64_t most = reference_frames(*st.model);
        if ((int64_t) st.latent.size() / dim > most) st.latent.resize((size_t) (most * dim));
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
        // At most the frames of max_seconds, where the runtime cuts a reference: the speaker encoder's attention grows
        // with the square of the latent's patches, and an hour of latent took it tens of minutes, past every Stop.
        const int64_t kept = std::min<int64_t>(frames, reference_frames(*st.model));
        const Voice voice = st.synth->voice_from_latent(std::vector<float>(latent, latent + kept * dim));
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
        // No more tokens than the speaker encoder makes of max_seconds of reference.
        const int64_t patch = std::max<int64_t>(1, (int64_t) st.model->u64("irodori-tts.speaker.patch_size"));
        if (tokens > (reference_frames(*st.model) + patch - 1) / patch) {
            throw RequestError("out_of_range", "the voice holds more than a reference's " + number(st.model->f64("irodori-tts.reference.max_seconds")) + " s", "voice");
        }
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
        if (rate <= 0) throw std::runtime_error("the recording has no sample rate");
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

// irodori-web: no C++ exception leaves these for JavaScript. Without a hash, short of memory, the end gives "", which
// matches no file's.
EMSCRIPTEN_KEEPALIVE void irodori_sha256_begin() {
    try {
        state().sha = std::make_unique<Sha256>();
    } catch (...) {
        state().sha.reset();
    }
}

EMSCRIPTEN_KEEPALIVE void irodori_sha256_update(const uint8_t * data, int n) {
    if (state().sha && n > 0) state().sha->update(data, (size_t) n);
}

EMSCRIPTEN_KEEPALIVE const char * irodori_sha256_end() {
    State & st = state();
    try {
        if (!st.sha) return "";
        const std::string hex = st.sha->hex();
        st.sha.reset();
        return reply(hex);
    } catch (...) {
        st.sha.reset();
        return "";
    }
}

// irodori-web: n is a double, as JavaScript gives it; an int took a size of 2 GiB or more as negative, and gave a
// block of one byte. A size past what an allocation holds gives null.
EMSCRIPTEN_KEEPALIVE void * irodori_alloc(double n) {
    if (!(n >= 0) || n > (double) std::numeric_limits<std::ptrdiff_t>::max()) return nullptr;
    return std::malloc(std::max<size_t>(1, (size_t) n));
}

EMSCRIPTEN_KEEPALIVE void irodori_free(void * p) { std::free(p); }

EMSCRIPTEN_KEEPALIVE double irodori_heap_size() { return (double) emscripten_get_heap_size(); }

}  // extern "C"
