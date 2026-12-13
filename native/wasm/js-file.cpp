// irodori-web: the host's side of the GGUF reader and of the synthesis hooks, in JavaScript.
//
// Module.irodoriFiles[n] is a file the host opened: { size, read(offset, length) -> Uint8Array }, read synchronously
// (FileReaderSync on a File in the browser's worker, fs.readSync under Node). Only the thread that runs the module's
// main code has it; the GGUF reader reads there alone. Pointers past 2 GiB are unsigned, hence >>> 0, and the views are
// made afresh, since the memory may have grown.

#include <emscripten/emscripten.h>

// clang-format off
EM_JS(double, irodori_js_file_size, (int file), {
    try {
        const files = Module["irodoriFiles"];
        const f = files && files[file];
        return f ? f.size : -1;
    } catch (e) {
        console.error(e);
        return -1;
    }
});

EM_JS(int, irodori_js_file_read, (int file, double offset, void * dst, double length), {
    try {
        const f = Module["irodoriFiles"][file];
        const chunk = 16 * 1024 * 1024;
        for (let done = 0; done < length;) {
            const n = Math.min(chunk, length - done);
            const bytes = f.read(offset + done, n);
            if (!bytes || bytes.length !== n) return 1;
            new Uint8Array(wasmMemory.buffer, (dst >>> 0) + done, n).set(bytes);
            done += n;
        }
        return 0;
    } catch (e) {
        console.error(e);
        return 1;
    }
});

EM_JS(int, irodori_js_can_read, (), {
    return Module["irodoriFiles"] ? 1 : 0;
});

// A hook's exception would unwind the C++ frames without reaching their catch, so the hooks give 0, or 1 where the
// page's hook threw (2 where it ran out of memory), for the runtime to throw its own; a failing cancel hook cancels.
EM_JS(int, irodori_js_step, (int step, int steps), {
    try {
        const hook = Module["irodoriStep"];
        if (hook) hook(step, steps);
        return 0;
    } catch (e) {
        console.error(e);
        return e instanceof RangeError ? 2 : 1;
    }
});

EM_JS(int, irodori_js_audio, (const float * samples, int n), {
    try {
        const hook = Module["irodoriAudio"];
        if (hook) hook(new Float32Array(wasmMemory.buffer, samples >>> 0, n).slice());
        return 0;
    } catch (e) {
        console.error(e);
        return e instanceof RangeError ? 2 : 1;
    }
});

EM_JS(int, irodori_js_cancelled, (), {
    try {
        const hook = Module["irodoriCancelled"];
        return hook && hook() ? 1 : 0;
    } catch (e) {
        console.error(e);
        return 1;
    }
});
// clang-format on
