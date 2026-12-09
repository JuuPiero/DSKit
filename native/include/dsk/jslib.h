// Character-level helpers of JavaScript built-ins shared by every runtime's String / number code (no runtime types):
// Number.prototype.toPrecision / toExponential, String.prototype.localeCompare (ICU root order for ASCII),
// trimStart / trimEnd ranges, String.fromCharCode / fromCodePoint encoding.
#pragma once
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

namespace dsk {
namespace jslib {

inline bool nanBits(double v) { uint64_t b; memcpy(&b, &v, 8); return (b & 0x7ff0000000000000ull) == 0x7ff0000000000000ull && (b & 0x000fffffffffffffull) != 0; }
inline bool infBits(double v) { uint64_t b; memcpy(&b, &v, 8); return (b & 0x7fffffffffffffffull) == 0x7ff0000000000000ull; }

/** NaN / Infinity / -Infinity text (0 when v is finite) */
inline int32_t specialText(double v, char* out) {
    if (nanBits(v)) { memcpy(out, "NaN", 4); return 3; }
    if (infBits(v)) { if (v < 0) { memcpy(out, "-Infinity", 10); return 9; } memcpy(out, "Infinity", 9); return 8; }
    return 0;
}

/**
 * The first p significant decimal digits of |v| (> 0) rounded half up like ECMAScript's toPrecision ("if there are
 * two such n, pick the larger"), and the decimal exponent of the first digit. p <= 17 exact (more: zeros).
 */
inline void roundDigits(double v, int32_t p, char* digits, int32_t& exp) {
    char t[40];
    snprintf(t, sizeof t, "%.16e", std::fabs(v));  // d.dddddddddddddddde±x: 17 digits, enough to see a float's ties
    char all[18];
    int32_t n = 0;
    for (const char* c = t; *c && *c != 'e'; c++) if (*c >= '0' && *c <= '9') all[n++] = *c;
    exp = (int32_t)strtol(strchr(t, 'e') + 1, nullptr, 10);
    for (int32_t i = 0; i < p; i++) digits[i] = i < n ? all[i] : '0';
    if (p < n && all[p] >= '5') {
        int32_t i = p - 1;
        while (i >= 0 && digits[i] == '9') digits[i--] = '0';
        if (i >= 0) digits[i]++;
        else {
            memmove(digits + 1, digits, (size_t)p - 1);
            digits[0] = '1';
            exp++;
        }
    }
    digits[p] = 0;
}

inline int32_t expText(int32_t e, char* out) { return snprintf(out, 16, "e%c%ld", e < 0 ? '-' : '+', (long)(e < 0 ? -e : e)); }

/** Number.prototype.toPrecision(p), p in 1..100 (out: 128 bytes) */
inline int32_t toPrecision(double v, int32_t p, char* out) {
    if (int32_t s = specialText(v, out)) return s;
    if (p < 1) p = 1;
    if (p > 100) p = 100;
    int32_t o = 0;
    if (v < 0) out[o++] = '-';
    char d[104];
    int32_t e = 0;
    if (v == 0) { for (int32_t i = 0; i < p; i++) d[i] = '0'; d[p] = 0; }
    else roundDigits(v, p, d, e);
    if (v != 0 && (e < -6 || e >= p)) {
        out[o++] = d[0];
        if (p > 1) { out[o++] = '.'; memcpy(out + o, d + 1, (size_t)p - 1); o += p - 1; }
        return o + expText(e, out + o);
    }
    if (e >= 0) {
        memcpy(out + o, d, (size_t)e + 1); o += e + 1;
        if (p > e + 1) { out[o++] = '.'; memcpy(out + o, d + e + 1, (size_t)(p - e - 1)); o += p - e - 1; }
    } else {
        out[o++] = '0'; out[o++] = '.';
        for (int32_t i = 0; i < -e - 1; i++) out[o++] = '0';
        memcpy(out + o, d, (size_t)p); o += p;
    }
    out[o] = 0;
    return o;
}

/** Number.prototype.toExponential(fractionDigits) (fractionDigits < 0: as many digits as the float needs; out: 128 bytes) */
inline int32_t toExponential(float v, int32_t fd, char* out) {
    if (int32_t s = specialText(v, out)) return s;
    if (fd > 100) fd = 100;
    char d[104];
    int32_t e = 0;
    if (fd < 0) {
        // the shortest digits that read back as the same float
        fd = 0;
        if (v != 0)
            for (int32_t p = 1; p <= 9; p++) {
                roundDigits(v, p, d, e);
                char t[48];
                snprintf(t, sizeof t, "%c.%se%ld", d[0], d + 1, (long)e);
                if ((float)strtod(t, nullptr) == std::fabs(v)) { fd = p - 1; break; }
            }
    }
    int32_t o = 0;
    if (v < 0) out[o++] = '-';
    if (v == 0) { for (int32_t i = 0; i <= fd; i++) d[i] = '0'; d[fd + 1] = 0; e = 0; }
    else roundDigits(v, fd + 1, d, e);
    out[o++] = d[0];
    if (fd > 0) { out[o++] = '.'; memcpy(out + o, d + 1, (size_t)fd); o += fd; }
    return o + expText(e, out + o);
}

/**
 * Primary weight of an ASCII byte in ICU's root collation (what V8's localeCompare uses for en-US): white space,
 * punctuation and symbols in CLDR order, then digits, then letters (case-insensitive); other bytes after them.
 */
inline int32_t rootWeight(unsigned char c) {
    static const char order[] = "\t\n\v\f\r _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz";
    if (c >= 'A' && c <= 'Z') c = (unsigned char)(c + 32);
    if (c < 128) {
        const char* p = strchr(order, c);
        if (p && c) return (int32_t)(p - order) + 1;
    }
    return 1000 + c;
}
/** String.prototype.localeCompare: -1 / 0 / 1 (primary level first, then lower case before upper case) */
inline int32_t localeCompare(const char* a, int32_t na, const char* b, int32_t nb) {
    for (int32_t i = 0; i < na && i < nb; i++) {
        const int32_t wa = rootWeight((unsigned char)a[i]), wb = rootWeight((unsigned char)b[i]);
        if (wa != wb) return wa < wb ? -1 : 1;
    }
    if (na != nb) return na < nb ? -1 : 1;
    for (int32_t i = 0; i < na; i++) {
        const bool ua = a[i] >= 'A' && a[i] <= 'Z', ub = b[i] >= 'A' && b[i] <= 'Z';
        if (ua != ub) return ua ? 1 : -1;
    }
    return 0;
}

inline bool jsSpace(const char* p, int32_t i, int32_t n, int32_t& len) {
    const unsigned char c = (unsigned char)p[i];
    len = 1;
    if (c == ' ' || (c >= '\t' && c <= '\r')) return true;
    // U+00A0, U+FEFF, U+2028 / U+2029, U+3000, U+1680, U+2000..U+200A, U+202F, U+205F
    if (c == 0xC2 && i + 1 < n && (unsigned char)p[i + 1] == 0xA0) { len = 2; return true; }
    if (c == 0xEF && i + 2 < n && (unsigned char)p[i + 1] == 0xBB && (unsigned char)p[i + 2] == 0xBF) { len = 3; return true; }
    if (c == 0xE3 && i + 2 < n && (unsigned char)p[i + 1] == 0x80 && (unsigned char)p[i + 2] == 0x80) { len = 3; return true; }
    if (c == 0xE1 && i + 2 < n && (unsigned char)p[i + 1] == 0x9A && (unsigned char)p[i + 2] == 0x80) { len = 3; return true; }
    if (c == 0xE2 && i + 2 < n) {
        const unsigned char c1 = (unsigned char)p[i + 1], c2 = (unsigned char)p[i + 2];
        if ((c1 == 0x80 && (c2 <= 0x8A || c2 == 0xA8 || c2 == 0xA9 || c2 == 0xAF)) || (c1 == 0x81 && c2 == 0x9F)) { len = 3; return true; }
    }
    return false;
}
/** the [a, b) byte range left by trimStart (start), trimEnd (end) or trim (both) — JavaScript's white space set */
inline void trimRange(const char* p, int32_t n, bool start, bool end, int32_t& a, int32_t& b) {
    a = 0;
    b = n;
    int32_t len;
    if (start) while (a < b && jsSpace(p, a, b, len)) a += len;
    if (end)
        while (b > a) {
            int32_t i = b - 1;
            while (i > a && ((unsigned char)p[i] & 0xC0) == 0x80) i--;  // start of the last character
            if (!jsSpace(p, i, b, len) || i + len != b) break;
            b = i;
        }
}

/** UTF-8 bytes of a code point (out: 4 bytes; lone surrogates as themselves, like WTF-8) */
inline int32_t encodeUtf8(uint32_t c, char* out) {
    if (c < 0x80) { out[0] = (char)c; return 1; }
    if (c < 0x800) { out[0] = (char)(0xC0 | (c >> 6)); out[1] = (char)(0x80 | (c & 63)); return 2; }
    if (c < 0x10000) { out[0] = (char)(0xE0 | (c >> 12)); out[1] = (char)(0x80 | ((c >> 6) & 63)); out[2] = (char)(0x80 | (c & 63)); return 3; }
    out[0] = (char)(0xF0 | (c >> 18)); out[1] = (char)(0x80 | ((c >> 12) & 63)); out[2] = (char)(0x80 | ((c >> 6) & 63)); out[3] = (char)(0x80 | (c & 63));
    return 4;
}

/** ToUint16 / ToUint32 of a JavaScript number (for fromCharCode, clz32, imul) */
inline uint32_t toUint32(double v) {
    if (nanBits(v) || infBits(v)) return 0;
    double m = std::fmod(std::trunc(v), 4294967296.0);
    if (m < 0) m += 4294967296.0;
    return (uint32_t)m;
}
inline int32_t clz32(double v) { const uint32_t u = toUint32(v); return u ? __builtin_clz(u) : 32; }
inline int32_t imul(double a, double b) { return (int32_t)(toUint32(a) * toUint32(b)); }

}  // namespace jslib
}  // namespace dsk
