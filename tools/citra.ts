/**
 * Runs a .3dsx in a **portable** Citra (a copy with `user/` next to citra.exe — never the owner's
 * installed Citra) for automated checks: waits until the app logs a done marker or a timeout, stops
 * only the process it started, returns the app's debug lines (svcOutputDebugString = Citra's
 * "Debug.Emulated" log lines) and the screenshots the app wrote to the SD card.
 *
 * Screenshots come from the app itself (dsk::platform::saveScreenshot: framebuffer read-back to
 * sdmc:/<name>.bmp → <citra>/user/sdmc/<name>.bmp): capturing the desktop grabbed other windows and
 * PrintWindow returns black with the Vulkan renderer. `readBmp` decodes them (24-bit, bottom-up).
 *
 * Citra's timings are instruction counts: compare numbers between runs, never quote them as hardware
 * speed. Citra does NOT validate PICA state — an app that draws here can still hang a console's GPU
 * (docs/hardware-rules.md).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface CitraRun {
  /** portable citra.exe (SDL frontend) */
  citra: string;
  rom: string;
  /** stop when a debug line contains this (e.g. 'PIA DONE'); without it the run lasts `timeoutSec` */
  doneMarker?: string;
  timeoutSec?: number;
  /** emulate a New 3DS (sdl2-config.ini is_new_3ds, restored afterwards); undefined = as configured */
  new3ds?: boolean;
  /** screenshot files the app writes (names under sdmc:/), deleted before the run */
  screenshots?: string[];
  /** extra files to place on the SD card before the run (relative sdmc path → bytes), e.g. 3ds/dspfirm.cdc */
  sdmc?: Record<string, Uint8Array>;
}

export interface CitraResult {
  /** the app's debug lines */
  lines: string[];
  /** true when doneMarker was seen */
  done: boolean;
  exitCode: number | null;
  /** absolute paths of the screenshots found (same order as asked; missing ones omitted) */
  screenshots: string[];
  /** Citra's full stderr log */
  log: string;
}

export function citraSdmc(citra: string): string {
  return path.join(path.dirname(citra), 'user', 'sdmc');
}

export async function runCitra(o: CitraRun): Promise<CitraResult> {
  const sdmc = citraSdmc(o.citra);
  fs.mkdirSync(sdmc, { recursive: true });
  for (const s of o.screenshots ?? []) fs.rmSync(path.join(sdmc, s), { force: true });
  for (const [rel, data] of Object.entries(o.sdmc ?? {})) {
    const f = path.join(sdmc, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, data);
  }
  const cfg = path.join(path.dirname(o.citra), 'user', 'config', 'sdl2-config.ini');
  let restore: string | null = null;
  if (o.new3ds !== undefined && fs.existsSync(cfg)) {
    restore = fs.readFileSync(cfg, 'utf8');
    fs.writeFileSync(cfg, restore.replace(/^is_new_3ds =.*$/m, `is_new_3ds = ${o.new3ds ? 1 : 0}`));
  }
  try {
    return await new Promise<CitraResult>((resolve) => {
      const p = spawn(o.citra, [o.rom], { cwd: path.dirname(o.citra), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let log = '';
      let done = false;
      const lines: string[] = [];
      const onData = (d: Buffer) => {
        const text = d.toString('utf8');
        log += text;
        for (const l of text.split(/\r?\n/)) {
          const m = /Debug\.Emulated[^:]*:[^:]*:\d*:\s*(.*)$/.exec(l) ?? /Debug\.Emulated.*?>\s*(.*)$/.exec(l);
          if (!m) continue;
          lines.push(m[1]);
          if (o.doneMarker && m[1].includes(o.doneMarker) && !done) {
            done = true;
            // let the app finish its last writes (screenshots are written before the marker)
            setTimeout(() => p.kill(), 500);
          }
        }
      };
      p.stdout.on('data', onData);
      p.stderr.on('data', onData);
      const timer = setTimeout(() => p.kill(), (o.timeoutSec ?? 120) * 1000);
      p.on('close', (code) => {
        clearTimeout(timer);
        const shots = (o.screenshots ?? []).map((s) => path.join(sdmc, s)).filter((f) => fs.existsSync(f));
        resolve({ lines, done, exitCode: code, screenshots: shots, log });
      });
    });
  } finally {
    if (restore !== null) fs.writeFileSync(cfg, restore);
  }
}

/** A 24 / 32-bit uncompressed BMP → RGBA rows top-down. */
export function readBmp(file: string): { width: number; height: number; data: Uint8Array } {
  const b = fs.readFileSync(file);
  const off = b.readUInt32LE(10);
  const width = b.readInt32LE(18);
  const rawH = b.readInt32LE(22);
  const bpp = b.readUInt16LE(28);
  const height = Math.abs(rawH);
  const stride = Math.ceil((width * bpp) / 32) * 4;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = off + (rawH > 0 ? height - 1 - y : y) * stride;
    for (let x = 0; x < width; x++) {
      const s = row + x * (bpp / 8), d = (y * width + x) * 4;
      data[d] = b[s + 2];
      data[d + 1] = b[s + 1];
      data[d + 2] = b[s];
      data[d + 3] = bpp === 32 ? b[s + 3] : 255;
    }
  }
  return { width, height, data };
}

/** Portable Citra from $CITRA, else a `CITRA=` line of the given env files (ThreeDS tools/local.env...). */
export function findCitra(envFiles: string[] = []): string | undefined {
  const fromEnv = process.env.CITRA;
  const fix = (p: string) => p.replace(/^\/([a-z])\//i, (_m, d: string) => `${d.toUpperCase()}:/`);
  if (fromEnv && fs.existsSync(fix(fromEnv))) return fix(fromEnv);
  for (const f of envFiles) {
    if (!fs.existsSync(f)) continue;
    const m = /^CITRA=(.+)$/m.exec(fs.readFileSync(f, 'utf8'));
    if (m && fs.existsSync(fix(m[1].trim()))) return fix(m[1].trim());
  }
  return undefined;
}
