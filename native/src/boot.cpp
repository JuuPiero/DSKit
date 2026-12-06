// DSKit - boot diagnostics for real hardware (see dsk/boot.h). Compiled into every app; empty unless
// the build defines DSK_BOOT_LOG (it then needs citro3d + Opengl3DS's gl3ds.h for the GPU counters).
#include "dsk/boot.h"
#if defined(__3DS__) && defined(DSK_BOOT_LOG)
#include <3ds.h>
#include <atomic>
#include <citro3d.h>
#include <cstdarg>
#include <cstdio>
#include <gl3ds.h>

namespace dsk {
namespace boot {

static char g_path[128] = "sdmc:/dsk_boot.log";

void begin(const char* path) {
    std::snprintf(g_path, sizeof g_path, "%s", path);
    if (FILE* f = std::fopen(g_path, "w")) std::fclose(f);
}

void log(const char* line) {
    if (FILE* f = std::fopen(g_path, "a")) {
        std::fprintf(f, "%s\n", line);
        std::fclose(f);
    }
}

void logf(const char* fmt, ...) {
    char line[320];
    va_list ap;
    va_start(ap, fmt);
    std::vsnprintf(line, sizeof line, fmt, ap);
    va_end(ap);
    log(line);
}

void logMemory(const char* stage) {
    u8 model = 0;
    CFGU_GetSystemModel(&model);
    logf("%s: model=%u gpuRight=%d linearFree=%uKB vramFree=%uKB", stage, (unsigned)model, (int)gspHasGpuRight(),
         (unsigned)(linearSpaceFree() / 1024), (unsigned)(vramSpaceFree() / 1024));
}

static constexpr GSPGPU_Event kEvents[] = {
    GSPGPU_EVENT_PSC0, GSPGPU_EVENT_PSC1, GSPGPU_EVENT_P3D, GSPGPU_EVENT_PPF, GSPGPU_EVENT_DMA,
};
static std::atomic<unsigned> g_counts[sizeof kEvents / sizeof *kEvents]{};

static void countEvent(void* data) { static_cast<std::atomic<unsigned>*>(data)->fetch_add(1, std::memory_order_relaxed); }

static void trace(bool start) {
    for (size_t i = 0; i < sizeof kEvents / sizeof *kEvents; ++i) {
        if (start) g_counts[i].store(0, std::memory_order_relaxed);
        gspSetEventCallback(kEvents[i], start ? countEvent : nullptr, &g_counts[i], false);
    }
}

static void logFirstFrameGpu() {
    const u32 top = C3D_FrameCounter(0), bottom = C3D_FrameCounter(1);
    // a bounded wait: a stalled GX queue must not keep the line from being written
    svcSleepThread(120000000);
    trace(false);
    logf("Frame 1 GPU IRQs: fill0=%u fill1=%u lists=%u transfers=%u dma=%u vblank=%lu/%lu pending=%d/%d",
         g_counts[0].load(std::memory_order_relaxed), g_counts[1].load(std::memory_order_relaxed), g_counts[2].load(std::memory_order_relaxed),
         g_counts[3].load(std::memory_order_relaxed), g_counts[4].load(std::memory_order_relaxed), (unsigned long)(C3D_FrameCounter(0) - top),
         (unsigned long)(C3D_FrameCounter(1) - bottom), (int)gspIsPresentPending(GFX_TOP), (int)gspIsPresentPending(GFX_BOTTOM));
}

void frameUpdated(int frame) {
    if (frame == 0) trace(true);
    if (frame == 1) log("Frame 2: update returned, submitting render");
}

void frameRendered(int frame, float waitMs) {
    // `frame` = frames completed so far (1 after the first render)
    if (frame <= 2 || frame == 60) {
        gl3dsStats gpu{};
        gl3dsGetStats(&gpu);
        logf("Frame %d: render returned, GPU submissions=%u draws=%u commandBytes=%u flushes=%u gpuMs=%.2f waitMs=%.2f", frame, gpu.frame,
             gpu.drawCalls, gpu.commandBytes, gpu.midFrameFlushes, gpu.gpuMs, waitMs);
    }
    if (frame == 1) logFirstFrameGpu();
}

}  // namespace boot
}  // namespace dsk
#endif
