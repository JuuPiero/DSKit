/**
 * Native build of a 3DS homebrew app with devkitARM, run directly from Node (no make / msys shell):
 * compiles the app's C / C++ sources, third-party libraries into cached archives, links with
 * prebuilt libraries (ThreeDS / TwoDS / Opengl3DS...) + citro3d + libctru and packs the .3dsx
 * (smdhtool + 3dsxtool, romfs folder).
 * Objects are cached in `buildDir` with gcc's dependency files (-MMD) and the flags they were built
 * with: only changed sources recompile.
 *
 * Flags every app gets (docs/hardware-rules.md): armv6k / mpcore / hard float, `-ffast-math`
 * (std::isnan / isinf fold to false — never use NaN / Infinity sentinels), -mword-relocations,
 * function / data sections + --gc-sections, no RTTI, exceptions only on request.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const exe = process.platform === 'win32' ? '.exe' : '';

/** devkitPro folder: $DEVKITPRO (msys path mapped to C:), else the usual install places. */
export function defaultDevkitPro(): string {
  const env = process.env.DEVKITPRO;
  const candidates = [env, env?.replace(/^\/opt\/devkitpro/, 'C:/devkitPro'), 'C:/devkitPro', 'D:/devkitPro', 'E:/devkitPro', 'E:/App/devkitPro', '/opt/devkitpro'];
  return firstExisting(candidates) ?? 'C:/devkitPro';
}

export function firstExisting(list: (string | undefined | null)[]): string | undefined {
  for (const p of list) if (p && fs.existsSync(p)) return p;
  return undefined;
}

/**
 * A sibling library checkout (ThreeDS, TwoDS, Opengl3DS, DSKit): `<from>/../../Source/<name>`,
 * `<from>/../<name>`, `<from>/../../<name>`, then the extra candidates. Falls back to the first guess.
 */
export function findSibling(name: string, from: string, extra: string[] = []): string {
  const guesses = [path.resolve(from, '..', '..', 'Source', name), path.resolve(from, '..', name), path.resolve(from, '..', '..', name), ...extra];
  return firstExisting(guesses) ?? guesses[0];
}

export function toolPaths(devkitPro: string) {
  const bin = path.join(devkitPro, 'devkitARM', 'bin');
  const tools = path.join(devkitPro, 'tools', 'bin');
  return {
    gxx: path.join(bin, `arm-none-eabi-g++${exe}`),
    gcc: path.join(bin, `arm-none-eabi-gcc${exe}`),
    ar: path.join(bin, `arm-none-eabi-gcc-ar${exe}`),
    tex3ds: path.join(tools, `tex3ds${exe}`),
    smdhtool: path.join(tools, `smdhtool${exe}`),
    dsxtool: path.join(tools, `3dsxtool${exe}`),
    libctru: path.join(devkitPro, 'libctru'),
  };
}

/** A prebuilt static library the app links (checked before the build, stale check against its sources). */
export interface PrebuiltLib {
  /** display name (ThreeDS) */
  name: string;
  /** checkout folder (has lib/, include/, source/ or src/) */
  root: string;
  /** archive file name under lib/ (libthreeds.a) */
  file: string;
  /** command that rebuilds it (make, make noglsl) */
  make: string;
}

/** Problems that stop the build before it starts (missing devkitPro parts / libraries). */
export function checkToolchain(devkitPro: string, libs: PrebuiltLib[]): string[] {
  const p = toolPaths(devkitPro);
  const errors: string[] = [];
  for (const [label, f] of [['devkitARM g++', p.gxx], ['tex3ds', p.tex3ds], ['smdhtool', p.smdhtool], ['3dsxtool', p.dsxtool], ['libctru', path.join(p.libctru, 'lib', 'libctru.a')], ['citro3d', path.join(p.libctru, 'lib', 'libcitro3d.a')]] as const) {
    if (!fs.existsSync(f)) errors.push(`${label} not found (${f}) — install devkitPro (3ds-dev) or set the devkitPro option / DEVKITPRO`);
  }
  for (const l of libs) {
    const f = path.join(l.root, 'lib', l.file);
    if (!fs.existsSync(f)) errors.push(`${l.name} not built (${f}) — run ${l.make} in ${l.root}`);
  }
  return errors;
}

