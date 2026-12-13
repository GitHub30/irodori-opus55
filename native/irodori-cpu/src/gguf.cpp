#include "gguf.h"

#include <algorithm>
#include <cstring>
#include <stdexcept>

#if defined(__EMSCRIPTEN__)
// The host's reads of Module.irodoriFiles[file] (native/wasm/js-file.cpp in irodori-web).
extern "C" double irodori_js_file_size(int file);
extern "C" int irodori_js_file_read(int file, double offset, void * dst, double length);
extern "C" int irodori_js_can_read();
#else
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace irodori {

namespace {

enum : uint32_t {
    kU8 = 0, kI8, kU16, kI16, kU32, kI32, kF32, kBool, kString, kArray, kU64, kI64, kF64,
};

// The header runs past the bytes read so far; in WebAssembly more of the file is read and the header parsed again.
struct ShortHeader : std::runtime_error {
    using std::runtime_error::runtime_error;
};

class Reader {
public:
    Reader(const uint8_t * p, size_t n, const std::string & path) : p_(p), n_(n), path_(path) {}

    template <typename T> T get() {
        need(sizeof(T));
        T v;
        std::memcpy(&v, p_ + at_, sizeof(T));
        at_ += sizeof(T);
        return v;
    }

    std::string string() {
        const uint64_t n = get<uint64_t>();
        need(n);
        std::string s(reinterpret_cast<const char *>(p_ + at_), n);
        at_ += n;
        return s;
    }

    size_t at() const { return at_; }

private:
    void need(size_t n) const {
        if (at_ + n > n_) throw ShortHeader(path_ + ": the file ends inside its header");
    }

    const uint8_t * p_;
    size_t n_, at_ = 0;
    const std::string & path_;
};

bool is_int(uint32_t t) { return t <= kI32 || t == kU64 || t == kI64; }

int64_t read_int(Reader & r, uint32_t t) {
    switch (t) {
        case kU8: return r.get<uint8_t>();
        case kI8: return r.get<int8_t>();
        case kU16: return r.get<uint16_t>();
        case kI16: return r.get<int16_t>();
        case kU32: return r.get<uint32_t>();
        case kI32: return r.get<int32_t>();
        case kU64: return (int64_t) r.get<uint64_t>();
        case kI64: return r.get<int64_t>();
    }
    throw std::runtime_error("not an integer type: " + std::to_string(t));
}

double read_float(Reader & r, uint32_t t) {
    if (t == kF32) return r.get<float>();
    if (t == kF64) return r.get<double>();
    throw std::runtime_error("not a float type: " + std::to_string(t));
}

Value read_value(Reader & r, uint32_t t) {
    if (t == kU64) return r.get<uint64_t>();
    if (is_int(t)) return read_int(r, t);
    if (t == kF32 || t == kF64) return read_float(r, t);
    if (t == kBool) return r.get<uint8_t>() != 0;
    if (t == kString) return r.string();
    if (t != kArray) throw std::runtime_error("unknown value type " + std::to_string(t));
    const uint32_t item = r.get<uint32_t>();
    const uint64_t n = r.get<uint64_t>();
    if (is_int(item) || item == kBool) {
        std::vector<int64_t> v(n);
        for (auto & x : v) x = item == kBool ? r.get<uint8_t>() : read_int(r, item);
        return v;
    }
    if (item == kF32 || item == kF64) {
        std::vector<double> v(n);
        for (auto & x : v) x = read_float(r, item);
        return v;
    }
    if (item == kString) {
        std::vector<std::string> v(n);
        for (auto & x : v) x = r.string();
        return v;
    }
    throw std::runtime_error("unsupported array item type " + std::to_string(item));
}

size_t element_bytes(DType t) {
    switch (t) {
        case DType::F32: return 4;
        case DType::F16: return 2;
        case DType::BF16: return 2;
        case DType::Q8_0: return 0;
    }
    return 0;
}

size_t tensor_bytes(DType t, int64_t elements) {
    return t == DType::Q8_0 ? (size_t) (elements / kQ8Block) * sizeof(Q8Block) : (size_t) elements * element_bytes(t);
}

}  // namespace

int64_t Tensor::elements() const {
    int64_t n = 1;
    for (int64_t d : ne) n *= d;
    return n;
}

const float * Tensor::f32() const {
    if (type != DType::F32) throw std::runtime_error(name + " is not F32");
    return static_cast<const float *>(data);
}

const uint16_t * Tensor::f16() const {
    if (type != DType::F16) throw std::runtime_error(name + " is not F16");
    return static_cast<const uint16_t *>(data);
}

const Q8Block * Tensor::q8_0() const {
    if (type != DType::Q8_0) throw std::runtime_error(name + " is not Q8_0");
    return static_cast<const Q8Block *>(data);
}

#if !defined(__EMSCRIPTEN__)
Gguf::Gguf(const std::string & path) : path_(path) {
    const int fd = open(path.c_str(), O_RDONLY);
    if (fd < 0) throw std::runtime_error("cannot open " + path);
    struct stat st;
    if (fstat(fd, &st) != 0) {
        close(fd);
        throw std::runtime_error("cannot stat " + path);
    }
    size_ = (size_t) st.st_size;
    map_ = mmap(nullptr, size_, PROT_READ, MAP_PRIVATE, fd, 0);
    close(fd);
    if (map_ == MAP_FAILED) {
        map_ = nullptr;
        throw std::runtime_error("cannot map " + path);
    }
    const auto * base = static_cast<const uint8_t *>(map_);
    Reader r(base, size_, path_);
    if (r.get<uint32_t>() != 0x46554747) throw std::runtime_error(path + " is not a GGUF file");
    const uint32_t version = r.get<uint32_t>();
    if (version != 3) throw std::runtime_error(path + ": GGUF version " + std::to_string(version) + ", not 3");
    const uint64_t n_tensors = r.get<uint64_t>(), n_values = r.get<uint64_t>();
    for (uint64_t i = 0; i < n_values; i++) {
        std::string key = r.string();
        const uint32_t t = r.get<uint32_t>();
        values_.emplace(std::move(key), read_value(r, t));
    }
    struct Info {
        std::string name;
        std::vector<int64_t> ne;
        uint32_t type;
        uint64_t offset;
    };
    std::vector<Info> infos(n_tensors);
    for (Info & info : infos) {
        info.name = r.string();
        info.ne.resize(r.get<uint32_t>());
        for (int64_t & d : info.ne) d = (int64_t) r.get<uint64_t>();
        info.type = r.get<uint32_t>();
        info.offset = r.get<uint64_t>();
    }
    const uint64_t alignment = has("general.alignment") ? u64("general.alignment") : 32;
    const size_t data = (r.at() + alignment - 1) / alignment * alignment;
    for (Info & info : infos) {
        const auto type = static_cast<DType>(info.type);
        if (type == DType::Q8_0 && info.ne[0] % kQ8Block != 0) throw std::runtime_error(info.name + " is Q8_0 but its rows are not whole blocks");
        if (type != DType::F32 && type != DType::F16 && type != DType::Q8_0 && type != DType::BF16) {
            throw std::runtime_error(info.name + ": tensor type " + std::to_string(info.type) + " is not supported");
        }
        Tensor t{info.name, info.ne, type, base + data + info.offset, 0};
        t.bytes = tensor_bytes(type, t.elements());
        if (data + info.offset + t.bytes > size_) throw std::runtime_error(info.name + " runs past the end of " + path);
        tensors_.emplace(info.name, std::move(t));
    }
}

Gguf::~Gguf() {
    if (map_) munmap(map_, size_);
}

void Gguf::release() const {
    // The pages of a private read-only file mapping are dropped and read from the file again on the next access.
    if (map_ && madvise(map_, size_, MADV_DONTNEED) != 0) throw std::runtime_error("cannot release the pages of " + path_);
}

const Tensor & Gguf::tensor(const std::string & name) const {
    const auto it = tensors_.find(name);
    if (it == tensors_.end()) throw std::runtime_error(path_ + " has no tensor " + name);
    return it->second;
}

void Gguf::drop(const std::string &) const {}

const Tensor & Gguf::info(const std::string & name) const { return tensor(name); }
#else
namespace {

// A tensor this large is freed by release() and read again when asked for; a smaller one stays, as the model keeps
// pointers to its norms, biases and snakes.
constexpr size_t kKept = 1 << 20;

void read_file(int file, uint64_t offset, void * dst, size_t n, const std::string & path) {
    if (n == 0) return;
    if (irodori_js_file_read(file, (double) offset, dst, (double) n) != 0) {
        throw std::runtime_error("cannot read " + std::to_string(n) + " bytes at " + std::to_string(offset) + " of " + path);
    }
}

}  // namespace

Gguf::Gguf(const std::string & path) : path_(path) {
    if (path.rfind("js:", 0) != 0) throw std::runtime_error(path + " is not a file of the host (js:N)");
    file_ = std::stoi(path.substr(3));
    const double size = irodori_js_file_size(file_);
    if (!(size >= 0)) throw std::runtime_error("the host has no file " + path);
    size_ = (size_t) size;
    // The header holds the tokenizer's 102414 tokens and their scores, a few MB; it is read in growing windows.
    for (size_t window = std::min<size_t>(size_, 8 << 20);; window = std::min<size_t>(size_, window * 2)) {
        std::unique_ptr<uint8_t[]> head(new uint8_t[window]);
        read_file(file_, 0, head.get(), window, path_);
        try {
            values_.clear();
            tensors_.clear();
            lazy_.clear();
            parse(head.get(), window);
            return;
        } catch (const ShortHeader &) {
            if (window == size_) throw;
        }
    }
}

void Gguf::parse(const uint8_t * base, size_t n) {
    Reader r(base, n, path_);
    const std::string & path = path_;
    if (r.get<uint32_t>() != 0x46554747) throw std::runtime_error(path + " is not a GGUF file");
    const uint32_t version = r.get<uint32_t>();
    if (version != 3) throw std::runtime_error(path + ": GGUF version " + std::to_string(version) + ", not 3");
    const uint64_t n_tensors = r.get<uint64_t>(), n_values = r.get<uint64_t>();
    for (uint64_t i = 0; i < n_values; i++) {
        std::string key = r.string();
        const uint32_t t = r.get<uint32_t>();
        values_.emplace(std::move(key), read_value(r, t));
    }
    struct Info {
        std::string name;
        std::vector<int64_t> ne;
        uint32_t type;
        uint64_t offset;
    };
    std::vector<Info> infos(n_tensors);
    for (Info & info : infos) {
        info.name = r.string();
        info.ne.resize(r.get<uint32_t>());
        for (int64_t & d : info.ne) d = (int64_t) r.get<uint64_t>();
        info.type = r.get<uint32_t>();
        info.offset = r.get<uint64_t>();
    }
    const uint64_t alignment = has("general.alignment") ? u64("general.alignment") : 32;
    const size_t data = (r.at() + alignment - 1) / alignment * alignment;
    for (Info & info : infos) {
        const auto type = static_cast<DType>(info.type);
        if (type == DType::Q8_0 && info.ne[0] % kQ8Block != 0) throw std::runtime_error(info.name + " is Q8_0 but its rows are not whole blocks");
        if (type != DType::F32 && type != DType::F16 && type != DType::Q8_0 && type != DType::BF16) {
            throw std::runtime_error(info.name + ": tensor type " + std::to_string(info.type) + " is not supported");
        }
        Tensor t{info.name, info.ne, type, nullptr, 0};
        t.bytes = tensor_bytes(type, t.elements());
        if (data + info.offset + t.bytes > size_) throw std::runtime_error(info.name + " runs past the end of " + path);
        lazy_[info.name].offset = data + info.offset;
        tensors_.emplace(info.name, std::move(t));
    }
}

Gguf::~Gguf() = default;

void Gguf::load(Tensor & t) const {
    if (!irodori_js_can_read()) {
        throw std::logic_error(t.name + " of " + path_ + " was first asked for off the thread that reads the file");
    }
    Lazy & lazy = lazy_.at(t.name);
    lazy.bytes.reset(new uint8_t[std::max<size_t>(t.bytes, 1)]);
    read_file(file_, lazy.offset, lazy.bytes.get(), t.bytes, path_);
    t.data = lazy.bytes.get();
}

void Gguf::release() const {
    std::lock_guard<std::mutex> lock(mutex_);
    for (auto & [name, t] : tensors_) {
        if (t.bytes >= kKept && t.data) {
            lazy_.at(name).bytes.reset();
            t.data = nullptr;
        }
    }
}

void Gguf::drop(const std::string & name) const {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto it = tensors_.find(name);
    if (it == tensors_.end() || it->second.bytes < kKept || !it->second.data) return;
    lazy_.at(name).bytes.reset();
    it->second.data = nullptr;
}

const Tensor & Gguf::tensor(const std::string & name) const {
    const auto it = tensors_.find(name);
    if (it == tensors_.end()) throw std::runtime_error(path_ + " has no tensor " + name);
    std::lock_guard<std::mutex> lock(mutex_);
    if (!it->second.data) load(it->second);
    return it->second;
}

const Tensor & Gguf::info(const std::string & name) const {
    const auto it = tensors_.find(name);
    if (it == tensors_.end()) throw std::runtime_error(path_ + " has no tensor " + name);
    return it->second;
}
#endif

const Value & Gguf::value(const std::string & key) const {
    const auto it = values_.find(key);
    if (it == values_.end()) throw std::runtime_error(path_ + " has no key " + key);
    return it->second;
}

uint64_t Gguf::u64(const std::string & key) const {
    const Value & v = value(key);
    if (const auto * u = std::get_if<uint64_t>(&v)) return *u;
    if (const auto * i = std::get_if<int64_t>(&v); i && *i >= 0) return (uint64_t) *i;
    throw std::runtime_error(key + " is not an unsigned integer");
}

double Gguf::f64(const std::string & key) const {
    const Value & v = value(key);
    if (const auto * d = std::get_if<double>(&v)) return *d;
    throw std::runtime_error(key + " is not a number");
}

const std::string & Gguf::str(const std::string & key) const {
    const Value & v = value(key);
    if (const auto * s = std::get_if<std::string>(&v)) return *s;
    throw std::runtime_error(key + " is not a string");
}

std::vector<int64_t> Gguf::ints(const std::string & key) const {
    const Value & v = value(key);
    if (const auto * a = std::get_if<std::vector<int64_t>>(&v)) return *a;
    throw std::runtime_error(key + " is not an array of integers");
}

bool Gguf::boolean(const std::string & key) const {
    const Value & v = value(key);
    if (const auto * b = std::get_if<bool>(&v)) return *b;
    throw std::runtime_error(key + " is not a boolean");
}

float f16_to_f32(uint16_t h) {
    const uint32_t sign = (uint32_t) (h & 0x8000) << 16;
    uint32_t exp = (h >> 10) & 0x1f, mant = h & 0x3ff, bits;
    if (exp == 0x1f) {
        bits = sign | 0x7f800000 | (mant << 13);
    } else if (exp != 0) {
        bits = sign | ((exp + 112) << 23) | (mant << 13);
    } else if (mant == 0) {
        bits = sign;
    } else {
        exp = 113;
        while (!(mant & 0x400)) {
            mant <<= 1;
            exp--;
        }
        bits = sign | (exp << 23) | ((mant & 0x3ff) << 13);
    }
    float f;
    std::memcpy(&f, &bits, 4);
    return f;
}

}  // namespace irodori
