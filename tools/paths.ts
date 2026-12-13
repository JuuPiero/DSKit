/**
 * Where things are in a DSKit checkout, and the 3DS library checkouts an app links. DSKit's TypeScript
 * is bundled into the consumer's build code (tsconfig path `@dskit/*`), so it can't find its own folder
 * from `import.meta.url`: consumers pass the root they resolved (option / env / sibling guess).
 */
import fs from 'node:fs';
import path from 'node:path';
import { type PrebuiltLib, findSibling } from './native';

export interface DSKitPaths {
  root: string;
  /** makerom.exe / bannertool.exe (Windows) */
  bin: string;
  /** -I for native code: <dsk/platform.h> ... */
  nativeInclude: string;
  /** every runtime source an app compiles (platform, boot diagnostics, GPU profile log, scripted input) */
  nativeSources: string[];
  /** dsk/lang.h support (strings, number formatting): apps running code of the TypeScript compiler on dsk::'s language runtime */
  langSources: string[];
  /** dsk/audio.h (clips, DSP voices, streaming, host mixer) */
  audioSources: string[];
  /** decoders of compressed clips, compiled only when a clip needs them (they register themselves) */
  audioDecoders: { ogg: string; mp3: string };
  /** dsk/net.h (TCP / UDP sockets, WebSocket client + server): apps that use the network (3DS: soc:u, link nothing more; host: Winsock needs -lws2_32) */
  netSources: string[];
}

export function dskitPaths(root: string): DSKitPaths {
  const src = path.join(root, 'native', 'src');
  return {
    root,
    bin: path.join(root, 'bin'),
    nativeInclude: path.join(root, 'native', 'include'),
    nativeSources: ['platform.cpp', 'boot.cpp', 'gpuprof.cpp', 'replay.cpp'].map((f) => path.join(src, f)),
    langSources: [path.join(src, 'lang.cpp')],
    audioSources: [path.join(src, 'audio.cpp')],
    audioDecoders: { ogg: path.join(src, 'audio_ogg.cpp'), mp3: path.join(src, 'audio_mp3.cpp') },
    netSources: [path.join(src, 'net.cpp')],
  };
}

/**
 * Bullet Physics 2.89 (native/third_party/bullet, zlib license) as a static library for `buildNative({ libs })`, plus
 * its include folder (`#include <btBulletDynamicsCommon.h>`, a system include: Bullet's own warnings stay quiet).
 * Shared by the engines' 3D physics; `name` = the cached archive's name.
 */
export function bulletLibrary(root: string, name = 'dsk_bullet'): { lib: { name: string; sources: string[]; flags: string[] }; includeDir: string } {
  const src = path.join(root, 'native', 'third_party', 'bullet', 'src').split(path.sep).join('/');
  const sources: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = `${d}/${e.name}`;
      if (e.isDirectory()) walk(f);
      else if (e.name.endsWith('.cpp')) sources.push(f);
    }
  };
  if (fs.existsSync(src)) walk(src);
  sources.sort();
  return { lib: { name, sources, flags: ['-std=gnu++17', '-fno-rtti', '-fno-exceptions', `-I${src}`] }, includeDir: src };
}

/** Folders of the sibling library checkouts. */
export interface Libraries {
  dskit: string;
  threeds: string;
  twods: string;
  opengl3ds: string;
  /** InputDeck3DS (keyboard / touchpad panel), only needed by apps using dsk/keydeck.h */
  inputdeck: string;
}

/**
 * Resolves the library checkouts: explicit values first, then `<from>/../../Source/<Name>` and the other
 * sibling guesses of `findSibling`, then `extra` folders that hold the checkouts (e.g. 'F:/Workspace/Source').
 */
export function resolveLibraries(from: string, given: Partial<Libraries> = {}, extra: string[] = []): Libraries {
  const find = (name: string) => findSibling(name, from, extra.map((d) => path.join(d, name)));
  return {
    dskit: given.dskit || find('DSKit'),
    threeds: given.threeds || find('ThreeDS'),
    twods: given.twods || find('TwoDS'),
    opengl3ds: given.opengl3ds || find('Opengl3DS'),
    inputdeck: given.inputdeck || find('InputDeck3DS'),
  };
}

/**
 * The KeyDeck overlay (dsk/keydeck.h: PC keyboard + touchpad on the bottom screen): DSKit's source + InputDeck3DS's
 * sources and include folder. Throws when the InputDeck3DS checkout is missing.
 */
export function keydeckBuild(libs: Libraries): { sources: string[]; includeDirs: string[] } {
  const panel = path.join(libs.inputdeck, 'source', 'panel.cpp');
  if (!fs.existsSync(panel)) throw new Error(`KeyDeck needs the InputDeck3DS checkout (looked in ${libs.inputdeck}): set its folder in the build options or put it next to DSKit`);
  return {
    sources: [path.join(libs.dskit, 'native', 'src', 'keydeck.cpp'), ...['panel.cpp', 'framebuffer.cpp', 'telex.cpp'].map((f) => path.join(libs.inputdeck, 'source', f))],
    includeDirs: [path.join(libs.inputdeck, 'include')],
  };
}

/** The prebuilt archives of a pipeline: 3D = ThreeDS, 2D = TwoDS (both = both), always Opengl3DS's noglsl build. */
export function pipelineLibs(libs: Libraries, pipeline: 0 | 1 | 2): PrebuiltLib[] {
  const out: PrebuiltLib[] = [];
  for (const p of pipeline === 2 ? [0, 1] : [pipeline]) out.push(p ? { name: 'ThreeDS', root: libs.threeds, file: 'libthreeds.a', make: 'make' } : { name: 'TwoDS', root: libs.twods, file: 'libtwods.a', make: 'make' });
  out.push({ name: 'Opengl3DS', root: libs.opengl3ds, file: 'libopengl3ds_noglsl.a', make: 'make noglsl' });
  return out;
}

/**
 * Include / library folders and link order for buildNative: both pipelines link with
 * --allow-multiple-definition (TwoDS and ThreeDS both embed stb_image / font8x8: the first wins).
 */
export function pipelineLink(libs: Libraries, pipeline: 0 | 1 | 2) {
  return {
    libraryIncludeDirs: [path.join(libs.threeds, 'include'), path.join(libs.twods, 'include'), path.join(libs.opengl3ds, 'include')],
    libraryDirs: [path.join(libs.threeds, 'lib'), path.join(libs.twods, 'lib'), path.join(libs.opengl3ds, 'lib')],
    linkLibs: [...(pipeline === 2 ? ['-lthreeds', '-ltwods'] : pipeline ? ['-lthreeds'] : ['-ltwods']), '-lopengl3ds_noglsl'],
    linkFlags: pipeline === 2 ? ['-Wl,--allow-multiple-definition'] : [],
  };
}
