/**
 * Where things are in a DSKit checkout, and the 3DS library checkouts an app links. DSKit's TypeScript
 * is bundled into the consumer's build code (tsconfig path `@dskit/*`), so it can't find its own folder
 * from `import.meta.url`: consumers pass the root they resolved (option / env / sibling guess).
 */
import path from 'node:path';
import { type PrebuiltLib, findSibling } from './native';

export interface DSKitPaths {
  root: string;
  /** makerom.exe / bannertool.exe (Windows) */
  bin: string;
  /** -I for native code: <dsk/platform.h> ... */
  nativeInclude: string;
  /** every runtime source an app compiles (platform, boot diagnostics, scripted input) */
  nativeSources: string[];
  /** dsk/lang.h support (strings, number formatting): apps running code of the TypeScript compiler on dsk::'s language runtime */
  langSources: string[];
}

export function dskitPaths(root: string): DSKitPaths {
  const src = path.join(root, 'native', 'src');
  return {
    root,
    bin: path.join(root, 'bin'),
    nativeInclude: path.join(root, 'native', 'include'),
    nativeSources: ['platform.cpp', 'boot.cpp', 'replay.cpp'].map((f) => path.join(src, f)),
    langSources: [path.join(src, 'lang.cpp')],
  };
}

/** Folders of the sibling library checkouts. */
export interface Libraries {
  dskit: string;
  threeds: string;
  twods: string;
  opengl3ds: string;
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
