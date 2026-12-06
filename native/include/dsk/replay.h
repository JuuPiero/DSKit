// DSKit - scripted input for automated runs (Citra / console tests).
//
// The build writes a text file into the romfs (tools/replay.ts `parseInputReplay`), lines
// "<fromFrame> <toFrame> <hex pad mask> [x0 y0 x1 y1]": the mask is ORed into the hardware buttons
// (libctru KEY_* bits) while from <= frame < to; the optional coordinates are a touch (bottom-screen
// pixels, top-left origin like hidTouchRead) moving from (x0, y0) to (x1, y1) over the range (a tap
// when equal). Bits HOME (1 << 22) and LID (1 << 23) are not buttons: they simulate the HOME menu /
// a closed lid (the app's console-event code reads them with `mask()`).
// A missing file = no replay (mask() is 0). The file is read on the first query.
#pragma once
#include <cstdint>

namespace dsk {
namespace replay {

constexpr uint32_t HOME = 1u << 22;
constexpr uint32_t LID = 1u << 23;

void setFile(const char* path);  // default "romfs:/input.txt"
void nextFrame();                // once per input poll, before the queries of that frame
int frame();                     // polls so far
// buttons held by the script this frame; with `touch`: the scripted touch (x, y top-left pixels)
uint32_t mask(bool* touch = nullptr, float* x = nullptr, float* y = nullptr);
// libctru buttons + the script (HOME / LID bits removed), the scripted touch replacing hidTouchRead
// (3DS only: reads hidKeysHeld / hidTouchRead; the host returns the script alone)
uint32_t heldWithReplay(bool* touching, float* x, float* y);

}  // namespace replay
}  // namespace dsk
