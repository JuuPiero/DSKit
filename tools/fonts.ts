/**
 * Fonts for the 3DS build: TrueType outlines rasterized at build time into glyph atlases (one per
 * font, pixel size and weight) that the runtime draws as textured quads — no font engine in the game.
 *
 *  - `TrueTypeFont`: a small reader of TrueType (`glyf`) fonts — head / hhea / maxp / hmtx / cmap
 *    (formats 4 and 12) / loca / glyf with composite glyphs. CFF (OTF) and WOFF are not read.
 *  - `rasterizeGlyph`: exact-area scanline coverage of the flattened outline (non-zero winding,
 *    the accumulation method of font-rs), no hinting; bold = coverage dilated horizontally.
 *  - `bakeFont`: packs the glyphs of a character set into a power-of-two atlas (shelves), white
 *    + alpha = coverage (shipped as an LA8 .t3x), with Pia's metrics: the em size is the CSS font
 *    size (`fontSize` px = unitsPerEm), ascent / descent from hhea.
 * Sizes are what a Text needs on screen (font size × Canvas Scaler scale for UI, world size × camera
 * pixels per unit for TextRenderer), snapped to `FONT_SIZES`; the runtime scales the nearest one.
 */
import fs from 'node:fs';

export const FONT_SIZES = [8, 9, 10, 11, 12, 13, 14, 16, 18, 20, 22, 24, 28, 32, 36, 40, 48, 56, 64];

/** Printable ASCII + the Vietnamese letters (precomposed, both cases) + a few symbols. */
export function defaultCharset(): string {
  let s = '';
  for (let c = 0x20; c < 0x7f; c++) s += String.fromCharCode(c);
  s += 'ÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚÝàáâãèéêìíòóôõùúýĂăĐđĨĩŨũƠơƯư';
  s += 'ẠạẢảẤấẦầẨẩẪẫẬậẮắẰằẲẳẴẵẶặẸẹẺẻẼẽẾếỀềỂểỄễỆệỈỉỊịỌọỎỏỐốỒồỔổỖỗỘộỚớỜờỞởỠỡỢợỤụỦủỨứỪừỬửỮữỰựỲỳỴỵỶỷỸỹ';
  s += '…•–—‘’“”°©®×÷€';
  return s;
}

interface Pt {
  x: number;
  y: number;
  on: boolean;
}

/** Reader of a TrueType font file (glyf outlines). */
export class TrueTypeFont {
  readonly unitsPerEm: number;
  readonly ascender: number;
  readonly descender: number;
  readonly lineGap: number;
  readonly numGlyphs: number;
  private dv: DataView;
  private tables = new Map<string, { offset: number; length: number }>();
  private longLoca: boolean;
  private numHMetrics: number;
  private cmap = new Map<number, number>();

