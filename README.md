# DSKit

Bộ công cụ dùng chung cho **build target Nintendo 3DS** của các engine viết bằng TypeScript (PiaEngine — `com.pia.3ds`, Undot — plugin `Nintendo3DS`). DSKit chứa phần không phụ thuộc engine: **trình biên dịch TypeScript → C++** (script của game chạy native, không có JS engine), build native bằng devkitARM, xử lý texture cho PICA, đóng gói `.3dsx` / `.cia`, bake shader, font atlas, input kịch bản cho test, chạy Citra tự động, và một lớp runtime C++ nhỏ (platform, boot log, replay input).

Phần vẽ nằm ở các thư viện anh em: **ThreeDS** (3D, API giống three.js), **TwoDS** (2D, giống PixiJS), **Opengl3DS** (OpenGL trên citro3d). DSKit không vẽ gì.

> Đọc [docs/hardware-rules.md](docs/hardware-rules.md) trước khi viết runtime 3DS mới: Citra chấp nhận nhiều lỗi mà máy thật treo GPU (màn hình đen).

## Cấu trúc

```
tools/      TypeScript (Node) — được bundle vào code build của engine
  native.ts     build devkitARM: cache object (-MMD), thư viện bên thứ ba thành .a, link, smdhtool + 3dsxtool
  paths.ts      tìm DSKit / ThreeDS / TwoDS / Opengl3DS, thư viện + thứ tự link theo pipeline 2D / 3D
  textures.ts   ảnh → .t3x (giới hạn PICA, lũy thừa 2, cache), t3x.ts = ghi .t3x + LZ11 trong tiến trình
  cia.ts        đóng gói .cia (makerom + bannertool trong bin/); banner ghép từ icon bằng sharp của engine, hoặc PNG 256 x 128 có sẵn (`bannerImage`)
  bake.ts       bake GLSL cho PICA (threeds-glsl + glsl2pica --bake)
  fonts.ts      đọc TrueType + rasterize glyph atlas
  replay.ts     chuỗi input kịch bản → file đọc bởi native/src/replay.cpp
  citra.ts      chạy .3dsx trong Citra portable, lấy log + ảnh chụp
  audio.ts      WAV → PCM16 xen kẽ, thông tin header Ogg Vorbis / MP3, ngưỡng streaming (STREAM_SECONDS)
compiler/   trình biên dịch TypeScript → C++ (TypeScript compiler API, kiểu đầy đủ)
  compiler.ts   TsCppCompiler: câu lệnh, biểu thức, class / interface / generic, closure, coroutine / async,
                JSON, regex, bảng reflection; mọi thứ của engine đến từ EngineProfile + các hook của lớp con
  lower.ts      viết lại mẫu TypeScript ngoài tập con (destructuring, object module, kiểu ẩn danh...)
  records.ts    object literal của interface "record" → class
  types.ts      mô hình kiểu C++ (CType), namespace runtime cấu hình được (configureRuntime)
  native.ts     đọc header C++ của runtime: member chưa có bảng API được nối tự động tới hàm cùng tên
  libapi.ts     bảng API của thư viện JavaScript (Math, Number, String, mảng, Map / Set, typed array): engine trải `LIB_API` vào bảng của mình
native/     C++ biên dịch vào mọi app
  dsk/platform.h  thời gian, log debug, đọc file romfs (host: một thư mục), chụp màn hình BMP
  dsk/boot.h      boot log trên thẻ SD (DSK_BOOT_LOG) — chẩn đoán màn hình đen trên máy thật
  dsk/gpuprof.h   log thời gian GPU mỗi frame trên thẻ SD (DSK_GPU_PROFILE, cần Opengl3DS gl3dsGpuProfile): CPU vs GPU,
                  GPU ms theo từng phần (marker của engine), mỗi giây một dòng + tổng kết p50 / p95 khi thoát — chỉ có nghĩa
                  trên máy thật (Citra không mô phỏng thời gian GPU)
  dsk/replay.h    input kịch bản cho test tự động
  dsk/keydeck.h   bàn phím PC + touchpad trên màn hình dưới (trên InputDeck3DS; chỉ biên dịch khi app bật, `keydeckBuild`),
                  TextEdit (sửa chữ có con trỏ, Telex), PromptBox (ô hiện chữ đang gõ cho màn trên), drawText (font 8x8 + dấu tiếng Việt)
  dsk/audio.h     âm thanh: clip (PCM16 trong bộ nhớ / stream từ romfs, Ogg Vorbis / MP3 — decoder `audio_ogg.cpp` / `audio_mp3.cpp`
                  chỉ biên dịch khi cần, `audioDecoders`), 24 voice DSP (ndsp) có cướp voice theo ưu tiên, luồng stream, mixer phần mềm
                  cho test trên PC / máy thiếu dspfirm, `panGains` / `distanceGain` (`audioSources`; third_party/audio = stb_vorbis, dr_mp3)
  dsk/net.h       socket không chặn (TCP / UDP), WebSocket client + server (ws://), HttpRequest (client HTTP/1.1, http://:
                  Content-Length / chunked / đọc tới khi đóng, redirect) — không có TLS (src/net.cpp, `netSources`)
  dsk/lang.h      runtime ngôn ngữ cho code do compiler sinh ra: String, Array, Map / Set, Ref, Function, Opt... (src/lang.cpp, `langSources`)
  dsk/jslib.h     (header-only, không phụ thuộc runtime) toPrecision / toExponential, localeCompare, trim kiểu JS, mã hóa UTF-8, clz32 / imul
  dsk/jsdate.h    (header-only) phép tính Date của ECMAScript trên số ms double: giờ địa phương, get / set, parse ISO, chuỗi en-US
tests/      test chạy trên PC bằng g++ (keydeck_test.cpp, http_test.cpp + http_server.mjs: lệnh build ở đầu file)
bin/        makerom.exe, bannertool.exe (Windows)
docs/       hardware-rules.md
```

