# Rules for running on a real 3DS

Everything here was found the hard way while bringing PiaEngine's 3DS target (com.pia.3ds) up on an
Old 3DS (2026-12-01) and while building Opengl3DS / ThreeDS / TwoDS. **Citra accepts every violation
in the first section** — an app that draws perfectly in Citra can show a black screen on a console.
Any new 3DS runtime (an engine's native player, a DSKit consumer) must follow all of them.

## 1. The GPU hangs (Citra does not validate PICA state)

Symptom on hardware: black screen; the first command list never completes (P3D interrupt missing,
frame 2 blocks in `C3D_FrameBegin`). Diagnose with the boot log (section 4): `lists=0` in the
"Frame 1 GPU IRQs" line = the first command list hung.

- **Vertex shader outputs**: every output register except o0 must be written by **exactly one
  instruction with the full xyzw mask** — compute into temporaries, then `mov oN, rN`. Partial writes
  (`dp4 o2.x` / `dp4 o2.y` ...) or unwritten components hang. o0 by 4 partial dp4 is fine.
  Opengl3DS's fixed-function shaders, its GLSL compiler (glsl2pica / runtime) and ThreeDS's picasso
  shaders (lit_inst / lit_tbn) follow it; **any hand-written .v.pica must too**.
- **texcoord0.w** mapped in the output map hangs unless texture unit 0 samples a cube / shadow map
  (Opengl3DS validate.cpp `applyTexcoord0W` edits the outmap per draw).
- **Vertex loaders**: each loader's components, padding included, must cover the whole stride.
- (precaution) **Texture units** a draw does not sample are disabled right before every draw;
  citro3d 1.7 cannot unbind units 1 / 2 (`C3D_TexBind(1, NULL)` dereferences NULL).
- (precaution) **Memory fills**: one buffer per fill (color, then depth).

Practical rule for an engine runtime: **draw only through ThreeDS / TwoDS / Opengl3DS** (they follow
the rules) and bake custom GLSL with `glsl2pica --bake` (tools/bake.ts). Re-bake after glsl2pica
changes (the bake cache key includes the tool's mtime). The app links `libopengl3ds_noglsl.a` (built
by `make noglsl`, not `make`): `staleLibraries` warns when a library is older than its sources.

## 2. Memory

- Old 3DS gives a Homebrew Launcher app ~64 MB. libctru splits it with a **weak**
  `__ctru_linear_heap_size` (default: half, at most 32 MB). Override it with a strong definition in the
  generated main (tools/native.ts `linearHeapSource`); 52 MB left too little C heap to start — stay
  around 40 at most.
- Linear (GPU-visible) memory holds textures, vertex buffers, audio: ~5 RGBA8 1024² textures at once.
  Load `.t3x` lazily and evict textures not drawn recently when an upload hits GL_OUT_OF_MEMORY
  (TwoDS `TextureSource::evicted`, ThreeDS `Texture::evicted_`); only reloadable file textures.
- VRAM (6 MB) is the other limit: every full-screen target ≈ 1–2 MB; log `vramFree` (boot log /
  stats line) when adding render targets.
- Index attribute bug (ThreeDS): `~BufferAttribute` handed an index attribute's element size to the
  buffer-delete hook as a GL buffer name — destroying an index attribute deleted GL buffer 1 or 2.
  Share long-lived index buffers; don't create / destroy index attributes per frame.

## 3. Compiler / C++

- Apps compile with **`-ffast-math`**: `std::isnan` / `std::isinf` fold to false, so NaN / Infinity
  sentinels silently break (TextMeshPro x positions were NaN on Citra while the host test passed).
  Use finite sentinels; compile host tests of ported code with `-ffast-math` too.
- `int32_t` is `long` on ARM: `std::max(int32_t, 0)` doesn't compile — write `std::max<int32_t>`.
- Newlib's sys/types.h defines a `quad` macro: never name a member `quad` in code including 3ds.h.
- No RTTI; exceptions only when needed (`exceptions: true`, +1.7 % code, same CPU).
- `float` is the number type of compiled scripts: parity tests must keep times off frame boundaries
  (0.1 s × 60 = 6 frames flips between float and double); step with 1/64 s where sums matter.
- devkitARM and the host g++ are both GCC: statement expressions / computed goto are usable.

## 4. Diagnosing on a console

- Build with the boot log (`DSK_BOOT_LOG`, native/include/dsk/boot.h): checkpoints + memory + the
  frame-1 GPU interrupt counts go to a file on the SD card, opened / closed per line (survives a hang).
- Measure GPU time on the console, never in Citra (it completes GPU work at once): build with
  `DSK_GPU_PROFILE` (native/include/dsk/gpuprof.h) — Opengl3DS times every gx queue entry by its
  completion interrupt (`gl3dsGpuProfile`, sections by `gl3dsGpuMarker`) and the app appends one line
  per second + a p50 / p95 summary to a file on the SD card. Command lists are timed by a tiny fence
  fill queued after each (one buffer, PSC0): P3D interrupts can't be counted per list (Citra raised 5
  for 3 lists). It can be combined with the boot log (boot then reads Opengl3DS's interrupt counters
  instead of installing its own GSP callbacks).
- PICA shadow maps (shadow fragment mode + Shadow2D lookups) are emulated by Citra's software renderer, which only the
  Qt frontend offers (`citra-qt.exe`, `graphics_api = 0`); Citra's Vulkan renderer needs
  VK_EXT_fragment_shader_interlock and otherwise shows every receiver shadowed — don't take that for an emulator
  limit: Opengl3DS had a real bug with the same symptom (the shadow clear wrote depth 0, float rounding).
- A captured command list (`GPUCMD_GetBuffer` from FrameBegin to FrameEnd written to the SD card)
  decoded register by register is the fastest way to compare with a working citro3d example.
- Audio needs `sdmc:/3ds/dspfirm.cdc` (dumped with DSP1 on the console). Citra's HLE accepts any
  file: tests put a dummy there (tools/citra.ts `sdmc` option). Without it, fall back to silence.
- Automated runs (exit after N frames) must never open swkbd (a blocking applet).

## 5. Textures

- PICA samples v = 0 from the **last** stored row: images are stored flipped (ETC1 blocks flipped
  inside); FBO renders already match.
- `.t3x` (tools/t3x.ts): 8×8 tiles in Morton order, rows top-down, fully transparent texels black —
  byte-identical to tex3ds. ETC1 / ETC1A4 / LA8 still go through tex3ds with `-z none` (never
  `-z auto`: ~11 s per 1024² texture), then LZ11 when it saves 3 %.
- Power-of-two storage, ≤ 1024 px. Sprites pad (pixel-exact frames), material textures resize.

## 6. Citra for tests

- Use a **portable** Citra copy (`user/` next to citra.exe), never the installed one; kill only the
  process you started (tools/citra.ts).
- Screenshots: the app reads its framebuffers back (`dsk::platform::saveScreenshot`) — capturing the
  desktop grabbed other windows, and PrintWindow is black with the Vulkan renderer.
- Citra's timings are instruction counts (relative only; New 3DS mode gives the same numbers).
- Citra Vulkan sometimes dies with `vk::OutOfDeviceMemoryError`: retry later.
