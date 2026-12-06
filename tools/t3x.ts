/**
 * In-process `.t3x` writer (the format of devkitPro's tex3ds, read by citro3d's Tex3DS_TextureImport): the
 * uncompressed formats are encoded here, tiled for the PICA, and compressed with a fast LZ11 encoder — tex3ds'
 * `-z auto` tried every compressor (its LZ10 / LZ11 took ~6 s each on a 1024 x 512 texture), and a process per
 * texture is slow on Windows. ETC1 / ETC1A4 still go through tex3ds (textures.ts), without `-z auto`.
 *
 * File: header (u16 subtexture count, u8 log2 sizes − 3 (w: bits 0-2, h: bits 3-5), u8 GPU format, u8 mipmap
 * levels) + per subtexture (u16 width, height, left, top, right, bottom; texcoords × 1024) + a compression header
 * (u8 type: 0x00 none, 0x11 LZ11; u24 size, or 0 + u32 when ≥ 16 MB) + the texture data.
 * Data: rows top-down as in the image, 8 x 8 tiles in rows, pixels of a tile in Morton order;
 * every multi-byte texel little-endian (RGBA8 = bytes A B G R).
 */

export const T3X_FORMATS = ['rgba8', 'rgb8', 'rgba5551', 'rgb565', 'rgba4', 'la8'] as const;
export type T3XFormat = (typeof T3X_FORMATS)[number];
/**
 * Formats the build encodes here (byte-identical to tex3ds); la8 stays with tex3ds: its luminance (ImageMagick gray)
 * differs by 1 on some translucent texels, and only an explicit importer override picks it.
 */
export const T3X_IN_PROCESS: readonly string[] = ['rgba8', 'rgb8', 'rgba5551', 'rgb565', 'rgba4'];

/** GPU_TEXCOLOR values */
const GPU_FORMAT: Record<T3XFormat, number> = { rgba8: 0, rgb8: 1, rgba5551: 2, rgb565: 3, rgba4: 4, la8: 5 };
const BYTES: Record<T3XFormat, number> = { rgba8: 4, rgb8: 3, rgba5551: 2, rgb565: 2, rgba4: 2, la8: 2 };

/** Morton offset of (x, y) inside an 8 x 8 tile */
const MORTON = /* @__PURE__ */ (() => {
  const m = new Uint8Array(64);
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++)
      m[y * 8 + x] = (x & 1) | ((y & 1) << 1) | ((x & 2) << 1) | ((y & 2) << 2) | ((x & 4) << 2) | ((y & 4) << 3);
  return m;
})();

/** sRGB byte → linear (0..1) */
const TO_LINEAR = /* @__PURE__ */ (() => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    t[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  return t;
})();
/**
 * tex3ds' luminance (ImageMagick gray): ImageMagick's Rec. 709 weights on linear values, encoded back to sRGB as a
 * 16-bit quantum, then its high byte (matches tex3ds on every colour of the test)
 */
function luminance(r: number, g: number, b: number): number {
  const y = 0.212656 * TO_LINEAR[r] + 0.715158 * TO_LINEAR[g] + 0.072186 * TO_LINEAR[b];
  const s = y <= 0.0031308 ? y * 12.92 : 1.055 * Math.pow(y, 1 / 2.4) - 0.055;
  return Math.min(255, Math.max(0, Math.floor(s * 65535) >> 8));
}