  constructor(bytes: Uint8Array) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const dv = this.dv;
    const version = dv.getUint32(0);
    if (version === 0x4f54544f) throw new Error('CFF (OTF) fonts are not supported by the 3DS font baker: use a TrueType (.ttf) font');
    if (version === 0x774f4646 || version === 0x774f4632) throw new Error('WOFF fonts are not supported by the 3DS font baker: use a TrueType (.ttf) font');
    if (version === 0x74746366) throw new Error('font collections (.ttc) are not supported: use a single .ttf');
    const n = dv.getUint16(4);
    for (let i = 0; i < n; i++) {
      const r = 12 + i * 16;
      const tag = String.fromCharCode(dv.getUint8(r), dv.getUint8(r + 1), dv.getUint8(r + 2), dv.getUint8(r + 3));
      this.tables.set(tag, { offset: dv.getUint32(r + 8), length: dv.getUint32(r + 12) });
    }
    for (const t of ['head', 'hhea', 'maxp', 'hmtx', 'cmap', 'loca', 'glyf']) if (!this.tables.has(t)) throw new Error(`not a TrueType font (no '${t}' table)`);
    const head = this.t('head');
    this.unitsPerEm = dv.getUint16(head + 18) || 1000;
    this.longLoca = dv.getInt16(head + 50) !== 0;
    const hhea = this.t('hhea');
    this.ascender = dv.getInt16(hhea + 4);
    this.descender = dv.getInt16(hhea + 6);
    this.lineGap = dv.getInt16(hhea + 8);
    this.numHMetrics = dv.getUint16(hhea + 34);
    this.numGlyphs = dv.getUint16(this.t('maxp') + 4);
    this.readCmap();
  }

  private t(tag: string): number {
    return this.tables.get(tag)!.offset;
  }

  private readCmap(): void {
    const dv = this.dv;
    const base = this.t('cmap');
    const n = dv.getUint16(base + 2);
    let best = -1, bestScore = -1;
    for (let i = 0; i < n; i++) {
      const r = base + 4 + i * 8;
      const pid = dv.getUint16(r), eid = dv.getUint16(r + 2), off = dv.getUint32(r + 4);
      const fmt = dv.getUint16(base + off);
      const score = fmt === 12 && (pid === 3 || pid === 0) ? 3 : fmt === 4 && ((pid === 3 && (eid === 1 || eid === 10)) || pid === 0) ? 2 : 0;
      if (score > bestScore) {
        bestScore = score;
        best = base + off;
      }
    }
    if (best < 0 || bestScore <= 0) throw new Error('the font has no Unicode cmap (format 4 / 12)');
    const fmt = dv.getUint16(best);
    if (fmt === 4) {
      const segX2 = dv.getUint16(best + 6);
      const ends = best + 14, starts = ends + segX2 + 2, deltas = starts + segX2, ranges = deltas + segX2;
      for (let s = 0; s < segX2 / 2; s++) {
        const end = dv.getUint16(ends + 2 * s), start = dv.getUint16(starts + 2 * s);
        const delta = dv.getInt16(deltas + 2 * s), ro = dv.getUint16(ranges + 2 * s);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          let g: number;
          if (ro === 0) g = (c + delta) & 0xffff;
          else {
            const at = ranges + 2 * s + ro + 2 * (c - start);
            g = dv.getUint16(at);
            if (g) g = (g + delta) & 0xffff;
          }
          if (g) this.cmap.set(c, g);
        }
      }
    } else {
      const groups = dv.getUint32(best + 12);
      for (let i = 0; i < groups; i++) {
        const r = best + 16 + i * 12;
        const start = dv.getUint32(r), end = dv.getUint32(r + 4), g0 = dv.getUint32(r + 8);
        for (let c = start; c <= end && c - start < 0x10000; c++) this.cmap.set(c, g0 + c - start);
      }
    }
  }

  glyphIndex(cp: number): number {
    return this.cmap.get(cp) ?? 0;
  }
  hasGlyph(cp: number): boolean {
    return this.cmap.has(cp);
  }

  advance(g: number): number {
    const i = Math.min(g, this.numHMetrics - 1);
    return this.dv.getUint16(this.t('hmtx') + 4 * i);
  }

  private glyphRange(g: number): [number, number] {
    const loca = this.t('loca');
    if (g >= this.numGlyphs) return [0, 0];
    const a = this.longLoca ? this.dv.getUint32(loca + 4 * g) : this.dv.getUint16(loca + 2 * g) * 2;
    const b = this.longLoca ? this.dv.getUint32(loca + 4 * g + 4) : this.dv.getUint16(loca + 2 * g + 2) * 2;
    return [a, b];
  }

  /** Contours of a glyph in font units (y up), composite glyphs flattened. */
  contours(g: number, depth = 0): Pt[][] {
    const [a, b] = this.glyphRange(g);
    if (b <= a || depth > 8) return [];
    const dv = this.dv;
    const p = this.t('glyf') + a;
    const nc = dv.getInt16(p);
    if (nc >= 0) {
      const ends: number[] = [];
      for (let i = 0; i < nc; i++) ends.push(dv.getUint16(p + 10 + 2 * i));
      const nPts = nc ? ends[nc - 1] + 1 : 0;
      let q = p + 10 + 2 * nc;
      q += 2 + dv.getUint16(q);
      const flags: number[] = [];
      while (flags.length < nPts) {
        const f = dv.getUint8(q++);
        flags.push(f);
        if (f & 8) {
          let r = dv.getUint8(q++);
          while (r-- > 0) flags.push(f);
        }
      }
      const xs: number[] = [], ys: number[] = [];
      let v = 0;
      for (const f of flags) {
        if (f & 2) {
          const d = dv.getUint8(q++);
          v += f & 16 ? d : -d;
        } else if (!(f & 16)) {
          v += dv.getInt16(q);
          q += 2;
        }
        xs.push(v);
      }
      v = 0;
      for (const f of flags) {
        if (f & 4) {
          const d = dv.getUint8(q++);
          v += f & 32 ? d : -d;
        } else if (!(f & 32)) {
          v += dv.getInt16(q);
          q += 2;
        }
        ys.push(v);
      }
      const out: Pt[][] = [];
      let s = 0;
      for (const e of ends) {
        const c: Pt[] = [];
        for (let i = s; i <= e; i++) c.push({ x: xs[i], y: ys[i], on: (flags[i] & 1) !== 0 });
        if (c.length) out.push(c);
        s = e + 1;
      }
      return out;
    }
    // composite
    const out: Pt[][] = [];
    let q = p + 10;
    for (;;) {
      const flags = dv.getUint16(q), sub = dv.getUint16(q + 2);
      q += 4;
      let dx: number, dy: number;
      if (flags & 1) {
        dx = dv.getInt16(q);
        dy = dv.getInt16(q + 2);
        q += 4;
      } else {
        dx = dv.getInt8(q);
        dy = dv.getInt8(q + 1);
        q += 2;
      }
      let m = [1, 0, 0, 1];
      const f2 = (o: number) => dv.getInt16(o) / 16384;
      if (flags & 8) {
        const s = f2(q);
        m = [s, 0, 0, s];
        q += 2;
      } else if (flags & 0x40) {
        m = [f2(q), 0, 0, f2(q + 2)];
        q += 4;
      } else if (flags & 0x80) {
        m = [f2(q), f2(q + 2), f2(q + 4), f2(q + 6)];
        q += 8;
      }
      if (!(flags & 2)) dx = dy = 0; // point-matched components: not supported (rare), placed at the origin
      for (const c of this.contours(sub, depth + 1)) out.push(c.map((pt) => ({ x: m[0] * pt.x + m[2] * pt.y + dx, y: m[1] * pt.x + m[3] * pt.y + dy, on: pt.on })));
      if (!(flags & 0x20)) break;
    }
    return out;
  }
}

