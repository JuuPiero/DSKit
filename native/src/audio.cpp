// DSKit - audio: clips, decoders, voices (24 DSP channels), the streaming thread and the software mixer. See
// dsk/audio.h.
//
// Output: ndsp on the 3DS. When ndsp cannot start (no sdmc:/3ds/dspfirm.cdc on a real console) and on the PC, the
// same voices run through the software mixer below (on the 3DS without sound: it only keeps time so running() /
// frames() behave).
#include "dsk/audio.h"
#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include "dsk/platform.h"
#ifdef __3DS__
#include <3ds.h>
#endif

namespace dsk {
namespace audio {

// ---------------------------------------------------------------- messages

namespace {
const char* g_logName = "DSK";
void defaultLog(const char* m) { platform::log(m); }
void (*g_warn)(const char*) = defaultLog;
void (*g_error)(const char*) = defaultLog;

void report(void (*sink)(const char*), const char* fmt, ...) {
    char line[256];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(line, sizeof line, fmt, ap);
    va_end(ap);
    sink(line);
}
void status(const char* text) {
    std::string line = std::string(g_logName) + " audio: " + text;
    platform::log(line.c_str());
}
}  // namespace

void setLogName(const char* name) { g_logName = name ? name : "DSK"; }
void setLogger(void (*warn)(const char*), void (*error)(const char*)) {
    g_warn = warn ? warn : defaultLog;
    g_error = error ? error : defaultLog;
}

// ---------------------------------------------------------------- decoders

static DecoderFactory g_factories[4] = {nullptr, nullptr, nullptr, nullptr};
void registerDecoder(int format, DecoderFactory f) {
    if (format >= 0 && format < 4) g_factories[format] = f;
}

namespace {
// raw PCM16 interleaved file (the converters' .pcm)
class PcmFileDecoder : public Decoder {
public:
    FILE* f = nullptr;
    uint32_t frames = 0, pos = 0;
    ~PcmFileDecoder() override {
        if (f) fclose(f);
    }
    int read(int16_t* out, int n) override {
        if (!f || pos >= frames) return 0;
        if ((uint32_t)n > frames - pos) n = (int)(frames - pos);
        size_t got = fread(out, (size_t)channels * 2, (size_t)n, f);
        pos += (uint32_t)got;
        return (int)got;
    }
    bool seek(uint32_t frame) override {
        if (!f) return false;
        if (frame > frames) frame = frames;
        pos = frame;
        return fseek(f, (long)frame * channels * 2, SEEK_SET) == 0;
    }
};
}  // namespace

Decoder* openDecoder(const Clip& clip) {
    std::string path = platform::resolvePath(clip.path);
    if (clip.format == Clip::PCM16 || clip.format == Clip::PCM16Stream) {
        FILE* f = fopen(path.c_str(), "rb");
        if (!f) return nullptr;
        auto* d = new PcmFileDecoder();
        d->f = f;
        d->channels = clip.channelCount;
        d->rate = clip.sampleRate;
        fseek(f, 0, SEEK_END);
        d->frames = (uint32_t)(ftell(f) / (clip.channelCount * 2));
        fseek(f, 0, SEEK_SET);
        return d;
    }
    DecoderFactory fac = g_factories[clip.format & 3];
    if (!fac) {
        static bool warned[4] = {false, false, false, false};
        if (!warned[clip.format & 3]) {
            warned[clip.format & 3] = true;
            report(g_warn, "audio: no decoder for '%s' (format %d) in this build", clip.name, (int)clip.format);
        }
        return nullptr;
    }
    return fac(path.c_str());
}

bool decodeFile(const Clip& clip, std::vector<int16_t>& out) {
    std::unique_ptr<Decoder> d(openDecoder(clip));
    if (!d) return false;
    int16_t buf[4096 * 2];
    out.clear();
    for (;;) {
        int n = d->read(buf, 4096);
        if (n <= 0) break;
        out.insert(out.end(), buf, buf + n * d->channels);
    }
    return true;
}

// ---------------------------------------------------------------- clips

namespace {
void* audioAlloc(size_t bytes) {
#ifdef __3DS__
    return linearAlloc(bytes);
#else
    return malloc(bytes);
#endif
}
void audioFree(void* p) {
    if (!p) return;
#ifdef __3DS__
    linearFree(p);
#else
    free(p);
#endif
}
}  // namespace

bool Clip::load() {
    if (stream || data) return true;
    if (loadAttempted) return false;
    loadAttempted = true;
    std::unique_ptr<Decoder> dec(openDecoder(*this));
    if (!dec) {
        report(g_error, "audio: cannot open clip '%s' (%s)", name, path);
        return false;
    }
    channelCount = (uint8_t)dec->channels;
    sampleRate = dec->rate;
    // whole clip: read in chunks (MP3 length is an estimate until decoded)
    std::vector<int16_t> pcm;
    pcm.reserve((size_t)frameCount * channelCount + 4096);
    int16_t chunk[4096 * 2];
    for (;;) {
        int n = dec->read(chunk, 4096);
        if (n <= 0) break;
        pcm.insert(pcm.end(), chunk, chunk + n * channelCount);
    }
    dataFrames = (uint32_t)(pcm.size() / channelCount);
    frameCount = dataFrames;
    if (!dataFrames) return false;
    size_t bytes = pcm.size() * 2;
    data = (int16_t*)audioAlloc(bytes);
    if (!data) {
        report(g_error, "audio: out of linear memory for clip '%s' (%u KB)", name, (unsigned)(bytes / 1024));
        dataFrames = 0;
        return false;
    }
    memcpy(data, pcm.data(), bytes);
#ifdef __3DS__
    DSP_FlushDataCache(data, bytes);
#endif
    return true;
}

void Clip::unload() {
    audioFree(data);
    data = nullptr;
    dataFrames = 0;
    loadAttempted = false;
}

// ---------------------------------------------------------------- math

void panGains(float x, float z, float& left, float& right) {
    // Web Audio "equalpower" for a mono source: azimuth in the listener's horizontal plane
    float az = (x == 0 && z == 0) ? 0 : std::atan2(x, z) * 57.29578f;
    if (az > 90) az = 180 - az;
    else if (az < -90) az = -180 - az;
    float t = (az + 90) / 180;
    left = std::cos(t * 1.5707963f);
    right = std::sin(t * 1.5707963f);
}

float distanceGain(float distance, float minDistance, float maxDistance) {
    float ref = minDistance > 0.01f ? minDistance : 0.01f;
    float mx = maxDistance > ref ? maxDistance : ref;
    float d = distance < ref ? ref : distance > mx ? mx : distance;
    return ref / (ref + (d - ref));
}

// ---------------------------------------------------------------- voices

namespace {

constexpr int kStreamBufs = 3;
constexpr int kStreamFrames = 4096;

// what only the mixer touches (the public part is Voice)
struct VoiceState {
    // (fields largest first: no padding)
    uint64_t framesDone = 0;     // streaming: frames of finished stream buffers
    double pos = 0;              // software mixer: frames into the data / current stream chunk
    uint64_t chunkStart = 0;
    std::vector<int16_t> chunk;  // stream chunk (soft mixer)
    // streaming
    Decoder* dec = nullptr;
    int16_t* sbuf[kStreamBufs] = {nullptr, nullptr, nullptr};
    int sframes[kStreamBufs] = {0, 0, 0};
    float appliedL = -1, appliedR = -1, appliedRate = -1;
    int chunkFrames = 0;
#ifdef __3DS__
    ndspWaveBuf wb[kStreamBufs];
    LightLock lock;
#endif
    volatile bool ready = false; // channel set up (the stream thread only touches ready voices, under lock)
    bool eof = false;
};

struct Mixer {
    // (fields largest first: no padding)
    Voice voices[kVoices];
    VoiceState state[kVoices];
    Stats stats;
    double statWindow = 0;
    uint64_t decodeTicks = 0;
    uint32_t serial = 0;
#ifdef __3DS__
    Thread thread = nullptr;
    LightEvent event;
    aptHookCookie hook;
    volatile bool running = false;
#endif
    bool started = false;
    bool ndsp = false;           // false: software mixer (PC, or 3DS without the DSP firmware)
    bool paused = false, aptPaused = false;
};

Mixer& mixer() {
    static Mixer m;
    return m;
}

#ifdef __3DS__
void ndspFrame(void*) { LightEvent_Signal(&mixer().event); }
bool channelPaused(int i) {
    Mixer& M = mixer();
    return M.voices[i].paused || M.paused || M.aptPaused;
}
#endif

// fills one stream buffer from the voice's decoder (loops / ends); frames written
int fillStream(Voice& v, VoiceState& s, int16_t* dst, int maxFrames) {
    int got = 0;
    int ch = v.clip->channelCount;
    while (got < maxFrames && !s.eof) {
        int n = s.dec ? s.dec->read(dst + got * ch, maxFrames - got) : 0;
        if (n <= 0) {
            if (v.loop && s.dec && s.dec->seek(0)) {
                int again = s.dec->read(dst + got * ch, maxFrames - got);
                if (again <= 0) s.eof = true;
                else got += again;
                continue;
            }
            s.eof = true;
            break;
        }
        got += n;
    }
    return got;
}

#ifdef __3DS__
// stream thread / start: refill the voice's free buffers (caller holds s.lock)
void pumpVoice(int i) {
    Mixer& M = mixer();
    Voice& v = M.voices[i];
    VoiceState& s = M.state[i];
    if (!s.ready || !v.active || !v.clip || !v.clip->stream || v.pending || !s.dec) return;
    int ch = v.clip->channelCount;
    // every buffer played out before this refill: the stream ran dry (decoding too slow)
    bool dry = !s.eof;
    for (int b = 0; b < kStreamBufs; b++)
        if (s.wb[b].status != NDSP_WBUF_DONE) dry = false;
    if (dry) M.stats.underruns++;
    for (int b = 0; b < kStreamBufs; b++) {
        ndspWaveBuf& wb = s.wb[b];
        if (wb.status == NDSP_WBUF_DONE) {
            s.framesDone += (uint64_t)s.sframes[b];
            wb.status = NDSP_WBUF_FREE;
        }
        if (wb.status != NDSP_WBUF_FREE) continue;
        if (s.eof) continue;
        int n = fillStream(v, s, s.sbuf[b], kStreamFrames);
        if (n <= 0) continue;
        s.sframes[b] = n;
        DSP_FlushDataCache(s.sbuf[b], (u32)(n * ch * 2));
        wb.data_pcm16 = s.sbuf[b];
        wb.nsamples = (u32)n;
        wb.looping = false;
        ndspChnWaveBufAdd(i, &wb);
    }
}

void streamThread(void*) {
    Mixer& M = mixer();
    while (M.running) {
        LightEvent_Wait(&M.event);
        if (!M.running) break;
        if (M.aptPaused) continue;
        uint64_t t0 = svcGetSystemTick();
        for (int i = 0; i < kVoices; i++) {
            Voice& v = M.voices[i];
            VoiceState& s = M.state[i];
            if (!s.ready || !v.clip || !v.clip->stream) continue;
            LightLock_Lock(&s.lock);
            pumpVoice(i);
            LightLock_Unlock(&s.lock);
        }
        M.decodeTicks += svcGetSystemTick() - t0;
    }
}

void aptCallback(APT_HookType hook, void*) {
    Mixer& M = mixer();
    bool pause = hook == APTHOOK_ONSUSPEND || hook == APTHOOK_ONSLEEP;
    bool resume = hook == APTHOOK_ONRESTORE || hook == APTHOOK_ONWAKEUP;
    if (!pause && !resume) return;
    M.aptPaused = pause;
    if (M.ndsp)
        for (int i = 0; i < kVoices; i++)
            if (M.voices[i].active && !M.voices[i].pending) ndspChnSetPaused(i, channelPaused(i));
}

void shutdownAudio() {
    Mixer& M = mixer();
    if (!M.ndsp) return;
    M.running = false;
    LightEvent_Signal(&M.event);
    if (M.thread) {
        threadJoin(M.thread, U64_MAX);
        threadFree(M.thread);
        M.thread = nullptr;
    }
    for (int i = 0; i < kVoices; i++) ndspChnReset(i);
    aptUnhook(&M.hook);
    ndspExit();
    M.ndsp = false;
}
#endif

// least important voice: highest priority value, then quietest, then oldest
int pickVoice(int priority) {
    Mixer& M = mixer();
    for (int i = 0; i < kVoices; i++)
        if (!M.voices[i].active) return i;
    int victim = -1;
    for (int i = 0; i < kVoices; i++) {
        Voice& v = M.voices[i];
        if (victim < 0) {
            victim = i;
            continue;
        }
        Voice& w = M.voices[victim];
        float gv = v.gainL > v.gainR ? v.gainL : v.gainR, gw = w.gainL > w.gainR ? w.gainL : w.gainR;
        if (v.priority > w.priority || (v.priority == w.priority && (gv < gw || (gv == gw && v.serial < w.serial)))) victim = i;
    }
    if (victim >= 0 && M.voices[victim].priority >= priority) {
        release(victim);
        M.stats.steals++;
        return victim;
    }
    M.stats.dropped++;
    return -1;
}

}  // namespace

Voice& voice(int i) { return mixer().voices[i]; }
bool usingDsp() { return mixer().ndsp; }
bool outputStarted() { return mixer().started; }
Stats& stats() { return mixer().stats; }
bool paused() { return mixer().paused; }

void startOutput() {
    Mixer& M = mixer();
    if (M.started) return;
    M.started = true;
#ifdef __3DS__
    for (VoiceState& s : M.state) LightLock_Init(&s.lock);
    if (R_SUCCEEDED(ndspInit())) {
        M.ndsp = true;
        ndspSetOutputMode(NDSP_OUTPUT_STEREO);
        ndspSetOutputCount(1);
        ndspSetMasterVol(1.0f);
        LightEvent_Init(&M.event, RESET_ONESHOT);
        ndspSetCallback(ndspFrame, nullptr);
        aptHook(&M.hook, aptCallback, nullptr);
        M.running = true;
        // the streaming thread: the system core (Old 3DS: 30 % of it for the app) when possible
        s32 prio = 0x30;
        svcGetThreadPriority(&prio, CUR_THREAD_HANDLE);
        APT_SetAppCpuTimeLimit(30);
        M.thread = threadCreate(streamThread, nullptr, 32 * 1024, prio - 1, 1, false);
        if (!M.thread) M.thread = threadCreate(streamThread, nullptr, 32 * 1024, prio - 1, -2, false);
        atexit(shutdownAudio);
        status(M.thread ? "ndsp ready (24 voices, stream thread)" : "ndsp ready (no stream thread)");
    } else {
        status("ndspInit failed (sdmc:/3ds/dspfirm.cdc missing?) - silent software mixer");
    }
#endif
}

void release(int i) {
    Mixer& M = mixer();
    Voice& v = M.voices[i];
    VoiceState& s = M.state[i];
    if (!v.active) return;
#ifdef __3DS__
    if (M.ndsp) {
        LightLock_Lock(&s.lock);
        s.ready = false;
        ndspChnWaveBufClear(i);
        ndspChnReset(i);
    }
#endif
    s.ready = false;
    v.active = false;
    v.pending = false;
    v.paused = false;
    delete s.dec;
    s.dec = nullptr;
    // stream buffers are kept for the next stream on this channel
    for (int b = 0; b < kStreamBufs; b++) s.sframes[b] = 0;
#ifdef __3DS__
    if (M.ndsp) LightLock_Unlock(&s.lock);
#endif
    v.clip = nullptr;
    s.chunk.clear();
    s.chunkFrames = 0;
}

void begin(int i) {
    Mixer& M = mixer();
    Voice& v = M.voices[i];
    VoiceState& s = M.state[i];
    Clip* c = v.clip;
#ifdef __3DS__
    if (M.ndsp) LightLock_Lock(&s.lock);
#endif
    s.ready = false;
    v.pending = false;
    s.eof = false;
    s.framesDone = 0;
    s.pos = 0;
    s.appliedL = s.appliedR = s.appliedRate = -1;
    if (c->stream) {
        s.dec = openDecoder(*c);
        if (!s.dec) {
            v.active = false;
#ifdef __3DS__
            if (M.ndsp) LightLock_Unlock(&s.lock);
#endif
            return;
        }
        if (v.startOffset) s.dec->seek(v.startOffset);
        s.framesDone = v.startOffset;
        for (int b = 0; b < kStreamBufs; b++)
            if (!s.sbuf[b]) s.sbuf[b] = (int16_t*)audioAlloc((size_t)kStreamFrames * 2 * 2);
        s.chunkStart = v.startOffset;
    } else {
        s.pos = v.startOffset;
    }
#ifdef __3DS__
    if (M.ndsp) {
        ndspChnReset(i);
        ndspChnSetInterp(i, NDSP_INTERP_LINEAR);
        ndspChnSetFormat(i, c->channelCount == 2 ? NDSP_FORMAT_STEREO_PCM16 : NDSP_FORMAT_MONO_PCM16);
        float rate = v.rate > 0 ? v.rate : (float)c->sampleRate;
        ndspChnSetRate(i, rate);
        s.appliedRate = rate;
        float mix[12] = {0};
        mix[0] = v.gainL;
        mix[1] = v.gainR;
        ndspChnSetMix(i, mix);
        s.appliedL = v.gainL;
        s.appliedR = v.gainR;
        memset(s.wb, 0, sizeof s.wb);
        s.ready = true;
        if (c->stream) {
            pumpVoice(i);
        } else {
            uint32_t off = v.startOffset < c->dataFrames ? v.startOffset : 0;
            s.wb[0].data_pcm16 = c->data + (size_t)off * c->channelCount;
            s.wb[0].nsamples = c->dataFrames - off;
            s.wb[0].looping = v.loop && off == 0;
            ndspChnWaveBufAdd(i, &s.wb[0]);
            if (v.loop && off) {
                s.wb[1].data_pcm16 = c->data;
                s.wb[1].nsamples = c->dataFrames;
                s.wb[1].looping = true;
                ndspChnWaveBufAdd(i, &s.wb[1]);
            }
        }
        if (channelPaused(i)) ndspChnSetPaused(i, true);
        LightLock_Unlock(&s.lock);
        return;
    }
#endif
    s.ready = true;
}

bool running(int i) {
    Mixer& M = mixer();
    Voice& v = M.voices[i];
    VoiceState& s = M.state[i];
    if (!v.active) return false;
    if (v.pending) return true;
#ifdef __3DS__
    if (M.ndsp) {
        if (v.clip->stream) {
            if (!s.eof) return true;
            for (int b = 0; b < kStreamBufs; b++)
                if (s.wb[b].status == NDSP_WBUF_QUEUED || s.wb[b].status == NDSP_WBUF_PLAYING) return true;
            return false;
        }
        if (v.loop) return true;
        bool queued = false;
        for (int b = 0; b < 2; b++)
            if (s.wb[b].data_pcm16 && s.wb[b].status != NDSP_WBUF_DONE) queued = true;
        return queued || ndspChnIsPlaying(i);
    }
#endif
    if (v.clip->stream) return !(s.eof && s.pos >= s.chunkFrames);
    return v.loop || s.pos < (double)v.clip->dataFrames;
}

double frames(int i) {
    Mixer& M = mixer();
    Voice& v = M.voices[i];
    VoiceState& s = M.state[i];
    if (!v.active || v.pending || !v.clip) return v.startOffset;
#ifdef __3DS__
    if (M.ndsp) {
        if (v.clip->stream) return (double)s.framesDone + ndspChnGetSamplePos(i);
        uint32_t sp = ndspChnGetSamplePos(i);
        if (s.wb[1].data_pcm16 && s.wb[0].status == NDSP_WBUF_DONE) return sp;
        return (double)(v.startOffset < v.clip->dataFrames ? v.startOffset : 0) + sp;
    }
#endif
    if (v.clip->stream) return (double)s.chunkStart + s.pos;
    return s.pos;
}

int start(uint64_t owner, Clip* clip, bool oneShot, float volumeScale, float delay, float offset, int priority) {
    if (!clip) return -1;
    startOutput();
    if (!clip->stream && !clip->load()) return -1;
    Mixer& M = mixer();
    int i = pickVoice(priority);
    if (i < 0) return -1;
    Voice& v = M.voices[i];
    v.active = true;
    v.owner = owner;
    v.oneShot = oneShot;
    v.volumeScale = volumeScale;
    v.clip = clip;
    v.priority = priority;
    v.serial = ++M.serial;
    v.gainL = v.gainR = 0;
    v.rate = 0;
    v.paused = false;
    uint32_t total = clip->playFrames();
    double off = (double)offset * clip->sampleRate;
    v.startOffset = total && off > 0 ? (uint32_t)std::fmod(off, (double)total) : 0;
    v.loop = false;
    v.pending = delay > 0;
    v.delayLeft = delay;
    M.stats.started++;
    return i;
}

void apply(int i) {
#ifdef __3DS__
    Mixer& M = mixer();
    Voice& v = M.voices[i];
    VoiceState& s = M.state[i];
    if (!M.ndsp || v.pending || !v.active) return;
    if (std::fabs(v.gainL - s.appliedL) > 1e-4f || std::fabs(v.gainR - s.appliedR) > 1e-4f) {
        float mix[12] = {0};
        mix[0] = v.gainL;
        mix[1] = v.gainR;
        ndspChnSetMix(i, mix);
        s.appliedL = v.gainL;
        s.appliedR = v.gainR;
    }
    if (std::fabs(v.rate - s.appliedRate) > 0.5f) {
        ndspChnSetRate(i, v.rate);
        s.appliedRate = v.rate;
    }
#else
    (void)i;
#endif
}

void setVoicePaused(int i, bool p) {
    Mixer& M = mixer();
    Voice& v = M.voices[i];
    v.paused = p;
#ifdef __3DS__
    if (M.ndsp && v.active && !v.pending) ndspChnSetPaused(i, channelPaused(i));
#else
    (void)M;
#endif
}

void setPaused(bool p) {
    Mixer& M = mixer();
    M.paused = p;
#ifdef __3DS__
    if (M.ndsp)
        for (int i = 0; i < kVoices; i++)
            if (M.voices[i].active && !M.voices[i].pending) ndspChnSetPaused(i, channelPaused(i));
#endif
}

void tick(float dt) {
    Mixer& M = mixer();
    if (!M.started) return;
#ifdef __3DS__
    if (!M.ndsp) hostMix(nullptr, (int)(dt * kOutputRate));
#endif
    int voices = 0, streams = 0;
    for (const Voice& v : M.voices)
        if (v.active) {
            voices++;
            if (v.clip && v.clip->stream) streams++;
        }
    M.stats.voices = voices;
    M.stats.streams = streams;
    // stream thread load over the last second
    M.statWindow += dt;
    if (M.statWindow >= 1.0) {
#ifdef __3DS__
        double ms = (double)M.decodeTicks / (double)SYSCLOCK_ARM11 * 1000.0;
        M.decodeTicks = 0;
        M.stats.decodeMs = (float)ms;
        M.stats.decodeLoad = (float)(ms / (M.statWindow * 1000.0));
#endif
        M.statWindow = 0;
    }
}

// ---------------------------------------------------------------- software mixer

static inline int16_t sampleAt(const int16_t* data, uint32_t frames, int ch, uint32_t f, int c, bool loop) {
    if (f >= frames) {
        if (!loop || !frames) return 0;
        f %= frames;
    }
    return data[(size_t)f * ch + c];
}

void hostMix(int16_t* out, int frames) {
    Mixer& M = mixer();
    std::vector<int32_t> acc((size_t)frames * 2, 0);
    for (int i = 0; i < kVoices; i++) {
        Voice& v = M.voices[i];
        VoiceState& s = M.state[i];
        if (!v.active || v.pending || !v.clip || v.paused || M.paused || M.aptPaused) continue;
        Clip* c = v.clip;
        int ch = c->channelCount;
        double step = (double)v.rate / kOutputRate;
        for (int f = 0; f < frames; f++) {
            float sl, sr;
            if (c->stream) {
                bool ended = false;
                while (s.pos >= s.chunkFrames) {
                    if (s.eof) {
                        ended = true;
                        break;
                    }
                    s.chunkStart += (uint64_t)s.chunkFrames;
                    s.pos -= s.chunkFrames;
                    s.chunk.resize((size_t)kStreamFrames * ch);
                    s.chunkFrames = fillStream(v, s, s.chunk.data(), kStreamFrames);
                    if (s.chunkFrames <= 0) {
                        s.chunkFrames = 0;
                        s.pos = 0;
                        ended = true;
                        break;
                    }
                }
                if (ended) break;
                uint32_t i0 = (uint32_t)s.pos;
                float fr = (float)(s.pos - i0);
                uint32_t i1 = i0 + 1 < (uint32_t)s.chunkFrames ? i0 + 1 : i0;
                float a0 = s.chunk[(size_t)i0 * ch], a1 = s.chunk[(size_t)i1 * ch];
                sl = a0 + (a1 - a0) * fr;
                if (ch == 2) {
                    float b0 = s.chunk[(size_t)i0 * 2 + 1], b1 = s.chunk[(size_t)i1 * 2 + 1];
                    sr = b0 + (b1 - b0) * fr;
                } else {
                    sr = sl;
                }
            } else {
                if (!v.loop && s.pos >= (double)c->dataFrames) break;
                uint32_t i0 = (uint32_t)s.pos;
                float fr = (float)(s.pos - i0);
                float a0 = sampleAt(c->data, c->dataFrames, ch, i0, 0, v.loop), a1 = sampleAt(c->data, c->dataFrames, ch, i0 + 1, 0, v.loop);
                sl = a0 + (a1 - a0) * fr;
                if (ch == 2) {
                    float b0 = sampleAt(c->data, c->dataFrames, ch, i0, 1, v.loop), b1 = sampleAt(c->data, c->dataFrames, ch, i0 + 1, 1, v.loop);
                    sr = b0 + (b1 - b0) * fr;
                } else {
                    sr = sl;
                }
            }
            acc[(size_t)f * 2] += (int32_t)(sl * v.gainL);
            acc[(size_t)f * 2 + 1] += (int32_t)(sr * v.gainR);
            s.pos += step;
            if (!c->stream && v.loop && c->dataFrames && s.pos >= (double)c->dataFrames) s.pos -= (double)c->dataFrames;
        }
    }
    for (size_t k = 0; k < acc.size(); k++) {
        int32_t v = acc[k] < -32768 ? -32768 : acc[k] > 32767 ? 32767 : acc[k];
        if (out) out[k] = (int16_t)v;
    }
    M.stats.framesMixed += (uint64_t)frames;
}

}  // namespace audio
}  // namespace dsk
