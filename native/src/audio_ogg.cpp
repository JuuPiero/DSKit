// DSKit - Ogg Vorbis decoder (stb_vorbis, public domain / MIT: third_party/audio/stb_vorbis.c).
// Compiled into an app only when one of its clips needs it (dskitPaths().audioDecoders); registers itself.
#include <cstdio>
#include "dsk/audio.h"

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wall"
#pragma GCC diagnostic ignored "-Wunused-value"
#pragma GCC diagnostic ignored "-Wunused-but-set-variable"
#pragma GCC diagnostic ignored "-Wmaybe-uninitialized"
#define STB_VORBIS_NO_PUSHDATA_API
#define STB_VORBIS_MAX_CHANNELS 2
#include "../third_party/audio/stb_vorbis.c"
#pragma GCC diagnostic pop

namespace dsk {
namespace audio {
namespace {

class OggDecoder : public Decoder {
public:
    stb_vorbis* v = nullptr;
    ~OggDecoder() override {
        if (v) stb_vorbis_close(v);
    }
    int read(int16_t* out, int frames) override {
        if (!v) return 0;
        return stb_vorbis_get_samples_short_interleaved(v, channels, out, frames * channels);
    }
    bool seek(uint32_t frame) override { return v && stb_vorbis_seek(v, frame) != 0; }
};

Decoder* createOgg(const char* path) {
    int err = 0;
    stb_vorbis* v = stb_vorbis_open_filename(path, &err, nullptr);
    if (!v) return nullptr;
    stb_vorbis_info info = stb_vorbis_get_info(v);
    auto* d = new OggDecoder();
    d->v = v;
    d->channels = info.channels > 2 ? 2 : info.channels;
    d->rate = info.sample_rate;
    return d;
}

const bool registered = (registerDecoder(Clip::OggVorbis, &createOgg), true);

}  // namespace
}  // namespace audio
}  // namespace dsk
