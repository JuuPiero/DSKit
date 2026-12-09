/** TypeScript → C++ compiler — small helpers: indented C++ text, string literals, number literals. */
import { STR_MACRO } from './types';

export class Out {
  readonly lines: string[] = [];
  private ind = 0;
  line(s = ''): this {
    this.lines.push(s ? '    '.repeat(this.ind) + s : '');
    return this;
  }
  open(s: string): this {
    this.line(s);
    this.ind++;
    return this;
  }
  close(s = '}'): this {
    this.ind--;
    this.line(s);
    return this;
  }
  indent(n: number): this {
    this.ind += n;
    return this;
  }
  get level(): number {
    return this.ind;
  }
  set level(n: number) {
    this.ind = n;
  }
  append(other: Out): this {
    for (const l of other.lines) this.lines.push(l ? '    '.repeat(this.ind) + l : '');
    return this;
  }
  text(): string {
    return this.lines.join('\n');
  }
}

/** A C++ string literal body (no quotes) for UTF-8 text. */
export function cEscape(s: string): string {
  // JS source literals can also contain a lone UTF-16 surrogate. Preserve it
  // in the native string instead of letting Buffer.from replace it with U+FFFD.
  return s.split(/([\uD800-\uDFFF])/u).map((part, i) => {
    if (!(i & 1)) return escapeUtf8(Buffer.from(part, 'utf8'));
    const code = part.charCodeAt(0);
    return escapeUtf8([0xED, 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F)]);
  }).join('');
}

function escapeUtf8(bytes: Iterable<number>): string {
  let out = '';
  for (const b of bytes) {
    if (b === 0x5c) out += '\\\\';
    else if (b === 0x22) out += '\\"';
    else if (b === 0x0a) out += '\\n';
    else if (b === 0x0d) out += '\\r';
    else if (b === 0x09) out += '\\t';
    else if (b < 0x20 || b >= 0x7f) out += `\\${b.toString(8).padStart(3, '0')}`;
    else if (b === 0x3f) out += '\\?'; // trigraphs
    else out += String.fromCharCode(b);
  }
  return out;
}

export const cString = (s: string) => `"${cEscape(s)}"`;
/** a runtime string literal (`<STR_MACRO>("...")`, configureRuntime) */
export const strLit = (s: string) => `${STR_MACRO}(${cString(s)})`;

/** A float literal (`2.0f`, `0.1f`, `1e-7f`); non-finite values as builtins. */
export function floatLit(v: number): string {
  if (Number.isNaN(v)) return '__builtin_nanf("")';
  if (v === Infinity) return '__builtin_huge_valf()';
  if (v === -Infinity) return '(-__builtin_huge_valf())';
  if (Object.is(v, -0)) return '(-0.0f)';  // String(-0) is '0'
  let s = String(v);
  if (/^-?\d+$/.test(s)) s += '.0';
  return `${s}f`;
}

/** An int literal (INT_MIN needs care). */
export function intLit(v: number): string {
  if (v === -2147483648) return '(-2147483647 - 1)';
  return String(v);
}

export const isInt32 = (v: number) => Number.isInteger(v) && v >= -2147483648 && v <= 2147483647;

/** CRC32 of a UTF-8 string (Animator.StringToHash, bound-method identities), unsigned. */
export function stringHash(name: string): number {
  let c = -1;
  for (const b of Buffer.from(name, 'utf8')) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ -1) >>> 0;
}

