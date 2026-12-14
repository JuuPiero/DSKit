# DSKit — notes for Claude

Shared, engine-independent half of the Nintendo 3DS build targets of the owner's TypeScript engines:
PiaEngine (`F:\Workspace\ts\PiaEngine\pia-packages\com.pia.3ds`) and Undot (`E:\Workspace\ts\Undot\plugins\Nintendo3DS`).
Drawing is in the sibling libraries ThreeDS / TwoDS / Opengl3DS (`F:\Workspace\Source\*`); DSKit never draws.

## Working with the owner
- Reply in Vietnamese. README.md is Vietnamese; code comments, CLAUDE.md and docs/ are English.
- Local commits only (no remote). Never push.
- **Read docs/hardware-rules.md before touching any native code or GPU-facing tool**: Citra does not
  validate PICA state; violations show as a black screen on a real 3DS only.

## How consumers use it
- TypeScript in `tools/` is bundled into each engine's build code: consumers map `@dskit/*` in their
  tsconfig (esbuild 0.28 honours tsconfig `paths` even with `packages: 'external'`). So DSKit code
  can't locate itself through `import.meta.url` — every function that needs a DSKit file takes the
  root (`dskitPaths(root)`). DSKit has no node_modules: never import npm packages here (sharp is passed
  in by the consumer, typed loosely as `Sharp`).
- `tools/` must stay engine-neutral: no Pia / Undot names, formats or paths. Engine-specific choices
  are parameters (romfs paths, CIA title / product code, built-in texture pixels via `builtinPixels`).
- Native code (`native/`) is compiled into every app by the consumer (`nativeSources`), namespace
  `dsk`. Keep it free of engine headers. Host builds (tests on the PC with g++) must compile it too:
  every 3DS call is behind `#ifdef __3DS__` with a host fallback.
- Diagnostics compiled into every app but empty unless the consumer defines them: `dsk/boot.h` (DSK_BOOT_LOG) and
  `dsk/gpuprof.h` (DSK_GPU_PROFILE: per-second GPU / CPU frame-time lines from Opengl3DS `gl3dsGpuProfile` +
  summary on the SD card). Both use Opengl3DS's GSP event callbacks: with the profile on, boot reads Opengl3DS's
  interrupt counters instead of installing callbacks (one callback per event in libctru).

## The compiler (compiler/)
- JavaScript built-ins (Math, Number, String, arrays, Map / Set, typed arrays) are `LIB_API` (libapi.ts): engines
  spread it into their API table and add Math.random / console.* themselves. C++ names inside entries are
  spelled with `NS` at call time (a leading `~` in `sfn` names), never at module load (the profile is built
  before `configureRuntime`).
- native/include/dsk/lang.h = the language runtime generated code needs, namespace `dsk` (forked from
  PiaNative script.h; Pia still has its own copy). An engine runtime pulls it into its namespace
  (`namespace e { using namespace ::dsk; namespace rt { using namespace ::dsk::rt; } }`) and keeps the DSKit
  names `dskCast_` / `dskObject_` / `DSK_STR` in its profile. Engine values print through an ADL
  `dskAppend(StrBuf&, const T&)`, objects through a member `dskDescribe_(StrBuf&) const`.
- native/include/dsk/jslib.h + jsdate.h = header-only helpers of JS built-ins with no runtime types (number formats,
  localeCompare, trims, Date arithmetic on double ms). PiaNative's script.h and lang.h both wrap them with the same
  thin members (`String::trimStart`, `rt::toPrecision`, class `Date`...): a new lib entry in compiler/libapi.ts needs
  the wrapper in both runtimes. On the 3DS local time = the console clock (offset 0).
