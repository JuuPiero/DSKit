// DSKit - platform layer: time, debug output, files, screenshots (3DS / host).
#include "dsk/platform.h"
#include <cstdio>
#include <cstring>
#ifdef __3DS__
#include <3ds.h>
#else
#include <chrono>
#endif

namespace dsk {
namespace platform {

static std::vector<std::string>& logLines() {
    static std::vector<std::string> v;
    return v;
}
const std::vector<std::string>& recentLog() { return logLines(); }

static std::string& hostRoot() {
    static std::string r = ".";
    return r;
}
void setHostRomfsRoot(const std::string& root) { hostRoot() = root; }

#ifdef __3DS__
double nowMs() { return (double)svcGetSystemTick() / (double)SYSCLOCK_ARM11 * 1000.0; }
void log(const char* line) {
    svcOutputDebugString(line, (int)strlen(line));
    auto& v = logLines();
    v.push_back(line);
    if (v.size() > 8) v.erase(v.begin());
}
#else
double nowMs() {
    using namespace std::chrono;
    static auto t0 = steady_clock::now();
    return duration<double, std::milli>(steady_clock::now() - t0).count();
}
void log(const char* line) {
    fprintf(stderr, "%s\n", line);
    auto& v = logLines();
    v.push_back(line);
    if (v.size() > 8) v.erase(v.begin());
}
#endif

#ifdef __3DS__
// a screen's framebuffer pixel (x right, y down) as RGB; the framebuffer is stored rotated
// (columns of 240 pixels from the bottom)
static void fbPixel(const u8* fb, GSPGPU_FramebufferFormat f, int x, int y, u8* rgb) {
    int bpp = f == GSP_RGBA8_OES ? 4 : f == GSP_BGR8_OES ? 3 : 2;
    const u8* p = fb + (x * 240 + (239 - y)) * bpp;
    switch (f) {
        case GSP_RGBA8_OES: rgb[0] = p[3]; rgb[1] = p[2]; rgb[2] = p[1]; return;
        case GSP_BGR8_OES: rgb[0] = p[2]; rgb[1] = p[1]; rgb[2] = p[0]; return;
        case GSP_RGB565_OES: {
            u16 v = (u16)(p[0] | (p[1] << 8));
            rgb[0] = (u8)(((v >> 11) & 31) * 255 / 31); rgb[1] = (u8)(((v >> 5) & 63) * 255 / 63); rgb[2] = (u8)((v & 31) * 255 / 31);
            return;
        }
        case GSP_RGB5_A1_OES: {
            u16 v = (u16)(p[0] | (p[1] << 8));
            rgb[0] = (u8)(((v >> 11) & 31) * 255 / 31); rgb[1] = (u8)(((v >> 6) & 31) * 255 / 31); rgb[2] = (u8)(((v >> 1) & 31) * 255 / 31);
            return;
        }
        default: {
            u16 v = (u16)(p[0] | (p[1] << 8));
            rgb[0] = (u8)(((v >> 12) & 15) * 17); rgb[1] = (u8)(((v >> 8) & 15) * 17); rgb[2] = (u8)(((v >> 4) & 15) * 17);
            return;
        }
    }
}

bool saveScreenshot(const char* path) {
    const int W = 400, H = 480;
    std::vector<u8> img((size_t)W * H * 3, 0);
    for (int s = 0; s < 2; s++) {
        gfxScreen_t scr = s ? GFX_BOTTOM : GFX_TOP;
        u16 fw = 0, fh = 0;
        const u8* fb = gfxGetFramebuffer(scr, GFX_LEFT, &fw, &fh);
        if (!fb) continue;
        GSPGPU_FramebufferFormat f = gfxGetScreenFormat(scr);
        int sw = s ? 320 : 400, ox = s ? 40 : 0, oy = s ? 240 : 0;
        for (int y = 0; y < 240; y++)
            for (int x = 0; x < sw && x < fh; x++) fbPixel(fb, f, x, y, &img[((size_t)(oy + y) * W + ox + x) * 3]);
    }
    FILE* out = fopen(path, "wb");
    if (!out) return false;
    u8 hdr[54] = {'B', 'M'};
    u32 size = 54 + (u32)img.size();
    auto put32 = [&](int at, u32 v) { hdr[at] = v & 255; hdr[at + 1] = (v >> 8) & 255; hdr[at + 2] = (v >> 16) & 255; hdr[at + 3] = v >> 24; };
    put32(2, size); put32(10, 54); put32(14, 40); put32(18, W); put32(22, (u32)H);
    hdr[26] = 1; hdr[28] = 24; put32(34, (u32)img.size());
    fwrite(hdr, 1, 54, out);
    std::vector<u8> row((size_t)W * 3);
    for (int y = H - 1; y >= 0; y--) {  // bottom-up rows, BGR
        for (int x = 0; x < W; x++) {
            const u8* p = &img[((size_t)y * W + x) * 3];
            row[x * 3] = p[2]; row[x * 3 + 1] = p[1]; row[x * 3 + 2] = p[0];
        }
        fwrite(row.data(), 1, row.size(), out);
    }
    fclose(out);
    return true;
}
#else
bool saveScreenshot(const char*) { return false; }
#endif

bool readFile(const char* path, std::vector<uint8_t>& out) {
    std::string p = path;
#ifndef __3DS__
    if (p.rfind("romfs:/", 0) == 0) p = hostRoot() + "/" + p.substr(7);
#endif
    FILE* f = fopen(p.c_str(), "rb");
    if (!f) return false;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    out.resize(n > 0 ? (size_t)n : 0);
    size_t got = n > 0 ? fread(out.data(), 1, (size_t)n, f) : 0;
    fclose(f);
    return got == out.size();
}

std::string resolvePath(const char* path) {
    std::string p = path;
#ifndef __3DS__
    if (p.rfind("romfs:/", 0) == 0) p = hostRoot() + "/" + p.substr(7);
#endif
    return p;
}

}  // namespace platform
}  // namespace dsk
