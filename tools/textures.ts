/**
 * Textures for a 3DS build: decode (sharp), fit the PICA limits (≤ 1024 px, power-of-two storage) and write
 * a .t3x — uncompressed formats in-process (t3x.ts), ETC1 / ETC1A4 / LA8 through devkitPro's tex3ds.
 *  - sprite textures: downscaled only above the limit / importer maxSize, then *padded* to power-of-two
 *    storage with the image at the top-left (frames stay pixel exact)
 *  - material textures: *resized* to power-of-two sizes (UVs keep working)
 * Results are cached per job index in workDir (key = source + settings).
 * Importer keys read: maxSize, filterMode ('Point' = nearest), n3dsFormat (format override), __unpremultiply
 * (premultiplied source → straight alpha), __linear (linearize a sprite texture), __data (never linearize).
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { T3X_IN_PROCESS, encodeT3X, lz11, type T3XFormat } from './t3x';

export const TEXTURE_FORMATS = ['rgba8', 'rgb8', 'rgba5551', 'rgb565', 'rgba4', 'la8', 'etc1', 'etc1a4'] as const;
export type TextureFormat = (typeof TEXTURE_FORMATS)[number];

export interface TextureResult {
  width: number;
  height: number;
  storeWidth: number;
  storeHeight: number;
  format: number;
  /** shipped / source size */
  scale: number;
  bytes: number;
}

/** sharp's default export, passed by the consumer (DSKit has no node_modules of its own) */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SharpImage = any;
export type Sharp = (input?: any, options?: any) => SharpImage;

const pow2 = (n: number) => {
  let p = 8;
  while (p < n) p *= 2;
  return p;
};
const nearestPow2 = (n: number) => {
  const up = pow2(n);
  return up / 2 >= 8 && n - up / 2 < up - n ? up / 2 : up;
};

/** RGBA pixels (rows top-down, straight alpha) */
export interface Pixels {
  data: Buffer;
  width: number;
  height: number;
}

