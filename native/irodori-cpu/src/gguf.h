#pragma once

#include <cstddef>
#include <cstdint>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <variant>
#include <vector>

namespace irodori {

enum class DType : uint32_t { F32 = 0, F16 = 1, Q8_0 = 8, BF16 = 30 };

/** ggml's Q8_0: each 32 values along ne[0] as a half-precision scale d and 32 signed bytes q, the values d q. */
constexpr int64_t kQ8Block = 32;
struct Q8Block {
    uint16_t d;
    int8_t q[kQ8Block];
};
static_assert(sizeof(Q8Block) == 34, "a Q8_0 block is 34 bytes");

struct Tensor {
    std::string name;
    std::vector<int64_t> ne;  // ne[0] varies fastest, as ggml writes it
    DType type;
    const void * data;
    size_t bytes;

    int64_t elements() const;
    const float * f32() const;
    const uint16_t * f16() const;
    const Q8Block * q8_0() const;
};

using Value = std::variant<uint64_t, int64_t, double, bool, std::string, std::vector<int64_t>, std::vector<double>,
                           std::vector<std::string>>;

class Gguf {
public:
    /**
     * The file at `path`, mapped. In WebAssembly, where nothing is mapped, `path` is "js:N", the file the host set as
     * Module.irodoriFiles[N]: its header is read at once and each tensor when it is first asked for (irodori-web).
     */
    explicit Gguf(const std::string & path);
    ~Gguf();
    Gguf(const Gguf &) = delete;
    Gguf & operator=(const Gguf &) = delete;

    const Tensor & tensor(const std::string & name) const;
    /** The tensor's name, shape and type; in WebAssembly its data may not have been read (irodori-web). */
    const Tensor & info(const std::string & name) const;
    /**
     * The weights of `name` were copied for the kernels and are no longer read: in WebAssembly a tensor of 1 MiB or
     * more is freed, and read again if it is asked for; natively nothing happens (irodori-web).
     */
    void drop(const std::string & name) const;
    bool has_tensor(const std::string & name) const { return tensors_.count(name) > 0; }
    bool has(const std::string & key) const { return values_.count(key) > 0; }
    uint64_t u64(const std::string & key) const;
    double f64(const std::string & key) const;
    const std::string & str(const std::string & key) const;
    std::vector<int64_t> ints(const std::string & key) const;
    bool boolean(const std::string & key) const;

    /**
     * Lets the system drop the file's pages from memory, once the weights that were copied for the kernels no longer
     * need them; a tensor read later is read from the file again. In WebAssembly the tensors of 1 MiB or more that were
     * read are freed, and the smaller ones (norms, biases, snakes), whose pointers the model keeps, stay.
     */
    void release() const;

    const std::map<std::string, Tensor> & tensors() const { return tensors_; }
    const std::map<std::string, Value> & values() const { return values_; }

private:
    const Value & value(const std::string & key) const;

    std::string path_;
    void * map_ = nullptr;
    size_t size_ = 0;
    std::map<std::string, Value> values_;
    mutable std::map<std::string, Tensor> tensors_;
#if defined(__EMSCRIPTEN__)
    struct Lazy {
        uint64_t offset = 0;
        std::unique_ptr<uint8_t[]> bytes;
    };
    void parse(const uint8_t * base, size_t n);
    void load(Tensor & t) const;
    int file_ = -1;
    mutable std::map<std::string, Lazy> lazy_;
    mutable std::mutex mutex_;
#endif
};

float f16_to_f32(uint16_t h);

}  // namespace irodori
