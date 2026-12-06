/**
 * Scripted input for automated runs: a spec string → the text file read by native/src/replay.cpp
 * (dsk/replay.h). Write the result into the romfs at the path the app gave `dsk::replay::setFile`.
 *
 *   '60-180:Right;200-210:A+B;300:Touch=160,120;320-360:Touch=40,200>200,200'
 *
 * Parts are separated by ';' (or ',' before the next 'frame:' — touch coordinates contain commas).
 * `from-to` = frames [from, to); `frame` alone = one frame. Buttons: A B X Y L R ZL ZR Start Select
 * Up Down Left Right, `Home` / `Lid` (not buttons: the HOME menu is open / the lid is closed).
 * `Touch=x,y` taps bottom-screen pixels (top-left origin); `Touch=x0,y0>x1,y1` drags over the range.
 */

/** libctru KEY_* bits (+ dsk::replay::HOME / LID) */
export const PAD_BITS: Record<string, number> = {
  a: 1, b: 2, select: 4, start: 8, right: 16, left: 32, up: 64, down: 128, r: 256, l: 512, x: 1024, y: 2048, zl: 1 << 14, zr: 1 << 15,
  home: 1 << 22, lid: 1 << 23,
};

/** Lines '<from> <to> <hex mask> [x0 y0 x1 y1]', or null for an empty spec. Throws on unreadable parts. */
export function parseInputReplay(spec: string): string | null {
  const lines: string[] = [];
  for (const part of spec.split(/;|,(?=\s*\d+(?:-\d+)?:)/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?:(.+)$/.exec(part);
    if (!m) throw new Error(`inputReplay: cannot read '${part}' (expected from-to:Button+Button)`);
    let mask = 0;
    let touch = '';
    for (const k of m[3].split('+')) {
      const t = /^touch=(\d+),(\d+)(?:>(\d+),(\d+))?$/i.exec(k.trim());
      if (t) {
        touch = ` ${t[1]} ${t[2]} ${t[3] ?? t[1]} ${t[4] ?? t[2]}`;
        continue;
      }
      const bit = PAD_BITS[k.trim().toLowerCase()];
      if (!bit) throw new Error(`inputReplay: unknown button '${k}'`);
      mask |= bit;
    }
    const from = Number(m[1]);
    lines.push(`${from} ${m[2] ? Number(m[2]) : from + 1} ${mask.toString(16)}${touch}`);
  }
  return lines.length ? lines.join('\n') + '\n' : null;
}
