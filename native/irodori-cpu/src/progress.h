#pragma once

#include <cstdint>
#include <functional>

namespace irodori {

/**
 * irodori-web: what a synthesis reports as it runs. step is called before each of the sampler's steps and once after
 * the last, and audio with each part of the samples as the codec gives them, in order, the parts adding up to the
 * result's samples; either may throw to stop the synthesis. The codec decodes `window` latent frames at a time, with
 * its reach on each side, which gives the same samples as decoding them at once in a fraction of the memory.
 */
struct Progress {
    std::function<void(int step, int steps)> step;
    std::function<void(const float * samples, int64_t n)> audio;
    int64_t window = 0;
};

/** The hooks of the synthesis that runs now, or null; one synthesis runs at a time. */
inline Progress * g_progress = nullptr;

}  // namespace irodori