/** Texture data of an RGBA image (rows top-down, width / height powers of two ≥ 8) in a PICA format. */
export function encodeTexels(rgba: Uint8Array, width: number, height: number, format: T3XFormat): Uint8Array {
  const bpp = BYTES[format];
  const out = new Uint8Array(width * height * bpp);
  const tilesX = width >> 3;
  for (let y = 0; y < height; y++) {
    const gy = y; // tex3ds keeps the rows top-down (the texcoords of the subtexture flip v)
    const tileRow = gy >> 3, iy = gy & 7;
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const a = rgba[s + 3];
      // fully transparent texels are stored black (like tex3ds)
      const r = a ? rgba[s] : 0, g = a ? rgba[s + 1] : 0, b = a ? rgba[s + 2] : 0;
      const tile = tileRow * tilesX + (x >> 3);
      const o = (tile * 64 + MORTON[iy * 8 + (x & 7)]) * bpp;
      switch (format) {
        case 'rgba8':
          out[o] = a, out[o + 1] = b, out[o + 2] = g, out[o + 3] = r;
          break;
        case 'rgb8':
          out[o] = b, out[o + 1] = g, out[o + 2] = r;
          break;
        case 'rgba5551': {
          const v = ((r >> 3) << 11) | ((g >> 3) << 6) | ((b >> 3) << 1) | (a >= 128 ? 1 : 0);
          out[o] = v & 255, out[o + 1] = v >> 8;
          break;
        }
        case 'rgb565': {
          const v = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
          out[o] = v & 255, out[o + 1] = v >> 8;
          break;
        }
        case 'rgba4': {
          const v = ((r >> 4) << 12) | ((g >> 4) << 8) | ((b >> 4) << 4) | (a >> 4);
          out[o] = v & 255, out[o + 1] = v >> 8;
          break;
        }
        case 'la8':
          out[o] = a, out[o + 1] = luminance(r, g, b);
          break;
      }
    }
  }
  return out;
}

/**
 * LZ11 (the DS / 3DS BIOS format ctrulib's decompress_LZ11 reads): hash-chained longest-match search over a
 * 4 KB window, matches 3 .. 65808 bytes. Returns the data without its 4-byte header.
 */
export function lz11(src: Uint8Array): Uint8Array {
  const n = src.length;
  const out = new Uint8Array(n + (n >> 3) + 16);
  let op = 0;
  const HASH = 1 << 15;
  const head = new Int32Array(HASH).fill(-1);
  const prev = new Int32Array(4096).fill(-1); // chain links indexed by position & 4095
  const hash3 = (p: number) => (((src[p] << 16) | (src[p + 1] << 8) | src[p + 2]) * 2654435761) >>> 17;
  const insert = (p: number) => {
    if (p + 2 >= n) return;
    const h = hash3(p);
    prev[p & 4095] = head[h];
    head[h] = p;
  };
  const MAX_CHAIN = 48;
  let ip = 0;
  while (ip < n) {
    const flagPos = op++;
    let flags = 0;
    for (let bit = 7; bit >= 0 && ip < n; bit--) {
      let bestLen = 0, bestDist = 0;
      if (ip + 2 < n) {
        const maxLen = Math.min(65808, n - ip);
        let cand = head[hash3(ip)];
        let chain = MAX_CHAIN;
        while (cand >= 0 && ip - cand <= 4096 && chain-- > 0) {
          if (src[cand + bestLen] === src[ip + bestLen]) {
            let l = 0;
            while (l < maxLen && src[cand + l] === src[ip + l]) l++;
            if (l > bestLen) {
              bestLen = l;
              bestDist = ip - cand;
              if (l === maxLen) break;
            }
          }
          const next = prev[cand & 4095];
          if (next >= cand) break; // overwritten link (outside the window)
          cand = next;
        }
      }
      if (bestLen >= 3) {
        flags |= 1 << bit;
        const d = bestDist - 1;
        if (bestLen <= 16) {
          out[op++] = ((bestLen - 1) << 4) | (d >> 8);
          out[op++] = d & 255;
        } else if (bestLen <= 0x110) {
          const l = bestLen - 0x11;
          out[op++] = l >> 4;
          out[op++] = ((l & 15) << 4) | (d >> 8);
          out[op++] = d & 255;
        } else {
          const l = bestLen - 0x111;
          out[op++] = 0x10 | (l >> 12);
          out[op++] = (l >> 4) & 255;
          out[op++] = ((l & 15) << 4) | (d >> 8);
          out[op++] = d & 255;
        }
        for (let k = 0; k < bestLen; k++) insert(ip + k);
        ip += bestLen;
      } else {
        out[op++] = src[ip];
        insert(ip);
        ip++;
      }
      if (op > out.length - 8) return src.slice(0, 0); // incompressible: the caller keeps it uncompressed
    }
    out[flagPos] = flags;
  }
  return out.subarray(0, op);
}

