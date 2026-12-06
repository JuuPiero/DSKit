/**
 * .cia packaging of a 3DS app (installable title) next to the .3dsx: makerom (CIA container, exefs + romfs) and
 * bannertool (HOME menu banner) from DSKit's bin/ on Windows, from PATH elsewhere. The same romfs as the .3dsx.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function ciaUniqueId(value: string, title: string, author: string): string {
  const requested = value.trim();
  if (requested) {
    const override = requested.replace(/^0x/i, '');
    if (!/^[0-9a-f]{1,5}$/i.test(override) || parseInt(override, 16) === 0) {
      throw new Error('CIA unique ID must be a hex value from 0x1 to 0xFFFFF.');
    }
    return override.toUpperCase().padStart(5, '0');
  }
  const hash = createHash('sha256').update(JSON.stringify([author, title])).digest();
  return (0xf0000 | hash.readUInt16BE(0)).toString(16).toUpperCase();
}

// Bannertool requires audio for a banner. Use 100 ms of silent mono PCM16 at 16 kHz.
function silentWav(): Buffer {
  const wav = Buffer.alloc(44 + 3200);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

export async function packageCia(o: {
  /** folder of makerom.exe / bannertool.exe (DSKit bin/, see dskitPaths) */
  binDir: string;
  /** RSF BasicInfo Title (8 chars max is safe), e.g. `PIA${uniqueId}` */
  titleName: string;
  /** RSF ProductCode, e.g. CTR-P-PIAA */
  productCode: string;
  elf: string;
  smdh: string;
  romfsDir: string;
  icon: string;
  output: string;
  uniqueId: string;
  /** sharp's default export (the consumer's copy): composes the banner from `icon` */
  sharp?: (input?: any, options?: any) => any;
  /** a ready 256 x 128 banner PNG (consumers without sharp); wins over composing one with sharp */
  bannerImage?: string;
}): Promise<void> {
  const cwd = path.dirname(o.romfsDir);
  const stage = path.join(cwd, 'cia');
  fs.mkdirSync(stage, { recursive: true });
  const tool = (name: string) => process.platform === 'win32' ? path.join(o.binDir, `${name}.exe`) : name;

  const rsf = path.join(stage, 'app.rsf');
  fs.writeFileSync(rsf, `BasicInfo:
  Title: ${o.titleName}
  ProductCode: ${o.productCode}
  Logo: Nintendo
RomFs:
  RootPath: ${JSON.stringify(path.basename(o.romfsDir))}
TitleInfo:
  Category: Application
  UniqueId: 0x${o.uniqueId}
Option:
  UseOnSD: true
  FreeProductCode: true
  MediaFootPadding: false
  EnableCrypt: false
  EnableCompress: true
`);

  const image = path.join(stage, 'banner.png');
  const wave = path.join(stage, 'banner.wav');
  const banner = path.join(stage, 'banner.bnr');
  const cia = path.join(stage, 'app.cia');
  if (o.bannerImage) fs.copyFileSync(o.bannerImage, image);
  else if (o.sharp) {
    const icon = await o.sharp(o.icon).resize(96, 96, { kernel: 'nearest' }).png().toBuffer();
    await o.sharp({ create: { width: 256, height: 128, channels: 3, background: '#20252e' } })
      .composite([{ input: icon }]).png().toFile(image);
  } else throw new Error('packageCia: pass bannerImage or sharp');
  fs.writeFileSync(wave, silentWav());
  const options = { cwd, windowsHide: true };
  await run(tool('bannertool'), ['makebanner', '-i', image, '-a', wave, '-o', banner], options);
  fs.rmSync(cia, { force: true });
  await run(tool('makerom'), ['-f', 'cia', '-o', cia, '-rsf', rsf, '-target', 't', '-exefslogo', '-desc', 'app:4',
    '-elf', o.elf, '-icon', o.smdh, '-banner', banner], options);
  fs.renameSync(cia, o.output);
}