/** Flattens TrueType contours (quadratic B-splines) into closed polylines, scaled + offset. */
export function flatten(contours: Pt[][], scale: number, ox: number, oy: number): number[][] {
  const polys: number[][] = [];
  for (const c of contours) {
    const n = c.length;
    if (n < 2) continue;
    // start on an on-curve point (or the midpoint of two off-curve points)
    let start = c.findIndex((p) => p.on);
    let first: { x: number; y: number };
    if (start < 0) {
      first = { x: (c[0].x + c[1].x) / 2, y: (c[0].y + c[1].y) / 2 };
      start = 0;
    } else first = c[start];
    const poly: number[] = [];
    const tx = (x: number) => x * scale + ox, ty = (y: number) => oy - y * scale;
    poly.push(tx(first.x), ty(first.y));
    let cur = first;
    let ctrl: Pt | null = null;
    const quad = (p0: { x: number; y: number }, p1: { x: number; y: number }, p2: { x: number; y: number }) => {
      const ddx = (p0.x - 2 * p1.x + p2.x) * scale, ddy = (p0.y - 2 * p1.y + p2.y) * scale;
      const dev = Math.hypot(ddx, ddy) / 4;
      const steps = Math.max(1, Math.min(16, Math.ceil(Math.sqrt(dev / 0.15))));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps, u = 1 - t;
        poly.push(tx(u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x), ty(u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y));
      }
    };
    const startOff = !c[start].on;
    for (let k = 1; k <= n; k++) {
      const p = c[(start + k) % n];
      if (p.on) {
        if (ctrl) quad(cur, ctrl, p);
        else poly.push(tx(p.x), ty(p.y));
        cur = p;
        ctrl = null;
      } else if (ctrl) {
        const mid = { x: (ctrl.x + p.x) / 2, y: (ctrl.y + p.y) / 2 };
        quad(cur, ctrl, mid);
        cur = mid as Pt;
        ctrl = p;
      } else ctrl = p;
    }
    // a contour of off-curve points only started at an implied midpoint: close back to it
    if (startOff) {
      if (ctrl) quad(cur, ctrl, first);
      else poly.push(tx(first.x), ty(first.y));
    }
    polys.push(poly);
  }
  return polys;
}

