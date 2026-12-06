// DSKit - boot diagnostics for real hardware (docs/hardware-rules.md).
//
// Citra does not validate PICA state: an app that draws in Citra can hang the GPU on a console (black
// screen, the first command list never completes). With DSK_BOOT_LOG defined the app writes start-up
// checkpoints and GPU statistics of the first frames to a file on the SD card, opened / closed per line
// so a hang still leaves everything written before it:
//
//   dsk::boot::begin("sdmc:/mygame_boot.log");   // first line of main (truncates the file)
//   dsk::boot::log("Mounting RomFS");
//   dsk::boot::logMemory("Renderer ready");       // linearFree / vramFree / GPU right
//   ... frame loop:
//   dsk::boot::frameUpdated(frame);               // after the update, before submitting the render
//   dsk::boot::frameRendered(frame, waitMs);      // after the render returned
//
// The frame-1 line counts GPU interrupts: `lists=0` = the first command list hung (look at vertex shader
// output writes, texcoord0.w, vertex loader strides); `fill0 / fill1` = memory fills; `transfers` =
// display transfers. Without DSK_BOOT_LOG (or on the host) every call is an empty inline.
#pragma once

namespace dsk {
namespace boot {

#if defined(__3DS__) && defined(DSK_BOOT_LOG)
void begin(const char* path);                  // truncates the log, writes `title` lines after
void log(const char* line);                     // one line (opened / appended / closed)
void logf(const char* fmt, ...) __attribute__((format(printf, 1, 2)));
void logMemory(const char* stage);              // "<stage>: model=… gpuRight=… linearFree=…KB vramFree=…KB"
void frameUpdated(int frame);                   // frame 0: starts counting GPU IRQs; frame 1: checkpoint line
void frameRendered(int frame, float waitMs);    // frames 1, 2, 60: Opengl3DS stats; frame 1: the GPU IRQ counts
#else
inline void begin(const char*) {}
inline void log(const char*) {}
inline void logf(const char*, ...) {}
inline void logMemory(const char*) {}
inline void frameUpdated(int) {}
inline void frameRendered(int, float) {}
#endif

}  // namespace boot
}  // namespace dsk
