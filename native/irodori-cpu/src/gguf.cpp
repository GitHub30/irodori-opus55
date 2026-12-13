#include "gguf.h"

#include <algorithm>
#include <cstring>
#include <limits>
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
    /** The first n bytes of a file of `size`, at p (irodori-web: the file's size, so that a count can be checked). */
    Reader(const uint8_t * p, size_t n, uint64_t size, const std::string & path) : p_(p), n_(n), size_(size), path_(path) {}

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
        std::string s(reinterpret_cast<const char *>(p_ + at_), (size_t) n);
        at_ += (size_t) n;
        return s;
    }

    size_t at() const { return at_; }
    /** The bytes of the file after those read. */
    uint64_t left() const { return size_ - at_; }

private:
    // irodori-web: n was cut to size_t, 32 bits in WebAssembly, and at_ + n could wrap past the check. Bytes past the
    // file end the header; bytes past those read only ask for more of the file.
    void need(uint64_t n) const {
        if (n > size_ - at_) throw std::runtime_error(path_ + ": the file ends inside its header");
        if (n > n_ - at_) throw ShortHeader(path_ + ": the file ends inside its header");
    }

    const uint8_t * p_;
    size_t n_, at_ = 0;
    uint64_t size_;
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

// The fewest bytes a value of type t takes in the file: a string's length, or the value itself.
uint64_t least_bytes(uint32_t t) {
    switch (t) {
        case kU8: case kI8: case kBool: return 1;
        case kU16: case kI16: return 2;
        case kU32: case kI32: case kF32: return 4;
        default: return 8;
    }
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
    // irodori-web: the count was allocated as it stood; now it must fit in the file, and the items are kept as they
    // are read, so that a count beyond the bytes read so far allocates no more than those.
    if (n > r.left() / least_bytes(item)) throw std::runtime_error("an array of " + std::to_string(n) + " items runs past the end of the file");
    const size_t reserve = (size_t) std::min<uint64_t>(n, 1 << 16);
    if (is_int(item) || item == kBool) {
        std::vector<int64_t> v;
        v.reserve(reserve);
        for (uint64_t i = 0; i < n; i++) v.push_back(item == kBool ? r.get<uint8_t>() : read_int(r, item));
        return v;
    }
    if (item == kF32 || item == kF64) {
        std::vector<double> v;
        v.reserve(reserve);
        for (uint64_t i = 0; i < n; i++) v.push_back(read_float(r, item));
        return v;
    }
    if (item == kString) {
        std::vector<std::string> v;
        v.reserve(reserve);
        for (uint64_t i = 0; i < n; i++) v.push_back(r.string());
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

struct Info {
    std::string name;
    std::vector<int64_t> ne;
    DType type;
    uint64_t at;  // where its data starts in the file
    size_t bytes;
};

/**
 * The header of a file of `size` bytes, of which the first n are at `base`: its values into `values`, and its tensors.
 * irodori-web: both readers took the header's counts, shapes and offsets as they stood, so that a damaged or crafted
 * file could allocate without bound, divide by zero, read ne[0] of a tensor with no dimensions, and give a tensor of
 * 2^32 bytes, which wrapped to 0 in WebAssembly's 32-bit size_t, past the bounds check to the kernels. Each is now
 * checked, in 64 bits, against the file.
 */
std::vector<Info> read_header(const uint8_t * base, size_t n, uint64_t size, const std::string & path,
                              std::map<std::string, Value> & values) {
    Reader r(base, n, size, path);
    if (r.get<uint32_t>() != 0x46554747) throw std::runtime_error(path + " is not a GGUF file");
    const uint32_t version = r.get<uint32_t>();
    if (version != 3) throw std::runtime_error(path + ": GGUF version " + std::to_string(version) + ", not 3");
    const uint64_t n_tensors = r.get<uint64_t>(), n_values = r.get<uint64_t>();
    // A value takes at least 13 bytes (its key's length, its type and one byte), a tensor 32 (its name's length, one
    // dimension, its type and its offset).
    if (n_values > r.left() / 13 || n_tensors > r.left() / 32) {
        throw std::runtime_error(path + " counts more values or tensors than the file can hold");
    }
    for (uint64_t i = 0; i < n_values; i++) {
        std::string key = r.string();
        const uint32_t t = r.get<uint32_t>();
        values.emplace(std::move(key), read_value(r, t));
    }
    std::vector<Info> infos;
    infos.reserve((size_t) std::min<uint64_t>(n_tensors, 1 << 12));
    for (uint64_t i = 0; i < n_tensors; i++) {
        Info info;
        info.name = r.string();
        const uint32_t dims = r.get<uint32_t>();
        if (dims < 1 || dims > 4) throw std::runtime_error(info.name + " has " + std::to_string(dims) + " dimensions, not 1 to 4");
        for (uint32_t d = 0; d < dims; d++) {
            const uint64_t extent = r.get<uint64_t>();
            if (extent == 0 || extent > (uint64_t) std::numeric_limits<int64_t>::max()) {
                throw std::runtime_error(info.name + " has a dimension of " + std::to_string(extent));
            }
            info.ne.push_back((int64_t) extent);
        }
        const uint32_t type = r.get<uint32_t>();
        info.type = static_cast<DType>(type);
        if (info.type != DType::F32 && info.type != DType::F16 && info.type != DType::Q8_0 && info.type != DType::BF16) {
            throw std::runtime_error(info.name + ": tensor type " + std::to_string(type) + " is not supported");
        }
        if (info.type == DType::Q8_0 && info.ne[0] % kQ8Block != 0) throw std::runtime_error(info.name + " is Q8_0 but its rows are not whole blocks");
        info.at = r.get<uint64_t>();
        infos.push_back(std::move(info));
    }
    uint64_t alignment = 32;
    if (const auto it = values.find("general.alignment"); it != values.end()) {
        const auto * u = std::get_if<uint64_t>(&it->second);
        const auto * i = std::get_if<int64_t>(&it->second);
        alignment = u ? *u : i && *i > 0 ? (uint64_t) *i : 0;
        if (alignment == 0 || (alignment & (alignment - 1)) != 0 || alignment > (uint64_t) 1 << 31) {
            throw std::runtime_error(path + ": general.alignment is not a power of two of 32 bits");
        }
    }
    const uint64_t data = (r.at() + alignment - 1) / alignment * alignment;
    for (Info & info : infos) {
        if (info.at % alignment != 0) throw std::runtime_error(info.name + " is not aligned as " + path + " says");
        // Every type takes at least a byte a value, so elements past the file's bytes already run past its end.
        uint64_t elements = 1;
        bool fits = true;
        for (const int64_t extent : info.ne) {
            fits = fits && (uint64_t) extent <= size / elements;
            if (fits) elements *= (uint64_t) extent;
        }
        const uint64_t unit = info.type == DType::Q8_0 ? sizeof(Q8Block) : element_bytes(info.type);
        const uint64_t units = info.type == DType::Q8_0 ? elements / kQ8Block : elements;
        if (!fits || data > size || info.at > size - data || units > (size - data - info.at) / unit) {
            throw std::runtime_error(info.name + " runs past the end of " + path);
        }
        info.at += data;
        info.bytes = (size_t) (units * unit);
    }
    return infos;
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
    try {
        for (Info & info : read_header(base, size_, size_, path_, values_)) {
            Tensor t{info.name, std::move(info.ne), info.type, base + info.at, info.bytes};
            if (!tensors_.emplace(info.name, std::move(t)).second) throw std::runtime_error(path + " has two tensors named " + info.name);
        }
    } catch (...) {
        // irodori-web: the destructor of an object whose constructor throws does not run, so the map was kept.
        munmap(map_, size_);
        map_ = nullptr;
        throw;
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
    // 4 GiB, all that 32-bit WebAssembly addresses, where size_t cut the size and the tensors seemed to run past it.
    if (size > (double) std::numeric_limits<size_t>::max()) throw std::runtime_error(path + " is larger than 4 GiB, more than a page holds");
    size_ = (size_t) size;
    // The header holds the tokenizer's 102414 tokens and their scores, a few MB; it is read in growing windows, up to
    // 64 MiB, so that a count no file could hold does not read all of it.
    constexpr size_t kMaxHeader = 64 << 20;
    for (size_t window = std::min<size_t>(size_, 8 << 20);; window = std::min({size_, window * 2, kMaxHeader})) {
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
            if (window == kMaxHeader) throw std::runtime_error(path + "'s header runs past 64 MiB");
        }
    }
}

void Gguf::parse(const uint8_t * base, size_t n) {
    for (Info & info : read_header(base, n, size_, path_, values_)) {
        Tensor t{info.name, std::move(info.ne), info.type, nullptr, info.bytes};
        if (!tensors_.emplace(info.name, std::move(t)).second) throw std::runtime_error(path_ + " has two tensors named " + info.name);
        lazy_[info.name].offset = info.at;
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