export interface TextureJob {
  /** output name: <outDir>/<index>.t3x */
  index: number;
  /** source image (absolute), a built-in name resolved by TextureBuildOptions.builtinPixels, or pixels made by the build (key = cache key) */
  source: string | { builtin: string } | { raw: Pixels; key: string };
  /** sprites are padded to power-of-two storage (pixel-exact frames); 3D textures resized */
  usage: 'sprite' | 'material';
  importer?: Record<string, any>;
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stdout.on('data', (d) => (err += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} failed (${code}): ${err.trim()}`))));
  });
}

export interface TextureBuildOptions {
  sharp: Sharp;
  tex3ds: string;
  /** cache + intermediate PNGs */
  workDir: string;
  /** romfs folder of the .t3x files */
  outDir: string;
  format: 'auto' | TextureFormat;
  /** linear color space: color textures of 3D materials are stored linear (normal / data maps never) */
  linear?: boolean;
  warn(msg: string): void;
  progress?(done: number, total: number): void;
  /** pixels of { builtin: name } sources (+ a version for their cache key) */
  builtinPixels?(name: string): Pixels;
  builtinVersion?: string;
}

/** A single-subtexture `.t3x` written uncompressed by tex3ds: its texture data LZ11-compressed when that saves 3 %+ */
function recompressT3X(file: string): void {
  const b = new Uint8Array(fs.readFileSync(file));
  if (b.length < 21 || b[0] !== 1 || b[1] !== 0 || b[17] !== 0x00) return;
  let size = b[18] | (b[19] << 8) | (b[20] << 16);
  let start = 21;
  if (size === 0) {
    size = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
    start = 25;
  }
  const body = b.subarray(start, start + size);
  const packed = lz11(body);
  if (!packed.length || packed.length >= body.length * 0.97) return;
  const head = size < 1 << 24 ? Uint8Array.of(0x11, size & 255, (size >> 8) & 255, (size >> 16) & 255) : Uint8Array.of(0x11, 0, 0, 0, size & 255, (size >> 8) & 255, (size >> 16) & 255, (size >>> 24) & 255);
  const out = new Uint8Array(17 + head.length + packed.length);
  out.set(b.subarray(0, 17), 0);
  out.set(head, 17);
  out.set(packed, 17 + head.length);
  fs.writeFileSync(file, out);
}

export async function buildTextures(jobs: TextureJob[], o: TextureBuildOptions): Promise<TextureResult[]> {
  fs.mkdirSync(o.workDir, { recursive: true });
  fs.mkdirSync(o.outDir, { recursive: true });
  const results: TextureResult[] = [];
  // one worker per core: tex3ds processes (ETC1) and sharp's decoding run in parallel; the in-process encoder
  // (t3x.ts) takes milliseconds
  const queue = jobs.map((j) => j);
  let done = 0;
  if (jobs.length) o.progress?.(0, jobs.length);
  const worker = async () => {
    for (let j = queue.shift(); j; j = queue.shift()) {
      results[j.index] = await buildOne(j, o);
      done++;
      o.progress?.(done, jobs.length);
    }
  };
  const n = Math.max(2, Math.min(16, os.cpus().length));
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}

async function buildOne(job: TextureJob, o: TextureBuildOptions): Promise<TextureResult> {
  const { sharp } = o;
  let img: SharpImage;
  let srcW: number, srcH: number;
  let keyBase: string;
  if (typeof job.source === 'string') {
    const st = fs.statSync(job.source);
    keyBase = `${job.source}|${st.size}|${st.mtimeMs}`;
    img = sharp(job.source).ensureAlpha();
    const meta = await sharp(job.source).metadata();
    srcW = meta.width ?? 1;
    srcH = meta.height ?? 1;
  } else if ('raw' in job.source) {
    const px = job.source.raw;
    keyBase = `raw:${job.source.key}`;
    img = sharp(px.data, { raw: { width: px.width, height: px.height, channels: 4 } });
    srcW = px.width;
    srcH = px.height;
  } else {
    if (!o.builtinPixels) throw new Error(`texture ${job.index}: built-in '${job.source.builtin}' without builtinPixels`);
    const px = o.builtinPixels(job.source.builtin);
    keyBase = `builtin:${job.source.builtin}|${o.builtinVersion ?? ''}`;
    img = sharp(px.data, { raw: { width: px.width, height: px.height, channels: 4 } });
    srcW = px.width;
    srcH = px.height;
  }
  const imp = job.importer ?? {};
  const limit = Math.min(1024, Number(imp.maxSize) > 0 ? Number(imp.maxSize) : 1024);
  let w = srcW, h = srcH;
  const k = Math.min(1, limit / Math.max(srcW, srcH));
  if (k < 1) {
    w = Math.max(1, Math.round(srcW * k));
    h = Math.max(1, Math.round(srcH * k));
  }
  let storeW: number, storeH: number;
  if (job.usage === 'sprite') {
    storeW = pow2(w);
    storeH = pow2(h);
  } else {
    storeW = Math.min(1024, nearestPow2(w));
    storeH = Math.min(1024, nearestPow2(h));
    w = storeW;
    h = storeH;
  }
  const raw = await img
    .resize(w, h, { fit: 'fill', kernel: imp.filterMode === 'Point' ? 'nearest' : 'lanczos3' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const d = raw.data;
  // premultiplied-alpha source (Spine atlas pages with pma: true): back to straight alpha (3DS blending)
  if (imp.__unpremultiply)
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3];
      if (a > 0 && a < 255) for (let c = 0; c < 3; c++) d[i + c] = Math.min(255, Math.round((d[i + c] * 255) / a));
    }
  // alpha present?
  let hasAlpha = false;
  for (let i = 3; i < d.length; i += 4)
    if (d[i] < 255) {
      hasAlpha = true;
      break;
    }
  const override = typeof imp.n3dsFormat === 'string' && (TEXTURE_FORMATS as readonly string[]).includes(imp.n3dsFormat) ? (imp.n3dsFormat as TextureFormat) : null;
  let fmt: TextureFormat = override ?? (o.format === 'auto' ? (job.usage === 'sprite' ? 'rgba8' : hasAlpha ? 'etc1a4' : 'etc1') : o.format);
  if (!hasAlpha && fmt === 'rgba8' && job.usage === 'material' && !override && o.format === 'auto') fmt = 'rgb8';
  // colors drawn by 3D materials (and package meshes asking for it: Spine pages in 3D) are stored linear
  const linearize = !!o.linear && (job.usage === 'material' || !!imp.__linear) && !imp.__data;
  if (linearize) {
    const lut = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      const c = i / 255;
      lut[i] = Math.round((c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) * 255);
    }
    for (let i = 0; i < d.length; i++) if ((i & 3) !== 3) d[i] = lut[d[i]];
  }
  const key = crypto.createHash('sha1').update(`${keyBase}|${job.usage}|${w}x${h}|${storeW}x${storeH}|${fmt}|${imp.filterMode}|${linearize ? 'lin' : 'srgb'}${imp.__unpremultiply ? '|unpm' : ''}`).digest('hex');
  const out = path.join(o.outDir, `${job.index}.t3x`);
  const keyFile = path.join(o.workDir, `${job.index}.key`);
  const cached = path.join(o.workDir, `${job.index}.t3x`);
  if (fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8') === key && fs.existsSync(cached)) {
    fs.copyFileSync(cached, out);
  } else if (T3X_IN_PROCESS.includes(fmt)) {
    // uncompressed formats: encoded here (t3x.ts, byte-identical to tex3ds) + LZ11 when it saves space
    const padded = new Uint8Array(storeW * storeH * 4);
    for (let y = 0; y < h; y++) padded.set(d.subarray(y * w * 4, (y + 1) * w * 4), y * storeW * 4);
    fs.writeFileSync(cached, encodeT3X(padded, storeW, storeH, storeW, storeH, fmt as T3XFormat));
    fs.copyFileSync(cached, out);
    fs.writeFileSync(keyFile, key);
  } else {
    // ETC1 / ETC1A4 / LA8: tex3ds, stored uncompressed (its `-z auto` tried every compressor: ~11 s on 1024 x 512),
    // then LZ11-compressed here when it saves space
    const png = path.join(o.workDir, `${job.index}.png`);
    await sharp(raw.data, { raw: { width: w, height: h, channels: 4 } })
      .extend({ top: 0, left: 0, right: storeW - w, bottom: storeH - h, background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toFile(png);
    const args = ['-f', fmt, '-z', 'none', '-o', cached, png];
    if (fmt.startsWith('etc1')) args.splice(2, 0, '-q', 'medium');
    await run(o.tex3ds, args);
    recompressT3X(cached);
    fs.copyFileSync(cached, out);
    fs.writeFileSync(keyFile, key);
  }
  const scale = w / srcW;
  return {
    width: w,
    height: h,
    storeWidth: storeW,
    storeHeight: storeH,
    format: TEXTURE_FORMATS.indexOf(fmt),
    scale: job.usage === 'sprite' ? scale : 1,
    bytes: fs.statSync(out).size,
  };
}
