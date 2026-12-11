// DSKit - GPU frame-time log for real hardware (docs/hardware-rules.md).
//
// Citra does not emulate GPU timing: whether a 3DS game is GPU-bound, and which pass costs what, can only be measured
// on a console. With DSK_GPU_PROFILE defined the app turns on Opengl3DS's GPU timeline (gl3dsGpuProfile: every gx
// queue entry timed by its completion interrupt, split into sections by gl3dsGpuMarker) and appends one line per
// interval to a file on the SD card, plus a summary when the app ends:
//
//   dsk::gpuprof::begin("sdmc:/mygame_gpu.log", 1.0f);   // after the renderer exists (truncates the file)
//   ... frame loop, after the frame was rendered (swap included):
//   dsk::gpuprof::frame(cpuMs);                            // CPU work of the frame (waits for the GPU / vblank excluded)
//   dsk::gpuprof::end();                                   // summary (p50 / p95 / max) of the whole run
//
// Line: `t=4.0 frames=30 fps=30.0 frame=33.3 cpu=21.40/24.10 gpu=28.12/30.95 present=0.62 submit=0.41 runs=1.0
// bound=GPU | top Main Camera 15.20 (12 lists) | shadow maps 6.10 ...` (avg / max ms per frame; sections = average
// GPU ms per frame, largest first). Without DSK_GPU_PROFILE (or on the host) every call is an empty inline.
#pragma once

namespace dsk {
namespace gpuprof {

#if defined(__3DS__) && defined(DSK_GPU_PROFILE)
void begin(const char* path, float intervalSec);
void frame(float cpuMs);
void end();
float lastGpuMs();  // average GPU ms per frame of the last interval (0 before the first)
#else
inline void begin(const char*, float) {}
inline void frame(float) {}
inline void end() {}
inline float lastGpuMs() { return 0; }
#endif

}  // namespace gpuprof
}  // namespace dsk