## Dùng trong một engine

1. tsconfig của engine: `"paths": { "@dskit/*": ["../../Source/DSKit/*"] }` (đường dẫn tới checkout này; có thể liệt kê nhiều chỗ). esbuild đọc cùng mapping đó và bundle DSKit vào code build.
2. Code build import `@dskit/tools/native`, `@dskit/tools/paths`... DSKit không tự biết thư mục của mình (code đã bị bundle): engine truyền đường dẫn DSKit nó tìm được (`resolveLibraries`: option → biến môi trường → thư mục anh em `<workspace>/Source/DSKit`).
3. Native: thêm `dskitPaths(root).nativeInclude` vào include và `nativeSources` vào danh sách source.
4. Script: tạo lớp con của `TsCppCompiler` (`@dskit/compiler/compiler`) với một `EngineProfile` — bảng API
   (`Owner.member` → C++), kiểu value / handle của engine, lớp script gốc + lifecycle, decorator của field,
   macro đăng ký, namespace C++ của runtime. Runtime C++ của engine cung cấp các kiểu ngôn ngữ (String, Array,
   Map, Ref, Function, Json...) trong namespace đó. tsconfig của engine cần thêm `"typescript": [<đường dẫn tới
   typescript.d.ts của engine>]` (DSKit không có node_modules).
5. Bàn phím PC trên màn hình dưới (tuỳ chọn): `keydeckBuild(libs)` trả về source + include (cần checkout
   `InputDeck3DS` cạnh DSKit hoặc `libs.inputdeck`). Mỗi frame gọi `Overlay::update(touching, x, y, ms)` trước khi
   engine xử lý chạm (true = chạm thuộc bàn phím), đọc phím / chữ / chuột, và vẽ `tabImage()` / `panelImage()`
   sau cùng trên màn hình dưới (tải lại texture khi `tabVersion` / `panelVersion` đổi; texture nên là lũy thừa 2).
6. Tuỳ chọn build nên có: boot log (`DSK_BOOT_LOG`), log thời gian GPU (`DSK_GPU_PROFILE`), linear heap (`linearHeapSource`), input kịch bản, thoát sau N frame + chụp màn hình (cho test).

## Yêu cầu

- devkitPro với gói 3ds-dev (devkitARM, libctru, citro3d, tex3ds).
- ThreeDS / TwoDS / Opengl3DS đã build (`make`, Opengl3DS cần thêm `make noglsl`).
- sharp (do engine cung cấp) cho texture.
