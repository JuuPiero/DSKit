// DSKit - audio of a 3DS app: clips, decoders, the 24 DSP voices (ndsp), streaming, and a software mixer for host
// builds (tests) / consoles without the DSP firmware. Engine-independent: an engine keeps its own components and
// calls these per voice.
//
// Clips: PCM16 in memory, PCM16 streamed from a file, Ogg Vorbis / MP3 (decoded whole at load when short, on the
// streaming thread when long; a decoder is linked only when `audio_ogg.cpp` / `audio_mp3.cpp` is compiled in — they
// register themselves). Voices: one per playing sound; when all 24 are busy the least important one is stolen
// (priority 0 = most important ... 256, then the quietest, then the oldest). Streams: three 4096-frame wave buffers
// per streaming voice refilled by a thread (the Old 3DS system core with a 30 % time limit when available) woken by
// the DSP callback. The HOME menu / sleep pause every channel (aptHook).
//
// Per frame an engine: computes each active voice's gains / rate (`voice(i).gainL / gainR / rate`) and calls
// `apply(i)`; starts pending voices whose delay ran out (`begin`); releases voices that stopped (`running`); then
// calls `tick(dt)` once.
#pragma once
#include <cstdint>
#include <vector>

namespace dsk {
namespace audio {

class Clip {
public:
    enum Format : uint8_t { PCM16, PCM16Stream, OggVorbis, MP3 };
    // (fields largest first: no padding)
    const char* name = "";
    const char* path = "";     // romfs:/ path of the data (resolved by dsk::platform)
    // in-memory sample data (PCM16 interleaved; linear memory on the 3DS)
    int16_t* data = nullptr;
    uint32_t sampleRate = 44100;
    uint32_t frameCount = 0;   // MP3: estimate until decoded
    uint32_t dataFrames = 0;
    Format format = PCM16;
    uint8_t channelCount = 1;
    bool stream = false;
    bool loadAttempted = false;

    float length() const { return sampleRate ? (float)frameCount / (float)sampleRate : 0; }
    bool isLoaded() const { return stream || data != nullptr; }
    // frames a voice plays through (streamed: the header's count, in memory: the decoded data)
    uint32_t playFrames() const { return stream ? frameCount : dataFrames; }
    // loads / decodes the data of an in-memory clip (streamed clips open their file when played)
    bool load();
    void unload();
};

// Interleaved PCM16 frames out of a clip file (streaming or whole-clip decoding).
class Decoder {
public:
    virtual ~Decoder() {}
    // up to `frames` frames into out (channels x frames samples); 0 = end of the data
    virtual int read(int16_t* out, int frames) = 0;
    virtual bool seek(uint32_t frame) = 0;
    int channels = 1;
    uint32_t rate = 44100;
};
using DecoderFactory = Decoder* (*)(const char* path);
void registerDecoder(int format, DecoderFactory f);  // format = Clip::Format
Decoder* openDecoder(const Clip& clip);
// PCM16 decoding of a whole clip file (tests)
bool decodeFile(const Clip& clip, std::vector<int16_t>& out);

// Messages: `name` prefixes the status lines ("<name> audio: ndsp ready ..."); warn / error receive problems with
// clips (default: dsk::platform::log).
void setLogName(const char* name);
void setLogger(void (*warn)(const char* message), void (*error)(const char* message));

constexpr int kVoices = 24;        // ndsp channels
constexpr int kOutputRate = 32728; // DSP output rate (the host mixer's too)

// The math engines use for spatial sounds (unit-tested on the PC):
// equal-power pan of a listener-space direction (x right, z forward) → left / right gains (Web Audio "equalpower")
void panGains(float x, float z, float& left, float& right);
// inverse distance rolloff (Web Audio "inverse", Unity-like hold past maxDistance)
float distanceGain(float distance, float minDistance, float maxDistance);

struct Voice {
    // (fields largest first: no padding)
    uint64_t owner = 0;          // the engine's key (entity, component...)
    Clip* clip = nullptr;
    float delayLeft = 0;
    float volumeScale = 1;
    float gainL = 0, gainR = 0, rate = 0;  // set by the engine, pushed to the channel by apply()
    int priority = 128;
    uint32_t serial = 0;         // start order (oldest = smallest)
    uint32_t startOffset = 0;    // frames
    bool active = false;
    bool pending = false;        // waiting for its delay
    bool oneShot = false;
    bool loop = false;
    bool paused = false;         // this voice only (software mixer + DSP channel)
};
Voice& voice(int i);

// starts the output (ndsp, else the software mixer); done by start() too
void startOutput();
bool usingDsp();
bool outputStarted();
// takes a voice for `clip` (stealing one when needed; -1 = refused): fields set, nothing playing yet — the engine
// sets loop / gains / rate, then begin() (unless it is pending: delay > 0)
int start(uint64_t owner, Clip* clip, bool oneShot, float volumeScale, float delay, float offset, int priority);
void begin(int i);
void release(int i);
bool running(int i);     // still producing sound (or waiting for its delay)
double frames(int i);    // playback position in frames (streams: since the start of the clip)
void apply(int i);       // gains / rate of voice(i) to its DSP channel
void setVoicePaused(int i, bool paused);
// every voice (listener pause); HOME menu / sleep pause on top of it
void setPaused(bool paused);
bool paused();
// once per frame: the silent software mixer keeps time on consoles without ndsp; stream thread load statistics
void tick(float dt);

struct Stats {
    int voices = 0, streams = 0, steals = 0, dropped = 0, started = 0;
    float decodeMs = 0;       // streaming thread: time decoding / reading in the last second
    float decodeLoad = 0;     // share of one second (0..1)
    uint32_t underruns = 0;   // stream buffers that ran dry
    uint64_t framesMixed = 0; // host mixer: frames produced
};
Stats& stats();
// host (PC) mixer: mixes `frames` stereo frames at kOutputRate into out (interleaved int16, may be null) and advances
// the voices; on the 3DS the DSP does it.
void hostMix(int16_t* out, int frames);

}  // namespace audio
}  // namespace dsk
