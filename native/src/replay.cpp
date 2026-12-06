// DSKit - scripted input (see dsk/replay.h).
#include "dsk/replay.h"
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>
#include "dsk/platform.h"
#ifdef __3DS__
#include <3ds.h>
#endif

namespace dsk {
namespace replay {

struct Line { int from, to; uint32_t mask; bool touch; float x0, y0, x1, y1; };

static std::string& file() {
    static std::string f = "romfs:/input.txt";
    return f;
}
static bool g_loaded = false;
static int g_frame = 0;

void setFile(const char* path) {
    file() = path;
    g_loaded = false;
}

static std::vector<Line>& lines() {
    static std::vector<Line> r;
    if (!g_loaded) {
        g_loaded = true;
        r.clear();
        std::vector<uint8_t> bytes;
        if (platform::readFile(file().c_str(), bytes)) {
            bytes.push_back(0);
            const char* p = (const char*)bytes.data();
            while (*p) {
                const char* eol = strchr(p, '\n');
                std::string line(p, eol ? (size_t)(eol - p) : strlen(p));
                int a, b, x0, y0, x1, y1;
                unsigned m;
                int k = sscanf(line.c_str(), "%d %d %x %d %d %d %d", &a, &b, &m, &x0, &y0, &x1, &y1);
                if (k >= 3) r.push_back({a, b, (uint32_t)m, k == 7, (float)x0, (float)y0, (float)x1, (float)y1});
                if (!eol) break;
                p = eol + 1;
            }
        }
    }
    return r;
}

void nextFrame() { g_frame++; }
int frame() { return g_frame; }

uint32_t mask(bool* touch, float* x, float* y) {
    uint32_t m = 0;
    for (const Line& l : lines())
        if (g_frame >= l.from && g_frame < l.to) {
            m |= l.mask;
            if (l.touch && touch) {
                float t = l.to - 1 > l.from ? (float)(g_frame - l.from) / (float)(l.to - 1 - l.from) : 0;
                *touch = true;
                if (x) *x = l.x0 + (l.x1 - l.x0) * t;
                if (y) *y = l.y0 + (l.y1 - l.y0) * t;
            }
        }
    return m;
}

uint32_t heldWithReplay(bool* touching, float* x, float* y) {
    bool rt = false;
    float rx = 0, ry = 0;
    uint32_t held = mask(&rt, &rx, &ry) & ~(HOME | LID);
#ifdef __3DS__
    held |= hidKeysHeld();
    if (rt) held |= KEY_TOUCH;
    bool t = (held & KEY_TOUCH) != 0;
    if (rt) {
        *x = rx;
        *y = ry;
    } else if (t) {
        touchPosition tp;
        hidTouchRead(&tp);
        *x = (float)tp.px;
        *y = (float)tp.py;
    }
    *touching = t;
#else
    *touching = rt;
    if (rt) {
        *x = rx;
        *y = ry;
    }
#endif
    return held;
}

}  // namespace replay
}  // namespace dsk
