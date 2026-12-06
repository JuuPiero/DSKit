# DSKit

Bộ công cụ dùng chung cho **build target Nintendo 3DS** của các engine viết bằng TypeScript (PiaEngine — `com.pia.3ds`, Undot — plugin `Nintendo3DS`). DSKit chứa phần không phụ thuộc engine: build native bằng devkitARM, xử lý texture cho PICA, đóng gói `.3dsx` / `.cia`, bake shader, font atlas, input kịch bản cho test, chạy Citra tự động, và một lớp runtime C++ nhỏ (platform, boot log, replay input).

Phần vẽ nằm ở các thư viện anh em: **ThreeDS** (3D, API giống three.js), **TwoDS** (2D, giống PixiJS), **Opengl3DS** (OpenGL trên citro3d). DSKit không vẽ gì.

> Đọc [docs/hardware-rules.md](docs/hardware-rules.md) trước khi viết runtime 3DS mới: Citra chấp nhận nhiều lỗi mà máy thật treo GPU (màn hình đen).

## Cấu trúc

```
tools/      TypeScript (Node) — được bundle vào code build của engine
  native.ts     build devkitARM: cache object (-MMD), thư viện bên thứ ba thành .a, link, smdhtool + 3dsxtool
  paths.ts      tìm DSKit / ThreeDS / TwoDS / Opengl3DS, thư viện + thứ tự link theo pipeline 2D / 3D
  textures.ts   ảnh → .t3x (giới hạn PICA, lũy thừa 2, cache), t3x.ts = ghi .t3x + LZ11 trong tiến trình
  cia.ts        đóng gói .cia (makerom + bannertool trong bin/)
  bake.ts       bake GLSL cho PICA (threeds-glsl + glsl2pica --bake)
  fonts.ts      đọc TrueType + rasterize glyph atlas
  replay.ts     chuỗi input kịch bản → file đọc bởi native/src/replay.cpp
  citra.ts      chạy .3dsx trong Citra portable, lấy log + ảnh chụp
native/     C++ biên dịch vào mọi app
  dsk/platform.h  thời gian, log debug, đọc file romfs (host: một thư mục), chụp màn hình BMP
  dsk/boot.h      boot log trên thẻ SD (DSK_BOOT_LOG) — chẩn đoán màn hình đen trên máy thật
  dsk/replay.h    input kịch bản cho test tự động
bin/        makerom.exe, bannertool.exe (Windows)
docs/       hardware-rules.md
```

## Dùng trong một engine

1. tsconfig của engine: `"paths": { "@dskit/*": ["../../Source/DSKit/*"] }` (đường dẫn tới checkout này; có thể liệt kê nhiều chỗ). esbuild đọc cùng mapping đó và bundle DSKit vào code build.
2. Code build import `@dskit/tools/native`, `@dskit/tools/paths`... DSKit không tự biết thư mục của mình (code đã bị bundle): engine truyền đường dẫn DSKit nó tìm được (`resolveLibraries`: option → biến môi trường → thư mục anh em `<workspace>/Source/DSKit`).
3. Native: thêm `dskitPaths(root).nativeInclude` vào include và `nativeSources` vào danh sách source.
4. Tuỳ chọn build nên có: boot log (`DSK_BOOT_LOG`), linear heap (`linearHeapSource`), input kịch bản, thoát sau N frame + chụp màn hình (cho test).

## Yêu cầu

- devkitPro với gói 3ds-dev (devkitARM, libctru, citro3d, tex3ds).
- ThreeDS / TwoDS / Opengl3DS đã build (`make`, Opengl3DS cần thêm `make noglsl`).
- sharp (do engine cung cấp) cho texture.