/** Newest mtime of the files below `dir` (sources / headers of a library). */
function newestBelow(dir: string): number {
  let t = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) t = Math.max(t, newestBelow(p));
    else if (/\.(c|cc|cpp|h|hpp|inl|pica|v\.pica|glsl)$/.test(e.name)) t = Math.max(t, fs.statSync(p).mtimeMs);
  }
  return t;
}

/**
 * Libraries built before their latest source change: the app links the prebuilt .a files (an
 * Opengl3DS fix built with `make` only leaves libopengl3ds_noglsl.a — what apps link — stale).
 */
export function staleLibraries(libs: PrebuiltLib[]): string[] {
  const out: string[] = [];
  for (const l of libs) {
    const lib = path.join(l.root, 'lib', l.file);
    if (!fs.existsSync(lib)) continue;
    const src = Math.max(newestBelow(path.join(l.root, 'source')), newestBelow(path.join(l.root, 'src')), newestBelow(path.join(l.root, 'include')));
    if (src > fs.statSync(lib).mtimeMs) out.push(`${l.name}: lib/${l.file} is older than its sources — run \`${l.make}\` in ${l.root}`);
  }
  return out;
}

export function run(cmd: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(cmd)} exited with ${code}\n${out.trim()}`))));
  });
}

export const ARCH = ['-march=armv6k', '-mtune=mpcore', '-mfloat-abi=hard', '-mtp=soft'];

/** True when the object is missing or older than its source / any header of its .d file. */
function stale(obj: string, src: string, flagsKey: string): boolean {
  if (!fs.existsSync(obj)) return true;
  const ot = fs.statSync(obj).mtimeMs;
  const keyFile = obj + '.flags';
  if (!fs.existsSync(keyFile) || fs.readFileSync(keyFile, 'utf8') !== flagsKey) return true;
  if (fs.statSync(src).mtimeMs > ot) return true;
  const dep = obj.replace(/\.o$/, '.d');
  if (!fs.existsSync(dep)) return true;
  const text = fs.readFileSync(dep, 'utf8').replace(/\\\r?\n/g, ' ');
  // "target.o: dep dep ..." — the target may start with a drive letter: find ".o:" rather than ":"
  const m = /\.o:\s/.exec(text);
  if (!m) return true;
  const files = text.slice(m.index + 3).trim().split(/(?<!\\)\s+/).map((f) => f.replace(/\\ /g, ' ')).filter(Boolean);
  for (const f of files) {
    try {
      if (fs.statSync(f).mtimeMs > ot) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** A third-party library compiled into a cached static archive (`<buildDir>/lib<name>.a`). */
export interface NativeLib {
  name: string;
  sources: string[];
  /** compiler flags of its own sources (language standard, defines, include dirs) */
  flags: string[];
  /** C sources (.c) use these instead (gcc) */
  cflags?: string[];
}

export interface NativeBuildOptions {
  devkitPro: string;
  /** the app's sources (runtime, generated code, main) */
  sources: string[];
  /** include folders of the app (before the libraries' include folders) */
  includeDirs: string[];
  /** include folders of the prebuilt libraries (libctru's is added last) */
  libraryIncludeDirs?: string[];
  /** third-party headers: -isystem (no -Wall noise from them) */
  systemIncludeDirs?: string[];
  defines: string[];
  buildDir: string;
  romfsDir: string;
  /** .3dsx path (the .elf / .smdh are written next to it) */
  output: string;
  title: string;
  description: string;
  author: string;
  /** 48x48 PNG */
  icon: string;
  /** -O2 */
  optimize: string;
  /** third-party libraries compiled from source, linked before the prebuilt ones */
  libs?: NativeLib[];
  /** -L folders of the prebuilt libraries (libctru's lib is added last) */
  libraryDirs?: string[];
  /** prebuilt libraries in link order, e.g. ['-lthreeds', '-lopengl3ds_noglsl'] (-lcitro3d -lctru -lm are appended) */
  linkLibs?: string[];
  /** extra linker flags (e.g. -Wl,--allow-multiple-definition) */
  linkFlags?: string[];
  /** the code uses throw / try: C++ exceptions on (zero-cost tables) */
  exceptions?: boolean;
  log(msg: string): void;
  /** percent of the whole build (compiling = 56..89, linking 90, packing 94) */
  progress?(percent: number, stage: string): void;
}

export async function buildNative(o: NativeBuildOptions): Promise<{ elf: string; compiled: number; cached: number }> {
  const t = toolPaths(o.devkitPro);
  fs.mkdirSync(o.buildDir, { recursive: true });
  const includes = [...o.includeDirs, ...(o.libraryIncludeDirs ?? []), path.join(t.libctru, 'include')].map((d) => `-I${d}`);
  for (const d of o.systemIncludeDirs ?? []) includes.push('-isystem', d);
  const flags = [o.optimize, '-Wall', '-mword-relocations', '-ffunction-sections', '-fdata-sections', '-ffast-math', ...ARCH, '-D__3DS__', ...o.defines.map((d) => `-D${d}`), '-fno-rtti', o.exceptions ? '-fexceptions' : '-fno-exceptions', '-std=gnu++17', ...includes];
  const flagsKey = flags.join(' ');
  const objects: string[] = [];
  const jobs: { src: string; obj: string }[] = [];
  const used = new Set<string>();
  for (const src of o.sources) {
    let base = path.basename(src).replace(/\.(cpp|cc|c)$/, '');
    for (let k = 2; used.has(base); k++) base = `${path.basename(src).replace(/\.(cpp|cc|c)$/, '')}_${k}`;
    used.add(base);
    const obj = path.join(o.buildDir, `${base}.o`);
    objects.push(obj);
    if (stale(obj, src, flagsKey)) jobs.push({ src, obj });
  }
  // third-party libraries: their own flags, objects under <buildDir>/<lib>/, one archive each
  const archives: string[] = [];
  const libJobs: { src: string; obj: string; args: string[]; c: boolean }[] = [];
  for (const lib of o.libs ?? []) {
    const dir = path.join(o.buildDir, lib.name);
    fs.mkdirSync(dir, { recursive: true });
    const libFlags = [o.optimize, '-mword-relocations', '-ffunction-sections', '-fdata-sections', ...ARCH, '-D__3DS__', '-DNDEBUG', '-w'];
    const libObjs: string[] = [];
    let changed = false;
    const seen = new Set<string>();
    for (const src of lib.sources) {
      const c = src.endsWith('.c');
      let base = path.basename(src).replace(/\.(cpp|cc|c)$/, '');
      for (let k = 2; seen.has(base); k++) base = `${path.basename(src).replace(/\.(cpp|cc|c)$/, '')}_${k}`;
      seen.add(base);
      const obj = path.join(dir, `${base}.o`);
      libObjs.push(obj);
      const args = [...libFlags, ...(c ? lib.cflags ?? lib.flags : lib.flags)];
      if (stale(obj, src, args.join(' '))) {
        libJobs.push({ src, obj, args, c });
        changed = true;
      }
    }
    const archive = path.join(o.buildDir, `lib${lib.name}.a`);
    archives.push(archive);
    if (changed || !fs.existsSync(archive)) libJobs.push({ src: '', obj: archive, args: libObjs, c: false });
  }
  const n = Math.max(1, Math.min(os.cpus().length, 8));
  const libQueue = libJobs.filter((j) => j.src);
  const total = libQueue.length + jobs.length;
  let done = 0;
  const reportCompile = () => o.progress?.(56 + 33 * done / total, `Compiling native code (${done}/${total})…`);
  if (total) reportCompile();
  const libErrors: string[] = [];
  const libWorker = async () => {
    for (let j = libQueue.shift(); j; j = libQueue.shift()) {
      const dep = j.obj.replace(/\.o$/, '.d');
      try {
        await run(j.c ? t.gcc : t.gxx, [...j.args, '-MMD', '-MF', dep, '-c', j.src, '-o', j.obj]);
        fs.writeFileSync(j.obj + '.flags', j.args.join(' '));
        done++;
        reportCompile();
      } catch (e) {
        libErrors.push((e as Error).message);
      }
    }
  };
  await Promise.all(Array.from({ length: n }, libWorker));
  if (libErrors.length) throw new Error(`C++ compilation of the third-party libraries failed:\n${libErrors.join('\n').slice(0, 6000)}`);
  for (const j of libJobs.filter((x) => !x.src)) {
    fs.rmSync(j.obj, { force: true });
    await run(t.ar, ['rcs', j.obj, ...j.args]);
  }
  const queue = [...jobs];
  const errors: string[] = [];
  const worker = async () => {
    for (let j = queue.shift(); j; j = queue.shift()) {
      const dep = j.obj.replace(/\.o$/, '.d');
      try {
        const out = await run(t.gxx, [...flags, '-MMD', '-MF', dep, '-c', j.src, '-o', j.obj]);
        fs.writeFileSync(j.obj + '.flags', flagsKey);
        done++;
        reportCompile();
        const warnings = out.split(/\r?\n/).filter((l) => /warning:/.test(l));
        for (const w of warnings.slice(0, 5)) o.log(`  ${w.trim()}`);
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
  };
  await Promise.all(Array.from({ length: n }, worker));
  if (errors.length) throw new Error(`C++ compilation failed:\n${errors.join('\n').slice(0, 6000)}`);

  const elf = o.output.replace(/\.3dsx$/, '.elf');
  o.progress?.(90, 'Linking 3DS executable…');
  await run(t.gxx, [
    '-specs=3dsx.specs', ...ARCH, '-Wl,--gc-sections',
    ...(o.linkFlags ?? []), `-Wl,-Map,${path.join(o.buildDir, 'app.map')}`,
    ...objects,
    ...archives,
    ...(o.libraryDirs ?? []).map((d) => `-L${d}`), `-L${path.join(t.libctru, 'lib')}`,
    ...(o.linkLibs ?? []), '-lcitro3d', '-lctru', '-lm',
    '-o', elf,
  ]);
  const smdh = o.output.replace(/\.3dsx$/, '.smdh');
  o.progress?.(94, 'Packaging .3dsx…');
  await run(t.smdhtool, ['--create', o.title, o.description, o.author, o.icon, smdh]);
  await run(t.dsxtool, [elf, o.output, `--smdh=${smdh}`, `--romfs=${o.romfsDir}`]);
  return { elf, compiled: total, cached: objects.length - jobs.length };
}

/** Every C / C++ source under a folder. */
export function findSources(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.(cpp|cc|c)$/.test(e.name)) out.push(f);
    }
  };
  walk(dir);
  return out.sort();
}

/** `#define` value as a C string literal. */
export const cString = (s: string) => JSON.stringify(s);

/**
 * Strong `__ctru_linear_heap_size` (MB of the app memory given to the GPU-visible linear heap) for the
 * generated main: libctru's weak default is half the app memory, at most 32 MB. 0 = keep the default.
 * On an Old 3DS (~64 MB for the app) 52 MB left too little C heap for the app to start: keep ≤ 40.
 */
export function linearHeapSource(mb: number): string {
  const v = Math.max(0, Math.min(96, Math.round(mb || 0)));
  return v ? `// linear heap size: overrides libctru's weak default split of the app memory\nextern "C" { unsigned int __ctru_linear_heap_size = ${v}u << 20; }\n` : '';
}
