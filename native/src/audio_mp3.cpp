// DSKit - MP3 decoder (dr_mp3, public domain / MIT-0: third_party/audio/dr_mp3.h, based on minimp3).
// Compiled into an app only when one of its clips needs it (dskitPaths().audioDecoders); registers itself.
#include <cstdio>
#include "dsk/audio.h"

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wall"
#define DR_MP3_IMPLEMENTATION
#define DR_MP3_NO_SIMD
#include "../third_party/audio/dr_mp3.h"
#pragma GCC diagnostic pop

namespace dsk {
namespace audio {
namespace {

class Mp3Decoder : public Decoder {
public:
    bool open = false;  // (before mp3: fills the base's tail instead of padding after the 8-aligned decoder)
    drmp3 mp3;
    ~Mp3Decoder() override {
        if (open) drmp3_uninit(&mp3);
    }
    int read(int16_t* out, int frames) override {
        if (!open) return 0;
        return (int)drmp3_read_pcm_frames_s16(&mp3, (drmp3_uint64)frames, out);
    }
    bool seek(uint32_t frame) override { return open && drmp3_seek_to_pcm_frame(&mp3, frame); }
};

Decoder* createMp3(const char* path) {
    auto* d = new Mp3Decoder();
    if (!drmp3_init_file(&d->mp3, path, nullptr)) {
        delete d;
        return nullptr;
    }
    d->open = true;
    d->channels = (int)d->mp3.channels;
    d->rate = d->mp3.sampleRate;
    return d;
}

const bool registered = (registerDecoder(Clip::MP3, &createMp3), true);

}  // namespace
}  // namespace audio
}  // namespace dsk
