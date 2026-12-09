// JavaScript Date arithmetic on time values (double milliseconds since 1970-01-01 UTC, NaN = invalid date):
// ECMAScript's MakeDay / MakeTime / TimeClip, local time, the getters / setters, Date.parse (ISO formats) and the
// string forms. Header-only and free of any runtime's types: a runtime's Date class (dsk/lang.h, an engine's own
// copy) keeps one double and calls these.
//
// Local time: on the 3DS the console clock has no time zone — local time IS the clock (offset 0, like JavaScript
// running with TZ=UTC); elsewhere (host tests) the C library's zone. Strings follow V8 with the en-US locale.
#pragma once
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <ctime>
#ifdef __3DS__
#include <sys/time.h>
#else
#include <chrono>
#endif

namespace dsk {
namespace jsdate {

// field order of the setters (setFullYear(y, m, d), setHours(h, m, s, ms)...)
enum Field : int32_t { Year = 0, Month = 1, Day = 2, Hours = 3, Minutes = 4, Seconds = 5, Millis = 6, WeekDay = 7 };

constexpr double kMsPerDay = 86400000.0;

// NaN tests by the bits: the 3DS build uses -ffast-math (std::isnan folds to false)
inline bool isNaN(double v) {
    uint64_t b;
    memcpy(&b, &v, 8);
    return (b & 0x7ff0000000000000ull) == 0x7ff0000000000000ull && (b & 0x000fffffffffffffull) != 0;
}
inline double nan() { uint64_t b = 0x7ff8000000000000ull; double v; memcpy(&v, &b, 8); return v; }
inline bool finite(double v) { uint64_t b; memcpy(&b, &v, 8); return (b & 0x7ff0000000000000ull) != 0x7ff0000000000000ull; }

/** Date.now() */
inline double nowMs() {
#ifdef __3DS__
    struct timeval tv;  // libctru: the console clock (local time, no zone)
    gettimeofday(&tv, nullptr);
    return (double)tv.tv_sec * 1000.0 + (double)(tv.tv_usec / 1000);
#else
    return (double)std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
#endif
}

// days since 1970-01-01 of a proleptic Gregorian date (month 1..12), and back (H. Hinnant's algorithms)
inline double daysFromCivil(double y, int32_t m, int32_t d) {
    y -= m <= 2;
    const double era = std::floor(y / 400);
    const double yoe = y - era * 400;                                        // [0, 399]
    const double doy = std::floor((153.0 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;  // [0, 365]
    const double doe = yoe * 365 + std::floor(yoe / 4) - std::floor(yoe / 100) + doy;  // [0, 146096]
    return era * 146097 + doe - 719468;
}
inline void civilFromDays(double z, double& y, int32_t& m, int32_t& d) {
    z += 719468;
    const double era = std::floor(z / 146097);
    const double doe = z - era * 146097;
    const double yoe = std::floor((doe - std::floor(doe / 1460) + std::floor(doe / 36524) - std::floor(doe / 146096)) / 365);
    const double doy = doe - (365 * yoe + std::floor(yoe / 4) - std::floor(yoe / 100));
    const double mp = std::floor((5 * doy + 2) / 153);
    d = (int32_t)(doy - std::floor((153 * mp + 2) / 5) + 1);
    m = (int32_t)(mp < 10 ? mp + 3 : mp - 9);
    y = yoe + era * 400 + (m <= 2);
}

inline double toInteger(double v) { return isNaN(v) ? 0 : std::trunc(v); }
/** ECMAScript MakeDay(year, month 0-based, date) + MakeTime + MakeDate (fields may overflow: month 13 = next year) */
inline double makeDate(double y, double mo, double d, double h, double mi, double s, double ms) {
    if (!finite(y) || !finite(mo) || !finite(d) || !finite(h) || !finite(mi) || !finite(s) || !finite(ms)) return nan();
    y = toInteger(y); mo = toInteger(mo); d = toInteger(d);
    const double ym = y + std::floor(mo / 12);
    const double mn = mo - std::floor(mo / 12) * 12;
    const double day = daysFromCivil(ym, (int32_t)mn + 1, 1) + d - 1;
    const double time = toInteger(h) * 3600000.0 + toInteger(mi) * 60000.0 + toInteger(s) * 1000.0 + toInteger(ms);
    return day * kMsPerDay + time;
}
/** TimeClip */
inline double clip(double t) {
    if (!finite(t) || std::fabs(t) > 8.64e15) return nan();
    return std::trunc(t) + 0.0;  // (-0 → +0)
}

/** milliseconds to add to UTC time t for local time (LocalTZA) */
inline double zoneOffsetMs(double t) {
#ifdef __3DS__
    (void)t;
    return 0;
#else
    if (!finite(t)) return 0;
    double secs = std::floor(t / 1000);
    if (secs < 0) secs = 0;                      // the C library refuses times before 1970 on some systems
    if (secs > 32503680000.0) secs = 32503680000.0;
    time_t tt = (time_t)secs;
    struct tm lt;
#ifdef _WIN32
    if (localtime_s(&lt, &tt)) return 0;
#else
    if (!localtime_r(&tt, &lt)) return 0;
#endif
    const double local = (daysFromCivil(lt.tm_year + 1900.0, lt.tm_mon + 1, lt.tm_mday) * 86400.0 + lt.tm_hour * 3600.0 + lt.tm_min * 60.0 + lt.tm_sec);
    return (local - secs) * 1000.0;
#endif
}
inline double localTime(double t) { return t + zoneOffsetMs(t); }
/** UTC(t) of a local time value */
inline double utcOf(double local) {
    const double guess = local - zoneOffsetMs(local);
    return local - zoneOffsetMs(guess);
}

/** the fields of a time value (local or UTC): Year, Month (0-11), Day (1-31), Hours, Minutes, Seconds, Millis, WeekDay */
inline void split(double t, double f[8]) {
    const double day = std::floor(t / kMsPerDay);
    double ms = t - day * kMsPerDay;
    int32_t m, d;
    civilFromDays(day, f[Year], m, d);
    f[Month] = m - 1;
    f[Day] = d;
    f[Hours] = std::floor(ms / 3600000.0); ms -= f[Hours] * 3600000.0;
    f[Minutes] = std::floor(ms / 60000.0); ms -= f[Minutes] * 60000.0;
    f[Seconds] = std::floor(ms / 1000.0); ms -= f[Seconds] * 1000.0;
    f[Millis] = ms;
    double wd = std::fmod(day + 4, 7.0);
    f[WeekDay] = wd < 0 ? wd + 7 : wd;
}

/** getFullYear / getUTCMonth... */
inline double get(double t, int32_t field, bool utc) {
    if (isNaN(t)) return nan();
    double f[8];
    split(utc ? t : localTime(t), f);
    return f[field];
}

/** setFullYear(y, m?, d?) / setUTCHours(h, m?, s?, ms?)...: replaces `count` fields from `first` */
inline double set(double t, int32_t first, int32_t count, const double* v, bool utc) {
    double f[8];
    if (isNaN(t)) {
        if (first != Year) return nan();
        split(0, f);  // setFullYear on an invalid date starts from +0 (taken as the local fields)
    } else split(utc ? t : localTime(t), f);
    for (int32_t i = 0; i < count; i++) f[first + i] = v[i];
    const double local = makeDate(f[Year], f[Month], f[Day], f[Hours], f[Minutes], f[Seconds], f[Millis]);
    return clip(utc ? local : utcOf(local));
}

/** new Date(y, m, d?, h?, mi?, s?, ms?) (local; years 0-99 = 1900-1999) */
inline double fromLocalParts(double y, double mo, double d, double h, double mi, double s, double ms) {
    if (finite(y)) {
        const double yi = toInteger(y);
        if (yi >= 0 && yi <= 99) y = 1900 + yi;
    }
    const double local = makeDate(y, mo, d, h, mi, s, ms);
    return clip(utcOf(local));
}
/** Date.UTC(...) */
inline double fromUTCParts(double y, double mo, double d, double h, double mi, double s, double ms) {
    if (finite(y)) {
        const double yi = toInteger(y);
        if (yi >= 0 && yi <= 99) y = 1900 + yi;
    }
    return clip(makeDate(y, mo, d, h, mi, s, ms));
}

/** Date.parse: the ISO format (date only = UTC, date-time without an offset = local; ' ' accepted for 'T'); NaN otherwise */
inline double parse(const char* s, int32_t n) {
    int32_t i = 0;
    auto digits = [&](int32_t count, double& out) -> bool {
        if (i + count > n) return false;
        double v = 0;
        for (int32_t k = 0; k < count; k++) {
            const char c = s[i + k];
            if (c < '0' || c > '9') return false;
            v = v * 10 + (c - '0');
        }
        out = v;
        i += count;
        return true;
    };
    while (i < n && (s[i] == ' ' || s[i] == '\t')) i++;
    while (n > i && (s[n - 1] == ' ' || s[n - 1] == '\t')) n--;
    double y = 0, mo = 1, d = 1, h = 0, mi = 0, sec = 0, ms = 0;
    if (i < n && (s[i] == '+' || s[i] == '-')) {
        const bool neg = s[i++] == '-';
        if (!digits(6, y)) return nan();
        if (neg) { if (y == 0) return nan(); y = -y; }
    } else if (!digits(4, y)) return nan();
    bool dateOnly = true;
    if (i < n && s[i] == '-') {
        i++;
        if (!digits(2, mo) || mo < 1 || mo > 12) return nan();
        if (i < n && s[i] == '-') {
            i++;
            if (!digits(2, d) || d < 1 || d > 31) return nan();
        }
    }
    bool hasZone = false;
    double zone = 0;
    if (i < n && (s[i] == 'T' || s[i] == 't' || s[i] == ' ')) {
        dateOnly = false;
        i++;
        if (!digits(2, h) || i >= n || s[i] != ':') return nan();
        i++;
        if (!digits(2, mi)) return nan();
        if (i < n && s[i] == ':') {
            i++;
            if (!digits(2, sec)) return nan();
            if (i < n && (s[i] == '.' || s[i] == ',')) {
                i++;
                double scale = 100;
                int32_t count = 0;
                while (i < n && s[i] >= '0' && s[i] <= '9') { ms += (s[i] - '0') * scale; scale /= 10; i++; count++; }
                if (!count) return nan();
                ms = std::floor(ms);
            }
        }
        if (h > 24 || mi > 59 || sec > 59 || (h == 24 && (mi > 0 || sec > 0 || ms > 0))) return nan();
        if (i < n && (s[i] == 'Z' || s[i] == 'z')) { hasZone = true; i++; }
        else if (i < n && (s[i] == '+' || s[i] == '-')) {
            const double sign = s[i++] == '-' ? -1 : 1;
            double zh, zm = 0;
            if (!digits(2, zh)) return nan();
            if (i < n && s[i] == ':') i++;
            if (!digits(2, zm) || zh > 23 || zm > 59) return nan();
            hasZone = true;
            zone = sign * (zh * 60 + zm) * 60000.0;
        }
    }
    if (i != n) return nan();
    const double t = makeDate(y, mo - 1, d, h, mi, sec, ms);
    if (dateOnly || hasZone) return clip(t - zone);
    return clip(utcOf(t));
}

static const char* const kWeekDays[7] = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
static const char* const kMonths[12] = { "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" };

inline int32_t yearText(double y, char* out, bool iso) {
    if (iso && (y < 0 || y > 9999)) return snprintf(out, 16, "%c%06ld", y < 0 ? '-' : '+', (long)std::fabs(y));
    if (y < 0) return snprintf(out, 16, "-%06ld", (long)-y);
    return snprintf(out, 16, "%04ld", (long)y);
}

// string forms; every out buffer: 96 bytes. An invalid date gives "Invalid Date" (JavaScript's toISOString throws).
// ToString / TimeString name the zone only when it is UTC (always on the 3DS: "GMT+0000 (Coordinated Universal Time)")
enum Format : int32_t { ISO, DateString, UTCString, LocaleString, LocaleDateString, LocaleTimeString, ToString, TimeString };
inline int32_t format(double t, int32_t kind, char* out) {
    if (isNaN(t)) return snprintf(out, 96, "Invalid Date");
    double f[8];
    split(kind == ISO || kind == UTCString ? t : localTime(t), f);
    char y[16];
    yearText(f[Year], y, kind == ISO);
    const int32_t mo = (int32_t)f[Month], d = (int32_t)f[Day], h = (int32_t)f[Hours], mi = (int32_t)f[Minutes], s = (int32_t)f[Seconds];
    const int32_t wd = (int32_t)f[WeekDay];
    // en-US: "3/5/2024, 10:20:30 AM" (a plain space before AM / PM, like Node / V8 today)
    const char* ampm = h < 12 ? " AM" : " PM";
    const int32_t h12 = h % 12 == 0 ? 12 : h % 12;
    char zone[64];
    if (kind == ToString || kind == TimeString) {
        const long off = (long)(zoneOffsetMs(t) / 60000.0), a = off < 0 ? -off : off;
        snprintf(zone, sizeof zone, "GMT%c%02ld%02ld%s", off < 0 ? '-' : '+', a / 60, a % 60, off ? "" : " (Coordinated Universal Time)");
    }
    switch (kind) {
        case ToString: return snprintf(out, 96, "%s %s %02ld %s %02ld:%02ld:%02ld %s", kWeekDays[wd], kMonths[mo], (long)d, y, (long)h, (long)mi, (long)s, zone);
        case TimeString: return snprintf(out, 96, "%02ld:%02ld:%02ld %s", (long)h, (long)mi, (long)s, zone);
        case ISO: return snprintf(out, 96, "%s-%02ld-%02ldT%02ld:%02ld:%02ld.%03ldZ", y, (long)mo + 1, (long)d, (long)h, (long)mi, (long)s, (long)f[Millis]);
        case DateString: return snprintf(out, 96, "%s %s %02ld %s", kWeekDays[wd], kMonths[mo], (long)d, y);
        case UTCString: return snprintf(out, 96, "%s, %02ld %s %s %02ld:%02ld:%02ld GMT", kWeekDays[wd], (long)d, kMonths[mo], y, (long)h, (long)mi, (long)s);
        case LocaleDateString: return snprintf(out, 96, "%ld/%ld/%ld", (long)mo + 1, (long)d, (long)f[Year]);
        case LocaleTimeString: return snprintf(out, 96, "%ld:%02ld:%02ld%s", (long)h12, (long)mi, (long)s, ampm);
        default: return snprintf(out, 96, "%ld/%ld/%ld, %ld:%02ld:%02ld%s", (long)mo + 1, (long)d, (long)f[Year], (long)h12, (long)mi, (long)s, ampm);
    }
}

}  // namespace jsdate
}  // namespace dsk
