/**
 * An index of the native runtime's C++ API (`<top>.h` + the headers of the folder `<top>/`) — classes and their
 * public member functions (name, argument counts, parameter types, static) and data members. The compiler maps an
 * engine member without a hand-written API entry to a native member function of the same name (properties: `name()` /
 * `setName(v)`, else a public data member of that name), so a native implementation that follows TypeScript's names
 * needs no API table entry (compiler.ts `autoEntry`).
 */
import fs from 'node:fs';
import path from 'node:path';

export interface NativeMethod {
  name: string;
  /** parameter type texts (without names / defaults) */
  params: string[];
  /** required arguments (the others have defaults) */
  min: number;
  isStatic: boolean;
  ret: string;
}

export interface NativeClass {
  name: string;
  bases: string[];
  methods: Map<string, NativeMethod[]>;
  /** public non-static data members: name → type text */
  fields: Map<string, string>;
  file: string;
}

const cache = new Map<string, Map<string, NativeClass>>();

/** Every class / struct of `<includeDir>/<top>.h` and `<includeDir>/<top>/*.h` (by name; the first definition wins). */
export function nativeIndex(includeDir: string, top: string): Map<string, NativeClass> {
  const key = `${includeDir}|${top}`;
  const known = cache.get(key);
  if (known) return known;
  const out = new Map<string, NativeClass>();
  const files: string[] = [];
  const topFile = path.join(includeDir, `${top}.h`);
  if (fs.existsSync(topFile)) files.push(topFile);
  const sub = path.join(includeDir, top);
  if (fs.existsSync(sub)) for (const f of fs.readdirSync(sub).sort()) if (f.endsWith('.h')) files.push(path.join(sub, f));
  for (const f of files) parseHeader(fs.readFileSync(f, 'utf8'), f, out);
  cache.set(key, out);
  return out;
}

/** Comments, strings and preprocessor lines blanked (same length: positions stay). */
function clean(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') {
        out += ' ';
        i++;
      }
      out += '\n';
    } else if (c === '/' && src[i + 1] === '*') {
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      out += '  ';
      i++;
    } else if (c === '"' || c === "'") {
      out += ' ';
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') {
          out += ' ';
          i++;
        }
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      out += ' ';
    } else if (c === '#' && (i === 0 || src[i - 1] === '\n' || /^\s*$/.test(src.slice(src.lastIndexOf('\n', i - 1) + 1, i)))) {
      while (i < src.length && src[i] !== '\n') {
        if (src[i] === '\\' && src[i + 1] === '\n') {
          out += ' \n';
          i += 2;
          continue;
        }
        out += ' ';
        i++;
      }
      out += '\n';
    } else out += c;
  }
  return out;
}

/** `{`'s matching `}` */
function closeOf(s: string, open: number): number {
  let d = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') d++;
    else if (s[i] === '}' && --d === 0) return i;
  }
  return s.length;
}

/** split at top-level commas (outside <>, (), [], {}) */
function splitTop(s: string): string[] {
  const parts: string[] = [];
  let d = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '<' || c === '(' || c === '[' || c === '{') d++;
    else if (c === '>' || c === ')' || c === ']' || c === '}') d--;
    else if (c === ',' && d === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length);
}

