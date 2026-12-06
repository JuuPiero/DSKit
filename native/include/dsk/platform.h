// DSKit - platform layer of a 3DS app (3DS / host builds of the same code).
#pragma once
#include <cstdint>
#include <string>
#include <vector>

namespace dsk {
namespace platform {

double nowMs();                                             // monotonic milliseconds
void log(const char* line);                                 // debug output (svcOutputDebugString / stderr)
bool readFile(const char* path, std::vector<uint8_t>& out); // romfs:/ on the 3DS, mapped to a folder on the host
// host: "romfs:/x" is read from <root>/x
void setHostRomfsRoot(const std::string& root);
// tests: both screens as they were last shown (top 400 x 240 above the bottom 320 x 240) to a BMP
// (3DS: read back from the framebuffers; the host has no screens and returns false)
bool saveScreenshot(const char* path);
// recent log lines (the perf HUD shows them)
const std::vector<std::string>& recentLog();
// a path to fopen: romfs:/ paths as is on the 3DS, mapped to the host folder on the PC
std::string resolvePath(const char* path);

}  // namespace platform
}  // namespace dsk