/** Inverse of lz11 (tests). */
export function unlz11(data: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let ip = 0, op = 0;
  while (op < size) {
    const flags = data[ip++];
    for (let bit = 7; bit >= 0 && op < size; bit--) {
      if (!(flags & (1 << bit))) {
        out[op++] = data[ip++];
        continue;
      }
      const b0 = data[ip++];
      let len: number, disp: number;
      if (b0 >> 4 === 0) {
        const b1 = data[ip++], b2 = data[ip++];
        len = (((b0 & 15) << 4) | (b1 >> 4)) + 0x11;
        disp = (((b1 & 15) << 8) | b2) + 1;
      } else if (b0 >> 4 === 1) {
        const b1 = data[ip++], b2 = data[ip++], b3 = data[ip++];
        len = (((b0 & 15) << 12) | (b1 << 4) | (b2 >> 4)) + 0x111;
        disp = (((b2 & 15) << 8) | b3) + 1;
      } else {
        const b1 = data[ip++];
        len = (b0 >> 4) + 1;
        disp = (((b0 & 15) << 8) | b1) + 1;
      }
      for (let k = 0; k < len; k++, op++) out[op] = out[op - disp];
    }
  }
  return out;
}

function compressionHeader(type: number, size: number): Uint8Array {
  if (size < 1 << 24) return Uint8Array.of(type, size & 255, (size >> 8) & 255, (size >> 16) & 255);
  return Uint8Array.of(type, 0, 0, 0, size & 255, (size >> 8) & 255, (size >> 16) & 255, (size >>> 24) & 255);
}

/** The 17-byte header of a single-subtexture 2D texture whose image fills `w` x `h` of a `storeW` x `storeH` texture. */
export function t3xHeader(gpuFormat: number, storeW: number, storeH: number, w: number, h: number): Uint8Array {
  const b = new Uint8Array(17);
  const dv = new DataView(b.buffer);
  dv.setUint16(0, 1, true);
  b[2] = ((Math.log2(storeW) - 3) & 7) | (((Math.log2(storeH) - 3) & 7) << 3);
  b[3] = gpuFormat;
  b[4] = 0;
  dv.setUint16(5, w, true);
  dv.setUint16(7, h, true);
  dv.setUint16(9, 0, true); // left
  dv.setUint16(11, 1024, true); // top
  dv.setUint16(13, Math.round((w / storeW) * 1024), true); // right
  dv.setUint16(15, Math.round((1 - h / storeH) * 1024), true); // bottom
  return b;
}

/**
 * A complete `.t3x` of an RGBA image already padded to `storeW` x `storeH` (rows top-down), showing `w` x `h` of
 * it. `compress`: LZ11 when it saves space, else stored raw.
 */
export function encodeT3X(rgba: Uint8Array, storeW: number, storeH: number, w: number, h: number, format: T3XFormat, compress = true): Uint8Array {
  const texels = encodeTexels(rgba, storeW, storeH, format);
  const header = t3xHeader(GPU_FORMAT[format], storeW, storeH, w, h);
  const packed = compress ? lz11(texels) : null;
  const useLz = !!packed && packed.length > 0 && packed.length < texels.length * 0.97;
  const ch = compressionHeader(useLz ? 0x11 : 0x00, texels.length);
  const body = useLz ? packed! : texels;
  const out = new Uint8Array(header.length + ch.length + body.length);
  out.set(header, 0);
  out.set(ch, header.length);
  out.set(body, header.length + ch.length);
  return out;
}