/** Coverage (0..1) of closed polylines in a w × h bitmap (non-zero winding, exact area). */
export function rasterize(polys: number[][], w: number, h: number): Float32Array {
  const stride = w + 2;
  const a = new Float32Array(stride * h + 4);
  const line = (x0: number, y0: number, x1: number, y1: number) => {
    if (Math.abs(y0 - y1) <= 1e-7) return;
    let dir = 1;
    if (y0 > y1) {
      dir = -1;
      [x0, y0, x1, y1] = [x1, y1, x0, y0];
    }
    const dxdy = (x1 - x0) / (y1 - y0);
    let x = x0;
    if (y0 < 0) x -= y0 * dxdy;
    const yEnd = Math.min(h, Math.ceil(y1));
    for (let y = Math.max(0, Math.floor(y0)); y < yEnd; y++) {
      const ls = y * stride;
      const dy = Math.min(y + 1, y1) - Math.max(y, y0);
      const xnext = x + dxdy * dy;
      const d = dy * dir;
      const xa = Math.min(x, xnext), xb = Math.max(x, xnext);
      const x0f = Math.floor(xa), x0i = x0f;
      const x1c = Math.ceil(xb), x1i = x1c;
      if (x0i < 0 || x1i > w + 1) {
        x = xnext;
        continue;
      }
      if (x1i <= x0i + 1) {
        const xmf = 0.5 * (x + xnext) - x0f;
        a[ls + x0i] += d - d * xmf;
        a[ls + x0i + 1] += d * xmf;
      } else {
        const s = 1 / (xb - xa);
        const xf = xa - x0f;
        const a0 = 0.5 * s * (1 - xf) * (1 - xf);
        const x1f = xb - x1c + 1;
        const am = 0.5 * s * x1f * x1f;
        a[ls + x0i] += d * a0;
        if (x1i === x0i + 2) a[ls + x0i + 1] += d * (1 - a0 - am);
        else {
          const a1 = s * (1.5 - xf);
          a[ls + x0i + 1] += d * (a1 - a0);
          for (let xi = x0i + 2; xi < x1i - 1; xi++) a[ls + xi] += d * s;
          const a2 = a1 + (x1i - x0i - 3) * s;
          a[ls + x1i - 1] += d * (1 - a2 - am);
        }
        a[ls + x1i] += d * am;
      }
      x = xnext;
    }
  };
  for (const p of polys) {
    const n = p.length / 2;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      line(p[2 * i], p[2 * i + 1], p[2 * j], p[2 * j + 1]);
    }
  }
  const out = new Float32Array(w * h);
  let acc = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < stride; x++) {
      acc += a[y * stride + x];
      if (x < w) out[y * w + x] = Math.min(1, Math.abs(acc));
    }
  }
  return out;
}

export interface BakedGlyph {
  cp: number;
  /** atlas rect (top-left origin, pixels) */
  x: number;
  y: number;
  w: number;
  h: number;
  /** bitmap left edge from the pen position, bitmap top above the baseline (pixels, y up) */
  xoff: number;
  yoff: number;
  advance: number;
}

export interface BakedFont {
  name: string;
  pixelSize: number;
  bold: boolean;
  ascent: number;
  descent: number;
  lineGap: number;
  glyphs: BakedGlyph[];
  atlas: { data: Buffer; width: number; height: number };
  /** characters asked for that the font does not have */
  missing: string;
}

const PAD = 1;

