/**
 * Audio files for a 3DS app (build side of dsk/audio.h): WAV decoded to interleaved PCM16, the header facts of Ogg
 * Vorbis / MP3 files (decoded on the console by stb_vorbis / dr_mp3). Engine-independent: the engines decide where
 * clips go and how they are described.
 */

/** Clips longer than this (seconds) are streamed unless their importer says otherwise. */
export const STREAM_SECONDS = 8;

/** RIFF WAVE → interleaved PCM16 (stereo at most: more channels are mixed down). */
export function decodeWav(buf: Uint8Array): { channels: number; sampleRate: number; frames: number; pcm: Int16Array } {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  if (buf.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF WAVE file');
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  let data: { off: number; len: number } | null = null;
  for (let p = 12; p + 8 <= buf.length; ) {
    const id = tag(p), len = dv.getUint32(p + 4, true);
    if (id === 'fmt ') {
      let format = dv.getUint16(p + 8, true);
      const bits = dv.getUint16(p + 22, true);
      if (format === 0xfffe && len >= 40) format = dv.getUint16(p + 32, true); // WAVE_FORMAT_EXTENSIBLE: sub-format GUID
      fmt = { format, channels: dv.getUint16(p + 10, true), rate: dv.getUint32(p + 12, true), bits };
    } else if (id === 'data') data = { off: p + 8, len: Math.min(len, buf.length - p - 8) };
    p += 8 + len + (len & 1);
  }
  if (!fmt || !data) throw new Error('WAVE file without fmt / data chunks');
  const { format, channels, bits } = fmt;
  if (!(format === 1 && [8, 16, 24, 32].includes(bits)) && !(format === 3 && (bits === 32 || bits === 64))) throw new Error(`unsupported WAVE encoding (format ${format}, ${bits} bits): use PCM or float`);
  if (channels < 1) throw new Error('WAVE file without channels');
  const bps = bits / 8;
  const frames = Math.floor(data.len / (bps * channels));
  const outCh = Math.min(2, channels);
  const pcm = new Int16Array(frames * outCh);
  const sample = (o: number): number => {
    if (format === 3) return bits === 32 ? dv.getFloat32(o, true) : dv.getFloat64(o, true);
    switch (bits) {
      case 8: return (buf[o] - 128) / 128;
      case 16: return dv.getInt16(o, true) / 32768;
      case 24: return ((buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16)) << 8 >> 8) / 8388608;
      default: return dv.getInt32(o, true) / 2147483648;
    }
  };
  const q = (x: number) => Math.max(-32768, Math.min(32767, Math.round(x * 32768)));
  for (let f = 0; f < frames; f++) {
    const base = data.off + f * bps * channels;
    if (channels <= 2) for (let c = 0; c < channels; c++) pcm[f * outCh + c] = q(sample(base + c * bps));
    else {
      // mix down: even channels left, odd right (L R C LFE SL SR...), centre / LFE to both
      let l = 0, r = 0;
      for (let c = 0; c < channels; c++) {
        const s = sample(base + c * bps);
        if (c === 2 || c === 3) { l += s * 0.5; r += s * 0.5; } else if (c % 2 === 0) l += s; else r += s;
      }
      pcm[f * 2] = q(l / Math.max(1, channels / 2));
      pcm[f * 2 + 1] = q(r / Math.max(1, channels / 2));
    }
  }
  return { channels: outCh, sampleRate: fmt.rate, frames, pcm };
}

/** Channels / rate / length of an Ogg Vorbis file (identification header + last granule position). */
export function oggInfo(buf: Uint8Array): { channels: number; sampleRate: number; frames: number } {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < 58 || String.fromCharCode(buf[0], buf[1], buf[2], buf[3]) !== 'OggS') throw new Error('not an Ogg file');
  const segs = buf[26];
  const p = 27 + segs;
  if (buf[p] !== 1 || String.fromCharCode(...buf.subarray(p + 1, p + 7)) !== 'vorbis') throw new Error('Ogg file without a Vorbis stream (Opus / FLAC are not supported)');
  const channels = buf[p + 11];
  const sampleRate = dv.getUint32(p + 12, true);
  let frames = 0;
  for (let q = buf.length - 14; q >= 0; q--) {
    if (buf[q] === 0x4f && buf[q + 1] === 0x67 && buf[q + 2] === 0x67 && buf[q + 3] === 0x53) {
      frames = dv.getUint32(q + 6, true) + dv.getUint32(q + 10, true) * 4294967296;
      break;
    }
  }
  return { channels, sampleRate, frames };
}

/** Channels / rate / approximate length of an MP3 file (first frame header, constant bitrate estimate). */
export function mp3Info(buf: Uint8Array): { channels: number; sampleRate: number; frames: number } {
  let p = 0;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) p = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]); // ID3v2
  for (; p + 4 < buf.length; p++) {
    if (buf[p] !== 0xff || (buf[p + 1] & 0xe0) !== 0xe0) continue;
    const ver = (buf[p + 1] >> 3) & 3, layer = (buf[p + 1] >> 1) & 3, br = buf[p + 2] >> 4, sr = (buf[p + 2] >> 2) & 3, mode = buf[p + 3] >> 6;
    if (ver === 1 || layer !== 1 || br === 0 || br === 15 || sr === 3) continue;
    const rates = [[11025, 12000, 8000], [0, 0, 0], [22050, 24000, 16000], [44100, 48000, 32000]][ver];
    const kbps = ver === 3 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320][br] : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160][br];
    const sampleRate = rates[sr];
    const seconds = ((buf.length - p) * 8) / (kbps * 1000);
    return { channels: mode === 3 ? 1 : 2, sampleRate, frames: Math.round(seconds * sampleRate) };
  }
  throw new Error('no MP3 frame found');
}