const CLASS_RE = /\b(class|struct)\s+([A-Za-z_]\w*)\s*(?:final\s*)?(?::\s*([^{;]+))?\{/g;

function parseHeader(raw: string, file: string, out: Map<string, NativeClass>): void {
  const src = clean(raw);
  CLASS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CLASS_RE.exec(src))) {
    const [, kind, name, baseText] = m;
    const open = m.index + m[0].length - 1;
    const close = closeOf(src, open);
    if (out.has(name)) continue;
    // (template arguments removed first: they contain commas)
    let bt = baseText ?? '';
    for (let prev = ''; prev !== bt; ) [prev, bt] = [bt, bt.replace(/<[^<>]*>/g, '')];
    const bases = bt.split(',').map((b) => b.replace(/\b(public|protected|private|virtual)\b/g, '').trim()).filter(Boolean);
    const cls: NativeClass = { name, bases, methods: new Map(), fields: new Map(), file };
    // the class body at depth 0 (nested bodies — inline functions, nested types — blanked to `;`)
    let body = '';
    let depth = 0;
    for (let i = open + 1; i < close; i++) {
      const c = src[i];
      if (c === '{') {
        if (depth === 0) body += ';';
        depth++;
      } else if (c === '}') depth--;
      else if (depth === 0) body += c;
    }
    let isPublic = kind === 'struct';
    for (let seg of body.split(';')) {
      // access labels inside the segment
      const labels = [...seg.matchAll(/\b(public|private|protected)\s*:(?!:)/g)];
      if (labels.length) {
        isPublic = labels[labels.length - 1][1] === 'public';
        seg = seg.slice(labels[labels.length - 1].index! + labels[labels.length - 1][0].length);
      }
      if (!isPublic) continue;
      // macro lines without a semicolon (e.g. HANDLE_CTORS(X)) before the declaration
      seg = seg.replace(/^\s*(?:[A-Z][A-Z0-9_]+\s*\([^()]*\)\s*)+/, '').replace(/\s+/g, ' ').trim();
      if (!seg || /\b(operator|typedef|using|friend|template)\b/.test(seg) || seg.startsWith('~')) continue;
      const fm = /^(.*?)\b([A-Za-z_]\w*)\s*\((.*)\)\s*(?:const)?\s*(?:noexcept)?\s*(?:override|final)?\s*(?:=\s*(?:0|default|delete))?$/.exec(seg);
      if (!fm) {
        // a data member (`float Speed = 1`, `FVector A, B`; brace initializers are blanked): every declarator
        if (/[()]|\b(static|enum|class|struct|union|constexpr)\b/.test(seg)) continue;
        const decls = splitTop(seg);
        // (the type stops before `=`: `bool b = false` is the member `b`, not `false`)
        const first = /^([^=]*[^=\s])\s+([A-Za-z_]\w*)\s*(?:=.*)?$/s.exec(decls[0] ?? '');
        if (!first || /[[\]]/.test(decls[0])) continue;
        const type = first[1].replace(/\bmutable\b/, '').trim();
        if (!/^[A-Za-z_:][\w:<>, *&]*$/.test(type)) continue;
        cls.fields.set(first[2], type);
        for (const d of decls.slice(1)) {
          const n = /^([A-Za-z_]\w*)\s*(?:=.*)?$/s.exec(d);
          if (n) cls.fields.set(n[1], type);
        }
        continue;
      }
      const [, retRaw, fname, paramText] = fm;
      if (fname === name || !retRaw.trim() || /[=(]/.test(retRaw)) continue; // constructors, initializers
      const isStatic = /\bstatic\b/.test(retRaw);
      const ret = retRaw.replace(/\b(static|inline|virtual|explicit|constexpr)\b/g, '').trim();
      const ps = paramText.trim() === 'void' ? [] : splitTop(paramText);
      const params = ps.map((p) => p.replace(/=.*$/s, '').replace(/\s*\b[A-Za-z_]\w*\s*$/, '').trim() || p);
      const min = ps.filter((p) => !/=/.test(p)).length;
      const list = cls.methods.get(fname) ?? [];
      list.push({ name: fname, params, min, isStatic, ret });
      cls.methods.set(fname, list);
    }
    out.set(name, cls);
  }
}

/** The type of the public data member `name` of `cls` or of its bases (undefined when there is none). */
export function nativeField(index: Map<string, NativeClass>, cls: string, name: string, seen = new Set<string>()): string | undefined {
  const c = index.get(cls);
  if (!c || seen.has(cls)) return undefined;
  seen.add(cls);
  return c.fields.get(name) ?? c.bases.map((b) => nativeField(index, b, name, seen)).find((t) => t !== undefined);
}

/** The public member functions named `name` of `cls` and its bases. */
export function nativeMethods(index: Map<string, NativeClass>, cls: string, name: string, seen = new Set<string>()): NativeMethod[] {
  const c = index.get(cls);
  if (!c || seen.has(cls)) return [];
  seen.add(cls);
  return [...(c.methods.get(name) ?? []), ...c.bases.flatMap((b) => nativeMethods(index, b, name, seen))];
}