/** Rasterizes `chars` of a font at `pixelSize` (CSS px = em) into one atlas (≤ 1024 × 1024). */
export function bakeFont(font: TrueTypeFont, name: string, pixelSize: number, chars: Iterable<number>, bold = false): BakedFont {
  const scale = pixelSize / font.unitsPerEm;
  const dilate = bold ? Math.max(1, Math.round(pixelSize / 14)) : 0;
  const cells: { g: BakedGlyph; cov: Float32Array }[] = [];
  let missing = '';
  const seen = new Set<number>();
  for (const cp of chars) {
    if (seen.has(cp)) continue;
    seen.add(cp);
    if (cp !== 0x20 && cp !== 0xa0 && !font.hasGlyph(cp)) {
      if (cp > 0x20) missing += String.fromCodePoint(cp);
      continue;
    }
    const gi = font.glyphIndex(cp);
    const adv = font.advance(gi) * scale + dilate;
    const contours = font.contours(gi);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const c of contours)
      for (const p of c) {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y);
        maxY = Math.max(maxY, p.y);
      }
    if (!contours.length || !Number.isFinite(minX)) {
      cells.push({ g: { cp, x: 0, y: 0, w: 0, h: 0, xoff: 0, yoff: 0, advance: adv }, cov: new Float32Array(0) });
      continue;
    }
    const x0 = Math.floor(minX * scale), x1 = Math.ceil(maxX * scale);
    const y0 = Math.floor(minY * scale), y1 = Math.ceil(maxY * scale);
    const w = Math.max(1, x1 - x0) + dilate, h = Math.max(1, y1 - y0);
    let cov = rasterize(flatten(contours, scale, -x0, y1), w - dilate, h);
    if (dilate) {
      const d = new Float32Array(w * h);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          let m = 0;
          for (let k = 0; k <= dilate; k++) {
            const sx = x - k;
            if (sx >= 0 && sx < w - dilate) m = Math.max(m, cov[y * (w - dilate) + sx]);
          }
          d[y * w + x] = m;
        }
      cov = d;
    }
    cells.push({ g: { cp, x: 0, y: 0, w, h, xoff: x0, yoff: y1, advance: adv }, cov });
  }
  // shelf packing, tallest first
  const order = cells.filter((c) => c.g.w > 0).sort((p, q) => q.g.h - p.g.h || q.g.w - p.g.w);
  const area = order.reduce((n, c) => n + (c.g.w + PAD * 2) * (c.g.h + PAD * 2), 0);
  let W = 64;
  while (W * W < area * 1.3 && W < 1024) W *= 2;
  let H = 0;
  const pack = (width: number): number => {
    let x = 0, y = 0, rowH = 0;
    for (const c of order) {
      const cw = c.g.w + PAD * 2, ch = c.g.h + PAD * 2;
      if (x + cw > width) {
        x = 0;
        y += rowH;
        rowH = 0;
      }
      c.g.x = x + PAD;
      c.g.y = y + PAD;
      x += cw;
      rowH = Math.max(rowH, ch);
    }
    return y + rowH;
  };
  H = pack(W);
  while (H > W && W < 1024) {
    W *= 2;
    H = pack(W);
  }
  let AH = 8;
  while (AH < H) AH *= 2;
  if (AH > 1024) throw new Error(`font ${name} at ${pixelSize}px: too many glyphs for one 1024 × 1024 atlas (${order.length})`);
  const data = Buffer.alloc(W * AH * 4);
  for (let i = 0; i < W * AH; i++) {
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = 255;
  }
  for (const c of order) {
    const { x, y, w, h } = c.g;
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) data[((y + j) * W + x + i) * 4 + 3] = Math.round(Math.min(1, c.cov[j * w + i]) * 255);
  }
  return {
    name,
    pixelSize,
    bold,
    ascent: font.ascender * scale,
    descent: -font.descender * scale,
    lineGap: font.lineGap * scale,
    glyphs: cells.map((c) => c.g),
    atlas: { data, width: W, height: AH },
    missing,
  };
}

const fontCache = new Map<string, TrueTypeFont>();
/** Loads (and caches) a TrueType font file. */
export function loadFont(file: string): TrueTypeFont {
  const st = fs.statSync(file);
  const key = `${file}|${st.mtimeMs}|${st.size}`;
  let f = fontCache.get(key);
  if (!f) {
    f = new TrueTypeFont(new Uint8Array(fs.readFileSync(file)));
    fontCache.set(key, f);
  }
  return f;
}

/** The size in FONT_SIZES nearest to a wanted pixel size. */
export function snapFontSize(px: number): number {
  let best = FONT_SIZES[0];
  for (const s of FONT_SIZES) if (Math.abs(s - px) < Math.abs(best - px)) best = s;
  return best;
}