- `TsCppCompiler` is the language half of an engine's TypeScript → C++ compiler (PiaEngine: pia2cpp =
  `Pia2Cpp extends TsCppCompiler` in com.pia.3ds Build/pia2cpp/compiler.ts). Engine facts come from the
  `EngineProfile` (API table, values / handles, script bases, lifecycle, decorators, macros, runtime names,
  includes) and overridable hooks (`mapEngineType`, `engineFieldType`, `coerceEngine`, `engineArgConv`,
  `engineTypeRefExpr`, `behaviourMembers`, `behaviourRegistration`, `unsupportedEngineType`, `mapLibType` (lib types
  like AbortSignal), `scriptMembers`, `afterQueue` / `headerTail` / `sourceTail` (engine support code generated from
  what the scripts use: Pia's DI descriptors)). Profile macros: `engineScriptBase` (root scripts deriving a native script
  base), `moduleInit` (modules' top-level statements → `moduleInit_()` registered with the runtime; without it they are
  not compiled). Never add an engine's class name here: extend the profile or add a hook.
- Generated runtime names go through `NS` / `STR_MACRO` / `CAST` / `OBJECT_MEMBER` / `EVENT_CLASS`
  (types.ts, set by `configureRuntime` in the compiler constructor — module state, one compilation at a time)
  and the lowering names through `LOWERING` (lower.ts).
- A change must keep PiaEngine's generated C++ byte-identical unless intended: dump its fixtures before / after
  (com.pia.3ds Tests~/tools/pia2cpp-run.ts with PIA2CPP_PROJECT / PIA2CPP_OUT, with and without PIA2CPP_DUMP),
  diff, then run its pia2cpp.test.ts (core vs generated C++ field by field).
- Header order (assemble): forward declarations, enums and module variables of primitive types (`protos[].early`:
  default arguments name them), then class definitions, then the other module variables. Anything a class body reads
  from a class defined later must be defined out of line (`pushDef`), like the forwarding overloads of parameter
  defaults; defaults are compiled at assembly time, so emitClass queues what they name (`requireNamed`). GCC statement
  expressions are not allowed at namespace scope: module variable initializers holding one run in a lambda.
- `import type * as TS from 'typescript'` only (type position): the consumer passes its own `ts` module
  (CompileOptions.ts) and maps `typescript` in its tsconfig paths.

- Audio (`native/include/dsk/audio.h`, `src/audio.cpp` = `audioSources`; decoders `src/audio_ogg.cpp` / `audio_mp3.cpp` =
  `audioDecoders.ogg` / `.mp3`, linked only when a game ships such files — they register themselves): engine-independent
  voices; an engine keeps its own sources / components and per frame sets `voice(i).gainL / gainR / rate` + `apply(i)`,
  `begin`s pending voices, `release`s finished ones, then `tick(dt)` once. `owner` is the engine's key (Pia: entity,
  Undot: active-sound id) — compare `serial` too, a stolen voice keeps its index. Status lines go through `setLogName`,
  clip problems through `setLogger`. Host builds mix with `hostMix` (tests drive it; on a 3DS without ndsp `tick` does).
  Build side: `tools/audio.ts` (decodeWav, oggInfo, mp3Info, STREAM_SECONDS). Tests: PiaEngine com.pia.3ds
  `Tests~/fx.test.ts` (mixer, streaming, decoders), Undot `plugins/Nintendo3DS/Tests` (host mix of a level).
- KeyDeck (`native/include/dsk/keydeck.h`, `src/keydeck.cpp`): wraps the owner's InputDeck3DS `inputdeck::Panel`
  (sibling checkout, found by `resolveLibraries` → `inputdeck`); compiled only by apps that enable it (`keydeckBuild`),
  not part of `nativeSources`. InputDeck3DS is the owner's repo: report changes there, never commit them.
  Host test: `tests/keydeck_test.cpp` (build command in its header).

## Checks after a change
- Typecheck through a consumer (`npx tsc -p tsconfig.json --noEmit` in PiaEngine / Undot).
- PiaEngine: `node scripts/test-core.mjs "pia-packages/com.pia.3ds/Tests~/t3x.test.ts"` (t3x vs tex3ds),
  `pia2cpp.test.ts` / `convert.test.ts` (host builds with dsk/platform), a real `--target 3ds` build of a
  sample run with tools/citra.ts (screenshot + boot log in the portable Citra's user/sdmc).
- Undot: its plugin's tests (plugins/Nintendo3DS/Tests).
- Behaviour changes of `buildNative` flags invalidate every consumer's object cache (flags are the key).
