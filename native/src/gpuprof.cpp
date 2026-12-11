// DSKit - GPU frame-time log for real hardware (see dsk/gpuprof.h). Compiled into every app; empty unless the build
// defines DSK_GPU_PROFILE (it then needs Opengl3DS's gl3ds.h: gl3dsGpuProfile / gl3dsGetGpuFrame).
#include "dsk/gpuprof.h"
#if defined(__3DS__) && defined(DSK_GPU_PROFILE)
#include <3ds.h>
#include <algorithm>
#include <cstdio>
#include <cstring>
#include <gl3ds.h>

namespace dsk {
namespace gpuprof {

namespace {

char g_path[128] = "sdmc:/dsk_gpu.log";
float g_interval = 1.0f;
bool g_on = false;
float g_lastGpu = 0;

constexpr double kTicksPerMs = SYSCLOCK_ARM11 / 1000.0;
constexpr double kWarmupMs = 2000;  // the summary skips the first 2 s (loading, first uploads)

struct Section {
    const char* label;  // interned by Opengl3DS: compared by pointer
    double ms;
    unsigned lists, fills, copies;
};
constexpr int kSections = 32;

// 0.1 ms bins up to 250 ms (the last bin collects the rest)
constexpr int kBins = 2500;
struct Histogram {
    unsigned bins[kBins];
    unsigned count;
    float max;
    double sum;
    void add(float ms) {
        int b = (int)(ms * 10.0f);
        bins[b < 0 ? 0 : b >= kBins ? kBins - 1 : b]++;
        count++;
        sum += ms;
        if (ms > max) max = ms;
    }
    float percentile(float p) const {
        if (!count) return 0;
        unsigned want = (unsigned)(p * (float)count + 0.5f), seen = 0;
        if (want < 1) want = 1;
        for (int b = 0; b < kBins; b++) {
            seen += bins[b];
            if (seen >= want) return std::min((b + 0.5f) * 0.1f, max);
        }
        return max;
    }
};

struct Stats {
    unsigned frames, gpuFrames, incomplete;
    double cpu, gpu, present, submit, runs;
    float cpuMax, gpuMax, frameMax;
    Section sections[kSections];
    int sectionCount;
    void add(const gl3dsGpuFrame& f) {
        gpuFrames++;
        gpu += f.gpuMs;
        present += f.presentMs;
        submit += f.submitMs;
        runs += f.runs;
        if (f.gpuMs > gpuMax) gpuMax = f.gpuMs;
        if (!f.complete) incomplete++;
        for (unsigned i = 0; i < f.sectionCount; i++) {
            const gl3dsGpuSection& s = f.sections[i];
            Section* d = nullptr;
            for (int k = 0; k < sectionCount && !d; k++)
                if (sections[k].label == s.label) d = &sections[k];
            if (!d && sectionCount < kSections) {
                d = &sections[sectionCount++];
                *d = {s.label, 0, 0, 0, 0};
            }
            if (!d) continue;
            d->ms += s.ms;
            d->lists += s.lists;
            d->fills += s.fills;
            d->copies += s.copies;
        }
    }
};

Stats g_win, g_all;
Histogram g_hCpu, g_hGpu, g_hFrame;
uint64_t g_start = 0, g_winStart = 0, g_lastFrame = 0;

void writeLine(const char* line) {
    if (FILE* f = std::fopen(g_path, "a")) {
        std::fprintf(f, "%s\n", line);
        std::fclose(f);
    }
}

// "<head> | label ms (n lists, f fills, c copies) | ..." (largest first)
void appendSections(char* line, size_t size, const Stats& s, unsigned frames) {
    if (!frames) return;
    int order[kSections];
    for (int i = 0; i < s.sectionCount; i++) order[i] = i;
    std::sort(order, order + s.sectionCount, [&](int a, int b) { return s.sections[a].ms > s.sections[b].ms; });
    for (int k = 0; k < s.sectionCount; k++) {
        const Section& x = s.sections[order[k]];
        size_t n = std::strlen(line);
        if (n + 8 >= size) break;
        std::snprintf(line + n, size - n, " | %s %.2f (%.1f lists", x.label, x.ms / frames, (double)x.lists / frames);
        n = std::strlen(line);
        if (x.fills) std::snprintf(line + n, size - n, ", %.1f fills", (double)x.fills / frames), n = std::strlen(line);
        if (x.copies) std::snprintf(line + n, size - n, ", %.1f copies", (double)x.copies / frames), n = std::strlen(line);
        std::snprintf(line + n, size - n, ")");
    }
}

void flushWindow(uint64_t now) {
    const double wallMs = (double)(now - g_winStart) / kTicksPerMs;
    const Stats& s = g_win;
    char line[1024];
    const double cpu = s.frames ? s.cpu / s.frames : 0, gpu = s.gpuFrames ? s.gpu / s.gpuFrames : 0;
    g_lastGpu = (float)gpu;
    std::snprintf(line, sizeof line,
                  "t=%.1f frames=%u fps=%.1f frame=%.2f/%.2f cpu=%.2f/%.2f gpu=%.2f/%.2f present=%.2f submit=%.2f runs=%.1f bound=%s%s",
                  (double)(now - g_start) / kTicksPerMs / 1000.0, s.frames, s.frames ? s.frames * 1000.0 / wallMs : 0.0,
                  s.frames ? wallMs / s.frames : 0.0, (double)s.frameMax, cpu, (double)s.cpuMax, gpu, (double)s.gpuMax,
                  s.gpuFrames ? s.present / s.gpuFrames : 0.0, s.gpuFrames ? s.submit / s.gpuFrames : 0.0,
                  s.gpuFrames ? s.runs / s.gpuFrames : 0.0, gpu > cpu ? "GPU" : "CPU", s.incomplete ? " (incomplete frames)" : "");
    appendSections(line, sizeof line, s, s.gpuFrames);
    writeLine(line);
    std::memset(&g_win, 0, sizeof g_win);
    g_winStart = now;
}

}  // namespace

void begin(const char* path, float intervalSec) {
    std::snprintf(g_path, sizeof g_path, "%s", path);
    g_interval = intervalSec > 0.1f ? intervalSec : 1.0f;
    std::memset(&g_win, 0, sizeof g_win);
    std::memset(&g_all, 0, sizeof g_all);
    std::memset(&g_hCpu, 0, sizeof g_hCpu);
    std::memset(&g_hGpu, 0, sizeof g_hGpu);
    std::memset(&g_hFrame, 0, sizeof g_hFrame);
    bool isNew = false;
    APT_CheckNew3DS(&isNew);
    if (FILE* f = std::fopen(g_path, "w")) {
        std::fprintf(f,
                     "# GPU frame-time profile (%s). Per line: averages / maxima in ms per frame over %.1f s; gpu = queue start -> last\n"
                     "# completion (present = display transfers, part of it); submit = C3D_FrameEnd on the CPU; runs = GPU queue runs per frame\n"
                     "# (> 1 = mid-frame flushes); sections = GPU ms per frame by marker. Citra does not emulate GPU time.\n",
                     isNew ? "New 3DS" : "Old 3DS", (double)g_interval);
        std::fclose(f);
    }
    gl3dsGpuProfile(1);
    g_on = true;
    g_start = g_winStart = g_lastFrame = svcGetSystemTick();
}

void frame(float cpuMs) {
    if (!g_on) return;
    const uint64_t now = svcGetSystemTick();
    const float frameMs = (float)((double)(now - g_lastFrame) / kTicksPerMs);
    g_lastFrame = now;
    const bool counted = (double)(now - g_start) / kTicksPerMs >= kWarmupMs;
    g_win.frames++;
    g_win.cpu += cpuMs;
    if (cpuMs > g_win.cpuMax) g_win.cpuMax = cpuMs;
    if (frameMs > g_win.frameMax) g_win.frameMax = frameMs;
    if (counted) {
        g_all.frames++;
        g_all.cpu += cpuMs;
        if (cpuMs > g_all.cpuMax) g_all.cpuMax = cpuMs;
        if (frameMs > g_all.frameMax) g_all.frameMax = frameMs;
        g_hCpu.add(cpuMs);
        g_hFrame.add(frameMs);
    }
    gl3dsGpuFrame f;
    if (gl3dsGetGpuFrame(&f)) {
        g_win.add(f);
        if (counted) {
            g_all.add(f);
            g_hGpu.add(f.gpuMs);
        }
    }
    if ((double)(now - g_winStart) / kTicksPerMs >= g_interval * 1000.0) flushWindow(now);
}

void end() {
    if (!g_on) return;
    const Stats& s = g_all;
    char line[1024];
    std::snprintf(line, sizeof line,
                  "SUMMARY frames=%u (after %.0f s) frame p50=%.1f p95=%.1f max=%.1f | cpu avg=%.2f p50=%.1f p95=%.1f max=%.1f | "
                  "gpu avg=%.2f p50=%.1f p95=%.1f max=%.1f present=%.2f runs=%.2f incomplete=%u bound=%s",
                  s.frames, kWarmupMs / 1000.0, (double)g_hFrame.percentile(0.5f), (double)g_hFrame.percentile(0.95f), (double)g_hFrame.max,
                  s.frames ? s.cpu / s.frames : 0.0, (double)g_hCpu.percentile(0.5f), (double)g_hCpu.percentile(0.95f), (double)g_hCpu.max,
                  s.gpuFrames ? s.gpu / s.gpuFrames : 0.0, (double)g_hGpu.percentile(0.5f), (double)g_hGpu.percentile(0.95f), (double)g_hGpu.max,
                  s.gpuFrames ? s.present / s.gpuFrames : 0.0, s.gpuFrames ? s.runs / s.gpuFrames : 0.0, s.incomplete,
                  (s.gpuFrames ? s.gpu / s.gpuFrames : 0.0) > (s.frames ? s.cpu / s.frames : 0.0) ? "GPU" : "CPU");
    writeLine(line);
    std::snprintf(line, sizeof line, "SECTIONS");
    appendSections(line, sizeof line, s, s.gpuFrames);
    writeLine(line);
    unsigned c[5];
    gl3dsGpuEventCounts(c);
    std::snprintf(line, sizeof line, "IRQS psc0=%u psc1=%u p3d=%u ppf=%u dma=%u", c[0], c[1], c[2], c[3], c[4]);
    writeLine(line);
    gl3dsGpuProfile(0);
    g_on = false;
}

float lastGpuMs() { return g_lastGpu; }

}  // namespace gpuprof
}  // namespace dsk
#endif
