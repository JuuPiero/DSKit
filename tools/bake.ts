/**
 * Bakes the GLSL programs of custom shaders for the PICA at build time: ThreeDS's threeds-glsl
 * expands the ShaderMaterial sources exactly like the renderer will (three.js prefix + chunks),
 * Opengl3DS's glsl2pica --bake compiles them (vertex → PICA code, fragment → combiner stages) into
 * a C file registering the program under the hashes of those texts. The first candidate glsl2pica
 * accepts wins; its error text is the reason when none does. Results are cached by text.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** One candidate translation of a shader (the consumer may extend it: bakeShader keeps its own type). */
export interface GlslProgram {
  /** label of the candidate in error lists ('exact', 'per-vertex'...) */
  tier: string;
  vertex: string;
  fragment: string;
}

export interface BakeTools {
  /** ThreeDS tools/bin/threeds-glsl(.exe) */
  threedsGlsl: string;
  /** Opengl3DS tools/bin/glsl2pica(.exe) */
  glsl2pica: string;
}

export interface BakedProgram<P extends GlslProgram = GlslProgram> {
  program: P;
  /** generated C source to compile into the app */
  source: string;
}

export interface BakeOutcome<P extends GlslProgram = GlslProgram> {
  baked: BakedProgram<P> | null;
  /** why each rejected candidate failed (glsl2pica's messages) */
  errors: { tier: string; message: string }[];
}

function run(cmd: string, args: string[], cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', (e) => resolve({ code: -1, out: String(e) }));
    p.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

export function bakeToolsOf(threeds: string, opengl3ds: string): BakeTools {
  const exe = (f: string) => (fs.existsSync(f + '.exe') ? f + '.exe' : f);
  return { threedsGlsl: exe(path.join(threeds, 'tools', 'bin', 'threeds-glsl')), glsl2pica: exe(path.join(opengl3ds, 'tools', 'bin', 'glsl2pica')) };
}

/** Bakes the first acceptable candidate of one shader. `id`: a C-identifier-safe unique name. */
/** `raw`: the texts are used as is at run time (TwoDS ShaderBinding), no ThreeDS prefix expansion. */
export async function bakeShader<P extends GlslProgram>(tools: BakeTools, workDir: string, id: string, programs: P[], raw = false): Promise<BakeOutcome<P>> {
  const dir = path.join(workDir, 'shaders');
  fs.mkdirSync(path.join(dir, 'glsl'), { recursive: true });
  const errors: BakeOutcome<P>['errors'] = [];
  const toolKey = [tools.threedsGlsl, tools.glsl2pica].map((t) => (fs.existsSync(t) ? fs.statSync(t).mtimeMs : 0)).join('|');
  for (let k = 0; k < programs.length; k++) {
    const p = programs[k];
    const name = `${id}_${k}`;
    const key = crypto.createHash('sha1').update(`${toolKey}\n${raw ? 'raw\n' : ''}${p.vertex}\n--\n${p.fragment}`).digest('hex');
    const cFile = path.join(dir, `baked_${name}.c`);
    const keyFile = cFile + '.key';
    const errFile = cFile + '.err';
    if (fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8') === key) {
      if (fs.existsSync(cFile)) return { baked: { program: p, source: cFile }, errors };
      if (fs.existsSync(errFile)) {
        errors.push({ tier: p.tier, message: fs.readFileSync(errFile, 'utf8') });
        continue;
      }
    }
    const vs = path.join(dir, `${name}.vert`), fsrc = path.join(dir, `${name}.frag`);
    fs.writeFileSync(vs, p.vertex);
    fs.writeFileSync(fsrc, p.fragment);
    fs.rmSync(cFile, { force: true });
    fs.rmSync(errFile, { force: true });
    if (raw) {
      fs.copyFileSync(vs, path.join(dir, 'glsl', `x_${name}.vert`));
      fs.copyFileSync(fsrc, path.join(dir, 'glsl', `x_${name}.frag`));
    }
    const ex = raw ? { code: 0, out: '' } : await run(tools.threedsGlsl, ['glsl', `sources_${name}.c`, `${name}.vert`, `${name}.frag`], dir);
    let message = '';
    if (ex.code !== 0) message = ex.out.trim() || `threeds-glsl exited with ${ex.code}`;
    else {
      const b = await run(tools.glsl2pica, ['--bake', `baked_${name}.c`, `glsl/x_${name}.vert`, `glsl/x_${name}.frag`], dir);
      if (b.code !== 0) message = b.out.trim() || `glsl2pica exited with ${b.code}`;
    }
    fs.writeFileSync(keyFile, key);
    if (!message && fs.existsSync(cFile)) return { baked: { program: p, source: cFile }, errors };
    // messages name the expanded file: keep the line, drop the folder
    message = message.replace(/glsl[\\/]x_\w+?\.(vert|frag)/g, (_m, kind) => (kind === 'frag' ? 'fragment' : 'vertex'));
    fs.writeFileSync(errFile, message);
    fs.rmSync(cFile, { force: true });
    errors.push({ tier: p.tier, message });
  }
  return { baked: null, errors };
}
