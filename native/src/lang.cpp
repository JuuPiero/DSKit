// DSKit - strings, number formatting and parsing of dsk/lang.h (forked from PiaNative's script.cpp).
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include "dsk/lang.h"

namespace dsk {

// ---------------------------------------------------------------- String

void String::assign(const char* s, int32_t n) {
    if (n < 0) n = 0;
    Heap* h = (Heap*)::operator new(sizeof(Heap) + (size_t)n);
    h->refs = 1;
    if (n) memcpy(h->data, s, (size_t)n);
    h->data[n] = 0;
    h_ = h;
    s_ = h->data;
    n_ = n;
}

int String::compare(const String& o) const {
    int32_t n = n_ < o.n_ ? n_ : o.n_;
    int c = memcmp(c_str(), o.c_str(), (size_t)n);
    if (c) return c;
    return n_ < o.n_ ? -1 : (n_ > o.n_ ? 1 : 0);
}

uint32_t String::hash() const {
    uint32_t h = 2166136261u;
    const char* p = c_str();
    for (int32_t i = 0; i < n_; i++) h = (h ^ (uint8_t)p[i]) * 16777619u;
    return h;
}

String String::charAt(int32_t i) const { return i >= 0 && i < n_ ? String(s_ + i, 1) : DSK_STR(""); }

int32_t String::indexOf(const String& s, int32_t from) const {
    if (from < 0) from = 0;
    if (s.n_ == 0) return from <= n_ ? from : n_;
    for (int32_t i = from; i + s.n_ <= n_; i++)
        if (memcmp(s_ + i, s.s_, (size_t)s.n_) == 0) return i;
    return -1;
}

int32_t String::lastIndexOf(const String& s) const {
    for (int32_t i = n_ - s.n_; i >= 0; i--)
        if (memcmp(c_str() + i, s.c_str(), (size_t)s.n_) == 0) return i;
    return -1;
}

String String::substring(int32_t a, int32_t b) const {
    if (a < 0) a = 0;
    if (b < 0) b = 0;
    if (a > n_) a = n_;
    if (b > n_) b = n_;
    if (a > b) std::swap(a, b);
    return String(c_str() + a, b - a);
}

String String::slice(int32_t a, int32_t b) const {
    if (a < 0) a += n_;
    if (b == INT_MAX) b = n_;
    else if (b < 0) b += n_;
    if (a < 0) a = 0;
    if (b > n_) b = n_;
    if (a >= b) return DSK_STR("");
    return String(c_str() + a, b - a);
}

String String::toUpperCase() const {
    String r(c_str(), n_);
    for (int32_t i = 0; i < n_; i++) if (r.h_->data[i] >= 'a' && r.h_->data[i] <= 'z') r.h_->data[i] -= 32;
    return r;
}
String String::toLowerCase() const {
    String r(c_str(), n_);
    for (int32_t i = 0; i < n_; i++) if (r.h_->data[i] >= 'A' && r.h_->data[i] <= 'Z') r.h_->data[i] += 32;
    return r;
}
String String::trim() const {
    int32_t a = 0, b = n_;
    const char* p = c_str();
    while (a < b && (p[a] == ' ' || p[a] == '\t' || p[a] == '\n' || p[a] == '\r')) a++;
    while (b > a && (p[b - 1] == ' ' || p[b - 1] == '\t' || p[b - 1] == '\n' || p[b - 1] == '\r')) b--;
    return String(p + a, b - a);
}
String String::replace(const String& from, const String& to) const {
    int32_t i = indexOf(from);
    if (i < 0) return *this;
    StrBuf b;
    b.append(c_str(), i);
    b.append(to.c_str(), to.n_);
    b.append(c_str() + i + from.n_, n_ - i - from.n_);
    return b.str();
}
String String::replaceAll(const String& from, const String& to) const {
    if (from.n_ == 0) return *this;
    StrBuf b;
    int32_t at = 0;
    for (int32_t i = indexOf(from); i >= 0; i = indexOf(from, at)) {
        b.append(c_str() + at, i - at);
        b.append(to.c_str(), to.n_);
        at = i + from.n_;
    }
    b.append(c_str() + at, n_ - at);
    return b.str();
}
String String::padStart(int32_t n, const String& pad) const {
    if (n <= n_ || pad.n_ == 0) return *this;
    StrBuf b;
    for (int32_t k = 0; k < n - n_; k++) b.append(pad.c_str() + (k % pad.n_), 1);
    b.append(c_str(), n_);
    return b.str();
}
String String::padEnd(int32_t n, const String& pad) const {
    if (n <= n_ || pad.n_ == 0) return *this;
    StrBuf b;
    b.append(c_str(), n_);
    for (int32_t k = 0; k < n - n_; k++) b.append(pad.c_str() + (k % pad.n_), 1);
    return b.str();
}
String String::repeat(int32_t n) const {
    StrBuf b;
    for (int32_t k = 0; k < n; k++) b.append(c_str(), n_);
    return b.str();
}
String String::concat(const String& o) const { return cat(*this, o); }

namespace {
uint32_t decodeCodePoint(const char* s, int32_t n, int32_t& i) {
    uint32_t c = (uint8_t)s[i++];
    if (c < 0x80) return c;
    const int extra = c >= 0xF0 ? 3 : c >= 0xE0 ? 2 : c >= 0xC2 ? 1 : 0;
    if (!extra || c >= 0xF5 || n - i < extra) return 0xFFFD;
    c &= (1u << (6 - extra)) - 1;
    for (int j = 0; j < extra; ++j) {
        const uint32_t tail = (uint8_t)s[i + j];
        if ((tail & 0xC0) != 0x80) return 0xFFFD;
        c = (c << 6) | (tail & 0x3F);
    }
    i += extra;
    return c <= 0x10FFFF ? c : 0xFFFD;
}

void appendCodePoint(StrBuf& out, uint32_t c) {
    char bytes[4];
    int n = 0;
    if (c < 0x80) bytes[n++] = (char)c;
    else {
        if (c < 0x800) bytes[n++] = (char)(0xC0 | (c >> 6));
        else {
            if (c < 0x10000) bytes[n++] = (char)(0xE0 | (c >> 12));
            else {
                bytes[n++] = (char)(0xF0 | (c >> 18));
                bytes[n++] = (char)(0x80 | ((c >> 12) & 63));
            }
            bytes[n++] = (char)(0x80 | ((c >> 6) & 63));
        }
        bytes[n++] = (char)(0x80 | (c & 63));
    }
    out.append(bytes, n);
}

bool ascii(const String& s) {
    for (int32_t i = 0; i < s.length(); ++i) if ((uint8_t)s.data()[i] >= 0x80) return false;
    return true;
}
}  // namespace

int32_t String::nextCodePoint(int32_t byte) const {
    decodeCodePoint(s_, n_, byte);
    return byte;
}

int32_t String::jsLength(int32_t end) const {
    int32_t units = 0;
    for (int32_t i = 0; i < n_ && i < end;) units += decodeCodePoint(s_, n_, i) >= 0x10000 ? 2 : 1;
    return units;
}

int32_t String::jsByteOffset(int32_t index) const {
    if (index < 0) return -1;
    int32_t i = 0;
    while (i < n_ && index > 0) {
        const int32_t from = i;
        index -= decodeCodePoint(s_, n_, i) >= 0x10000 ? 2 : 1;
        if (index < 0) return from;
    }
    return index == 0 ? i : -1;
}

std::u16string String::utf16() const {
    std::u16string units;
    units.reserve(n_);
    for (int32_t i = 0; i < n_;) {
        uint32_t c = decodeCodePoint(s_, n_, i);
        if (c >= 0x10000) {
            c -= 0x10000;
            units.push_back((char16_t)(0xD800 + (c >> 10)));
            c = 0xDC00 + (c & 1023);
        }
        units.push_back((char16_t)c);
    }
    return units;
}

String String::fromUtf16(const char16_t* text, size_t length) {
    if (!length) return DSK_STR("");
    StrBuf out;
    for (size_t i = 0; i < length; ++i) {
        uint32_t c = text[i];
        if (c >= 0xD800 && c <= 0xDBFF && i + 1 < length && text[i + 1] >= 0xDC00 && text[i + 1] <= 0xDFFF)
            c = 0x10000 + ((c - 0xD800) << 10) + (text[++i] - 0xDC00);
        appendCodePoint(out, c);
    }
    return out.str();
}

float String::jsCharCodeAt(int32_t index) const {
    if (index < 0 || index >= n_) return NAN;
    for (int32_t i = 0; i < n_;) {
        const uint32_t c = decodeCodePoint(s_, n_, i);
        if (c < 0x10000) {
            if (index-- == 0) return (float)c;
        } else {
            if (index == 0) return (float)(0xD800 + ((c - 0x10000) >> 10));
            if (index == 1) return (float)(0xDC00 + ((c - 0x10000) & 1023));
            index -= 2;
        }
    }
    return NAN;
}

String String::jsCharAt(int32_t i, bool empty) const {
    const float code = jsCharCodeAt(i);
    if (rt::isNaNBits(code)) return empty ? DSK_STR("") : String();
    const auto unit = (char16_t)code;
    return fromUtf16(&unit, 1);
}

int32_t String::jsIndexOf(const String& needle, int32_t from) const {
    if (ascii(*this) && ascii(needle)) return indexOf(needle, std::min(from, n_));
    const auto text = utf16();
    const auto at = text.find(needle.utf16(), std::clamp<int32_t>(from, 0, (int32_t)text.size()));
    return at == std::u16string::npos ? -1 : (int32_t)at;
}

int32_t String::jsLastIndexOf(const String& needle, int32_t from) const {
    if (from == INT_MAX && ascii(*this) && ascii(needle)) return lastIndexOf(needle);
    const auto at = utf16().rfind(needle.utf16(), (size_t)std::max<int32_t>(0, from));
    return at == std::u16string::npos ? -1 : (int32_t)at;
}

bool String::jsStartsWith(const String& needle, int32_t from) const {
    if (from == 0 && ascii(needle)) return startsWith(needle);
    return jsIndexOf(needle, from) == std::clamp<int32_t>(from, 0, jsLength());
}

bool String::jsEndsWith(const String& needle, int32_t end) const {
    if (end == INT_MAX && ascii(needle)) return endsWith(needle);
    const int32_t at = std::clamp<int32_t>(end, 0, jsLength()) - needle.jsLength();
    return at >= 0 && jsIndexOf(needle, at) == at;
}

String String::jsSubstring(int32_t a, int32_t b) const {
    if (ascii(*this)) return substring(a, b);
    const auto units = utf16();
    a = std::clamp<int32_t>(a, 0, (int32_t)units.size());
    b = std::clamp<int32_t>(b, 0, (int32_t)units.size());
    if (a > b) std::swap(a, b);
    return fromUtf16(units.data() + a, b - a);
}

String String::jsSlice(int32_t a, int32_t b) const {
    if (ascii(*this)) return slice(a, b);
    const auto units = utf16();
    const int32_t size = (int32_t)units.size();
    a = std::clamp<int32_t>(a < 0 ? size + a : a, 0, size);
    b = std::clamp<int32_t>(b < 0 ? size + b : b, 0, size);
    return b > a ? fromUtf16(units.data() + a, b - a) : DSK_STR("");
}

String String::jsPad(int32_t n, const String& pad, bool start) const {
    if (ascii(*this) && ascii(pad)) return start ? padStart(n, pad) : padEnd(n, pad);
    auto units = utf16();
    if (n <= (int32_t)units.size() || !pad.length()) return *this;
    const int32_t count = n - (int32_t)units.size();
    auto pattern = pad.utf16();
    std::u16string padding;
    padding.reserve(count);
    for (int32_t i = 0; i < count; ++i) padding.push_back(pattern[i % pattern.size()]);
    units = start ? padding + units : units + padding;
    return fromUtf16(units.data(), units.size());
}

Array<String> rt::split(const String& s, const String& sep, int32_t limit) {
    auto out = Array<String>::create();
    if (limit == 0) return out;
    if (sep.isNull()) { out.push(s); return out; }
    const auto text = s.utf16(), needle = sep.utf16();
    if (needle.empty()) {
        for (size_t i = 0; i < text.size() && (limit < 0 || out.length() < limit); ++i)
            out.push(String::fromUtf16(text.data() + i, 1));
    } else {
        size_t from = 0;
        while (limit < 0 || out.length() < limit) {
            const size_t at = text.find(needle, from);
            out.push(String::fromUtf16(text.data() + from, (at == std::u16string::npos ? text.size() : at) - from));
            if (at == std::u16string::npos) break;
            from = at + needle.size();
        }
    }
    return out;
}

String rt::replaceLiteralFn(const String& s, const String& needle,
                            const std::function<String(const String&, int32_t, const String&)>& fn, bool all) {
    const auto text = s.utf16(), pattern = needle.utf16();
    size_t match = text.find(pattern);
    if (match == std::u16string::npos) return s;
    StrBuf out;
    size_t from = 0;
    const auto append = [&](const String& piece) { out.append(piece.data(), piece.length()); };
    for (;;) {
        append(String::fromUtf16(text.data() + from, match - from));
        append(fn(needle, (int32_t)match, s));
        from = match + pattern.size();
        if (!all || (pattern.empty() && match == text.size())) break;
        match = text.find(pattern, pattern.empty() ? from + 1 : from);
        if (match == std::u16string::npos) break;
    }
    append(String::fromUtf16(text.data() + from, text.size() - from));
    return out.str();
}

void StrBuf::append(const char* s, int32_t n) {
    if (n <= 0) return;
    // A slice can end in a high surrogate and another begin with a low surrogate.
    // Join the pair when concatenating so byte comparisons and hashes stay canonical.
    if (n_ >= 3 && n >= 3) {
        const auto* end = (const uint8_t*)buf() + n_ - 3;
        const auto* next = (const uint8_t*)s;
        if (end[0] == 0xED && (end[1] & 0xF0) == 0xA0 &&
            next[0] == 0xED && (next[1] & 0xF0) == 0xB0) {
            const uint32_t hi = ((end[1] & 15) << 6) | (end[2] & 63);
            const uint32_t lo = ((next[1] & 15) << 6) | (next[2] & 63);
            n_ -= 3;
            appendCodePoint(*this, 0x10000 + (hi << 10) + lo);
            s += 3;
            n -= 3;
            if (n == 0) return;
        }
    }
    if (n_ + n + 1 > cap_) {
        int32_t cap = cap_ * 2;
        while (cap < n_ + n + 1) cap *= 2;
        char* h = (char*)::operator new((size_t)cap);
        memcpy(h, buf(), (size_t)n_);
        if (heap_) ::operator delete(heap_);
        heap_ = h;
        cap_ = cap;
    }
    memcpy((heap_ ? heap_ : local_) + n_, s, (size_t)n);
    n_ += n;
}

// ---------------------------------------------------------------- numbers

int32_t formatNumber(double v, char* out, bool isFloat) {
    if (v != v) return snprintf(out, 32, "NaN");
    if (std::isinf(v)) return snprintf(out, 32, v > 0 ? "Infinity" : "-Infinity");
    if (v == 0) return snprintf(out, 32, "0");
    // shortest digits that read back as the same value (float: <= 9, double: <= 17)
    char e[40];
    int maxP = isFloat ? 9 : 17;
    int p = 1;
    for (; p <= maxP; p++) {
        snprintf(e, sizeof e, "%.*e", p - 1, v);
        if (isFloat ? (strtof(e, nullptr) == (float)v) : (strtod(e, nullptr) == v)) break;
    }
    if (p > maxP) snprintf(e, sizeof e, "%.*e", maxP - 1, v);
    // e = [-]d.ddddde[+-]xx
    bool neg = e[0] == '-';
    const char* q = e + (neg ? 1 : 0);
    char digits[24];
    int k = 0;
    for (; *q && *q != 'e'; q++) if (*q != '.') digits[k++] = *q;
    while (k > 1 && digits[k - 1] == '0') k--;
    digits[k] = 0;
    int exp10 = atoi(q + 1);
    int n = exp10 + 1;  // value = 0.digits * 10^n
    char* o = out;
    if (neg) *o++ = '-';
    if (k <= n && n <= 21) {
        memcpy(o, digits, (size_t)k); o += k;
        for (int i = 0; i < n - k; i++) *o++ = '0';
    } else if (0 < n && n <= 21) {
        memcpy(o, digits, (size_t)n); o += n;
        *o++ = '.';
        memcpy(o, digits + n, (size_t)(k - n)); o += k - n;
    } else if (-6 < n && n <= 0) {
        *o++ = '0'; *o++ = '.';
        for (int i = 0; i < -n; i++) *o++ = '0';
        memcpy(o, digits, (size_t)k); o += k;
    } else {
        *o++ = digits[0];
        if (k > 1) { *o++ = '.'; memcpy(o, digits + 1, (size_t)(k - 1)); o += k - 1; }
        o += snprintf(o, 8, "e%c%d", n - 1 >= 0 ? '+' : '-', std::abs(n - 1));
    }
    *o = 0;
    return (int32_t)(o - out);
}

String numberToString(float v) { char t[32]; int32_t n = formatNumber(v, t); return String(t, n); }
String intToString(int32_t v) { char t[16]; int n = snprintf(t, sizeof t, "%ld", (long)v); return String(t, n); }
String toFixed(float v, int32_t digits) {
    char t[64];
    if (digits < 0) digits = 0;
    if (digits > 20) digits = 20;
    int n = snprintf(t, sizeof t, "%.*f", (int)digits, (double)v);
    if (n > 0 && t[0] == '-') {  // JS: (-0.001).toFixed(2) = "-0.00"; keep C's output
    }
    return String(t, n);
}

namespace rt {
void appendInt(StrBuf& b, long v) { char t[24]; int n = snprintf(t, sizeof t, "%ld", v); b.append(t, n); }
float parseFloat(const String& s) {
    const char* p = s.c_str();
    while (*p == ' ' || *p == '\t' || *p == '\n') p++;
    char* end = nullptr;
    float v = strtof(p, &end);
    return end == p ? NAN : v;
}
float parseInt(const String& s, int32_t radix) {
    const char* p = s.c_str();
    while (*p == ' ' || *p == '\t' || *p == '\n') p++;
    char* end = nullptr;
    long v = strtol(p, &end, radix);
    return end == p ? NAN : (float)v;
}
float toNumber(const String& s) {
    String t = s.trim();
    if (t.length() == 0) return 0;
    char* end = nullptr;
    float v = strtof(t.c_str(), &end);
    return (end && *end == 0) ? v : NAN;
}
}  // namespace rt

}  // namespace dsk
