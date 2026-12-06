/**
 * API entries of JavaScript's built-ins (Math, Number, String, arrays, Map / Set, typed arrays, parseFloat...) for
 * every engine compiled with TsCppCompiler: an engine profile spreads `LIB_API` into its table (later entries
 * override). C++ names go through the runtime namespace (`NS`, dsk/lang.h's types and `rt::` helpers), read
 * when an entry runs (the compiler sets the runtime names before compiling). Math.random and console.* are the
 * engine's (its random generator / log).
 */
import type * as TS from 'typescript';
import type { ApiCtx, ApiEntry, Expr } from './compiler';
import { floatLit } from './out';
import { NS, STR_MACRO, T, cppType, describe, isNullable, isNumeric, isStringy, type CType } from './types';

const fresh = (code: string, t: CType): Expr => ({ c: code, t, fresh: true });
const val = (code: string, t: CType): Expr => ({ c: code, t });
const r = (c: ApiCtx) => c.recv!.c;
function arg(c: ApiCtx, i: number, t?: CType): Expr {
  return c.e.expr(c.args[i] as TS.Expression, t);
}
function argc(c: ApiCtx, i: number, t: CType): string {
  return c.e.coerce(arg(c, i, t), t, c.args[i]);
}
function nargs(c: ApiCtx, min: number, max = min): boolean {
  if (c.args.length < min || c.args.length > max) {
    c.e.error(c.node, `expected ${min === max ? min : `${min}-${max}`} argument(s), got ${c.args.length}`);
    return false;
  }
  return true;
}
const constant = (code: string, t: CType): ApiEntry => ({ get: () => ({ c: code, t }) });
/** static call with fixed parameter types; a leading `~` in the name = the runtime namespace */
function sfn(name: string, params: CType[], ret: CType, opt = 0): ApiEntry {
  return {
    call: (c) => {
      if (!nargs(c, params.length - opt, params.length)) return { c: '0', t: T.error };
      return fresh(`${name.replace(/^~/, NS)}(${c.args.map((_, i) => argc(c, i, params[i])).join(', ')})`, ret);
    },
  };
}

/** new Float32Array(n) / (numbers) — typed arrays are number arrays on 3DS (element types are not enforced) */
const typedArrayNew: ApiEntry = {
  call: (c) => {
    const A = T.array(T.float);
    if (!c.args.length) return fresh(`${cppType(A)}::create()`, A);
    const a = arg(c, 0);
    if (isNumeric(a.t)) return fresh(`${cppType(A)}::withLength(${c.e.coerce(a, T.int, c.args[0])})`, A);
    if (a.t.k === 'array') return fresh(`(${c.e.coerce(a, A, c.args[0])}).slice(0)`, A);
    return c.e.error(c.args[0], `typed array from ${describe(a.t)}: a length or a number array`);
  },
};


/** a string receiver as a runtime String (std::string results converted, pending concatenations joined) */
export function strRecv(c: ApiCtx): string {
  const x = c.recv!;
  if (x.t.k === 'stdstr') return `${NS}String(${x.c})`;
  return x.cat ? `${NS}cat(${x.cat.join(', ')})` : x.c;
}

function elemOf(c: ApiCtx): CType {
  const t = c.recv!.t;
  return t.k === 'array' || t.k === 'set' ? t.elem : T.error;
}

/** expected callback type for array callbacks: (elem, index) => R */
function cb(c: ApiCtx, i: number, ret: CType): string {
  const el = elemOf(c);
  const x = c.e.expr(c.args[i], { k: 'func', params: [el, T.int], ret });
  if (x.t.k !== 'func') return x.t.k === 'error' ? x.c : c.e.error(c.args[i], 'a function is expected').c;
  return x.c;
}

function arrayEntries(A: string): Record<string, ApiEntry> {
  return {
    [`${A}.length`]: { get: (c) => fresh(`${r(c)}.length()`, T.int), set: (c, v) => `${r(c)}.setLength(${c.e.coerce(v, T.int, c.node)})` },
    [`${A}.push`]: {
      call: (c) => {
        for (const a of c.args) c.e.noteEscape(a);
        return fresh(`${r(c)}.push(${c.args.map((_, i) => argc(c, i, elemOf(c))).join(', ')})`, T.int);
      },
    },
    [`${A}.pop`]: { call: (c) => fresh(`${r(c)}.pop()`, nullableElem(c)) },
    [`${A}.shift`]: { call: (c) => fresh(`${r(c)}.shift()`, nullableElem(c)) },
    [`${A}.unshift`]: { call: (c) => fresh(`${r(c)}.unshift(${argc(c, 0, elemOf(c))})`, T.int) },
    [`${A}.splice`]: {
      call: (c) => {
        const el = elemOf(c);
        const parts = c.args.map((_, i) => (i < 2 ? argc(c, i, T.int) : argc(c, i, el)));
        return fresh(`${r(c)}.splice(${parts.join(', ')})`, c.recv!.t);
      },
    },
    [`${A}.indexOf`]: { call: (c) => fresh(`${r(c)}.indexOf(${argc(c, 0, elemOf(c))}${c.args.length > 1 ? ', ' + argc(c, 1, T.int) : ''})`, T.int) },
    [`${A}.lastIndexOf`]: { call: (c) => fresh(`${r(c)}.lastIndexOf(${argc(c, 0, elemOf(c))})`, T.int) },
    [`${A}.includes`]: { call: (c) => fresh(`${r(c)}.includes(${argc(c, 0, elemOf(c))})`, T.bool) },
    [`${A}.slice`]: { call: (c) => fresh(`${r(c)}.slice(${c.args.map((_, i) => argc(c, i, T.int)).join(', ')})`, c.recv!.t) },
    [`${A}.concat`]: { call: (c) => (c.args.length !== 1 ? c.e.error(c.node, 'concat with one array argument only') : fresh(`${r(c)}.concat(${argc(c, 0, c.recv!.t)})`, c.recv!.t)) },
    [`${A}.reverse`]: { call: (c) => val(`${r(c)}.reverse()`, c.recv!.t) },
    [`${A}.fill`]: { call: (c) => (c.args.length !== 1 ? c.e.error(c.node, 'fill(value) only') : val(`${r(c)}.fill(${argc(c, 0, elemOf(c))})`, c.recv!.t)) },
    [`${A}.join`]: { call: (c) => fresh(`${r(c)}.join(${c.args.length ? argc(c, 0, T.string) : ''})`, T.string) },
    [`${A}.toString`]: { call: (c) => fresh(`${r(c)}.join()`, T.string) },
    [`${A}.sort`]: {
      call: (c) => {
        if (c.args.length) return val(`${r(c)}.sort(${cbCmp(c)})`, c.recv!.t);
        const el = elemOf(c);
        if (el.k === 'string') return val(`${r(c)}.sortDefault()`, c.recv!.t);
        // JavaScript compares the elements' string forms ([10, 9, 1] → [1, 10, 9]), so does the native sort
        if (el.k === 'float' || el.k === 'int' || el.k === 'bool' || el.k === 'value') return val(`${r(c)}.sortAsStrings()`, c.recv!.t);
        return c.e.error(c.node, `sort() without a comparator on ${el.k} elements: pass a comparator`);
      },
    },
    [`${A}.forEach`]: { call: (c) => val(`${r(c)}.forEach(${cb(c, 0, T.void)})`, T.void) },
    [`${A}.map`]: {
      call: (c) => {
        const t = c.e.typeOfNode(c.node, 'map result');
        if (t.k !== 'array') return { c: '0', t: T.error };
        return fresh(`${r(c)}.map(${cb(c, 0, t.elem)})`, t);
      },
    },
    [`${A}.filter`]: { call: (c) => fresh(`${r(c)}.filter(${cb(c, 0, T.bool)})`, c.recv!.t) },
    [`${A}.find`]: { call: (c) => fresh(`${r(c)}.find(${cb(c, 0, T.bool)})`, nullableElem(c)) },
    [`${A}.findIndex`]: { call: (c) => fresh(`${r(c)}.findIndex(${cb(c, 0, T.bool)})`, T.int) },
    [`${A}.some`]: { call: (c) => fresh(`${r(c)}.some(${cb(c, 0, T.bool)})`, T.bool) },
    [`${A}.every`]: { call: (c) => fresh(`${r(c)}.every(${cb(c, 0, T.bool)})`, T.bool) },
    [`${A}.reduce`]: {
      call: (c) => {
        if (c.args.length !== 2) return c.e.error(c.node, 'reduce(fn, initialValue): the initial value is required');
        const t = c.e.typeOfNode(c.node, 'reduce result');
        const init = argc(c, 1, t);
        const f = c.e.expr(c.args[0], { k: 'func', params: [t, elemOf(c), T.int], ret: t });
        return fresh(`${r(c)}.reduce(${f.c}, ${cppType(t)}(${init}))`, t);
      },
    },
  };
}

function cbCmp(c: ApiCtx): string {
  const el = elemOf(c);
  const x = c.e.expr(c.args[0], { k: 'func', params: [el, el], ret: T.float });
  return x.c;
}

/** pop / shift / find: T | undefined — only for element types with a null */
function nullableElem(c: ApiCtx): CType {
  const el = elemOf(c);
  if (!isNullable(el) && el.k !== 'error') {
    const ts = c.e.ts;
    // `arr.pop()!` / `arr.find(...)!` are fine: TS already required handling undefined
    let p = c.node.parent;
    while (p && ts.isParenthesizedExpression(p)) p = p.parent;
    if (p && (ts.isNonNullExpression(p) || ts.isExpressionStatement(p))) return el;
    c.e.error(c.node, `the result may be undefined, which ${describe(el)} cannot hold in C++: check the length first and add '!'`);
    return T.error;
  }
  return el;
}

function mapEntries(M: string): Record<string, ApiEntry> {
  const kv = (c: ApiCtx) => c.recv!.t as Extract<CType, { k: 'map' }>;
  return {
    [`${M}.size`]: { get: (c) => fresh(`${r(c)}.size()`, T.int) },
    [`${M}.get`]: {
      call: (c) => {
        const t = kv(c);
        if (t.k !== 'map') return { c: '0', t: T.error };
        const ts = c.e.ts;
        let p = c.node.parent;
        while (p && ts.isParenthesizedExpression(p)) p = p.parent;
        if (!isNullable(t.val) && !(p && ts.isNonNullExpression(p))) return c.e.error(c.node, `Map.get may return undefined, which ${describe(t.val)} cannot hold: use map.get(k) ?? default, or check has(k) and add '!'`);
        return fresh(`${r(c)}.get(${argc(c, 0, t.key)})`, t.val);
      },
    },
    [`${M}.set`]: {
      call: (c) => {
        const t = kv(c);
        if (t.k !== 'map') return { c: '0', t: T.error };
        c.e.noteEscape(c.args[1]);
        return val(`${r(c)}.set(${argc(c, 0, t.key)}, ${argc(c, 1, t.val)})`, t);
      },
    },
    [`${M}.has`]: { call: (c) => fresh(`${r(c)}.has(${argc(c, 0, kv(c).key)})`, T.bool) },
    [`${M}.delete`]: { call: (c) => fresh(`${r(c)}.remove(${argc(c, 0, kv(c).key)})`, T.bool) },
    [`${M}.clear`]: { call: (c) => val(`${r(c)}.clear()`, T.void) },
    [`${M}.forEach`]: { call: (c) => { const t = kv(c); return val(`${r(c)}.forEach(${c.e.expr(c.args[0], { k: 'func', params: [t.val, t.key], ret: T.void }).c})`, T.void); } },
    [`${M}.keys`]: { call: (c) => fresh(`${r(c)}.keys()`, T.array(kv(c).key)) },
    [`${M}.values`]: { call: (c) => fresh(`${r(c)}.values()`, T.array(kv(c).val)) },
  };
}

function setEntries(S: string): Record<string, ApiEntry> {
  return {
    [`${S}.size`]: { get: (c) => fresh(`${r(c)}.size()`, T.int) },
    [`${S}.add`]: { call: (c) => val(`${r(c)}.add(${argc(c, 0, elemOf(c))})`, c.recv!.t) },
    [`${S}.has`]: { call: (c) => fresh(`${r(c)}.has(${argc(c, 0, elemOf(c))})`, T.bool) },
    [`${S}.delete`]: { call: (c) => fresh(`${r(c)}.remove(${argc(c, 0, elemOf(c))})`, T.bool) },
    [`${S}.clear`]: { call: (c) => val(`${r(c)}.clear()`, T.void) },
    [`${S}.forEach`]: { call: (c) => val(`${r(c)}.forEach(${c.e.expr(c.args[0], { k: 'func', params: [elemOf(c)], ret: T.void }).c})`, T.void) },
    [`${S}.values`]: { call: (c) => fresh(`${r(c)}.values()`, T.array(elemOf(c))) },
  };
}


export const LIB_API: Record<string, ApiEntry> = {
  // ---------------------------------------------------------------- Math (JavaScript)
  'Math.PI': constant('3.14159265358979f', T.float),
  'Math.E': constant('2.71828182845905f', T.float),
  'Math.SQRT2': constant('1.41421356237310f', T.float),
  ...Object.fromEntries(
    (['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sqrt', 'cbrt', 'exp', 'log', 'log10', 'log2', 'floor', 'ceil', 'trunc', 'sinh', 'cosh', 'tanh'] as const).map((n) => [
      `Math.${n}`, sfn(`::std::${n}`, [T.float], T.float),
    ]),
  ),
  'Math.abs': sfn('::std::fabs', [T.float], T.float),
  'Math.atan2': sfn('::std::atan2', [T.float, T.float], T.float),
  'Math.pow': sfn('::std::pow', [T.float, T.float], T.float),
  'Math.hypot': { call: (c) => (c.args.length === 2 ? fresh(`::std::hypot(${argc(c, 0, T.float)}, ${argc(c, 1, T.float)})`, T.float) : c.e.error(c.node, 'Math.hypot with 2 arguments only')) },
  'Math.round': sfn('~rt::jsRound', [T.float], T.float),
  'Math.sign': sfn('~rt::jsSign', [T.float], T.float),
  'Math.min': { call: (c) => (c.args.length < 2 ? c.e.error(c.node, 'Math.min needs 2+ arguments') : fresh(`${NS}rt::jsMin(${c.args.map((_, i) => argc(c, i, T.float)).join(', ')})`, T.float)) },
  'Math.max': { call: (c) => (c.args.length < 2 ? c.e.error(c.node, 'Math.max needs 2+ arguments') : fresh(`${NS}rt::jsMax(${c.args.map((_, i) => argc(c, i, T.float)).join(', ')})`, T.float)) },

  // ---------------------------------------------------------------- numbers / strings (JavaScript)
  'Number.toFixed': { call: (c) => fresh(`${NS}toFixed(${c.e.coerce(c.recv!, T.float, c.node)}, ${c.args.length ? argc(c, 0, T.int) : '0'})`, T.string) },
  'Number.toString': { call: (c) => fresh(`${NS}toString(${c.recv!.c})`, T.string) },
  'NumberConstructor.isNaN': { call: (c) => fresh(`${NS}rt::isNaNBits(${argc(c, 0, T.float)})`, T.bool) },
  'NumberConstructor.isFinite': { call: (c) => fresh(`${NS}rt::isFiniteBits(${argc(c, 0, T.float)})`, T.bool) },
  'NumberConstructor.isInteger': { call: (c) => fresh(`({ float v_ = ${argc(c, 0, T.float)}; ${NS}rt::isFiniteBits(v_) && ::std::floor(v_) == v_; })`, T.bool) },
  'NumberConstructor.parseFloat': { call: (c) => fresh(`${NS}rt::parseFloat(${argc(c, 0, T.string)})`, T.float) },
  'NumberConstructor.parseInt': { call: (c) => fresh(`${NS}rt::parseInt(${argc(c, 0, T.string)}${c.args.length > 1 ? ', ' + argc(c, 1, T.int) : ''})`, T.float) },
  'NumberConstructor.MAX_VALUE': constant('3.40282347e+38f', T.float),
  'NumberConstructor.MIN_VALUE': constant('1.17549435e-38f', T.float),
  'NumberConstructor.POSITIVE_INFINITY': constant('__builtin_huge_valf()', T.float),
  'NumberConstructor.NEGATIVE_INFINITY': constant('(-__builtin_huge_valf())', T.float),
  'NumberConstructor.EPSILON': constant('1.1920929e-07f', T.float),
  'NumberConstructor.MAX_SAFE_INTEGER': constant('16777216.0f', T.float),
  '.parseFloat': { call: (c) => fresh(`${NS}rt::parseFloat(${argc(c, 0, T.string)})`, T.float) },
  '.parseInt': { call: (c) => fresh(`${NS}rt::parseInt(${argc(c, 0, T.string)}${c.args.length > 1 ? ', ' + argc(c, 1, T.int) : ''})`, T.float) },
  '.isNaN': { call: (c) => fresh(`::std::isnan(${argc(c, 0, T.float)})`, T.bool) },
  '.isFinite': { call: (c) => fresh(`::std::isfinite(${argc(c, 0, T.float)})`, T.bool) },
  '.String': {
    call: (c) => {
      const x = arg(c, 0);
      if (x.t.k === 'string') return x;
      return fresh(`${NS}toString(${x.lit !== undefined ? floatLit(x.lit) : x.c})`, T.string);
    },
  },
  '.Number': {
    call: (c) => {
      const x = arg(c, 0);
      if (isNumeric(x.t)) return { ...x, t: x.t };
      if (isStringy(x.t)) return fresh(`${NS}rt::toNumber(${c.e.coerce(x, T.string, c.args[0])})`, T.float);
      if (x.t.k === 'bool') return fresh(`(${x.c} ? 1.0f : 0.0f)`, T.float);
      if (x.t.k === 'enum') return fresh(`(float)(${x.c})`, T.float);
      return c.e.error(c.args[0], `Number(${describe(x.t)}) is not supported`);
    },
  },
  '.Boolean': { call: (c) => fresh(c.e.truthy(arg(c, 0), c.args[0]), T.bool) },
  'Boolean.toString': { call: (c) => fresh(`${NS}toString(${c.recv!.c})`, T.string) },

  'String.length': { get: (c) => fresh(`${strRecv(c)}.jsLength()`, T.int) },
  'String.charAt': { call: (c) => fresh(`${strRecv(c)}.jsCharAt(${c.args.length ? argc(c, 0, T.int) : '0'})`, T.string) },
  'String.charCodeAt': { call: (c) => fresh(`${strRecv(c)}.jsCharCodeAt(${c.args.length ? argc(c, 0, T.int) : '0'})`, T.float) },
  'String.at': { call: (c) => fresh(`${strRecv(c)}.jsAt(${argc(c, 0, T.int)})`, T.string) },
  'String.indexOf': { call: (c) => fresh(`${strRecv(c)}.jsIndexOf(${argc(c, 0, T.string)}${c.args.length > 1 ? ', ' + argc(c, 1, T.int) : ''})`, T.int) },
  'String.lastIndexOf': { call: (c) => fresh(`${strRecv(c)}.jsLastIndexOf(${argc(c, 0, T.string)}${c.args.length > 1 ? ', ' + argc(c, 1, T.int) : ''})`, T.int) },
  'String.includes': { call: (c) => fresh(`(${strRecv(c)}.jsIndexOf(${argc(c, 0, T.string)}${c.args.length > 1 ? ', ' + argc(c, 1, T.int) : ''}) >= 0)`, T.bool) },
  'String.startsWith': { call: (c) => fresh(`${strRecv(c)}.jsStartsWith(${argc(c, 0, T.string)}${c.args.length > 1 ? ', ' + argc(c, 1, T.int) : ''})`, T.bool) },
  'String.endsWith': { call: (c) => fresh(`${strRecv(c)}.jsEndsWith(${argc(c, 0, T.string)}${c.args.length > 1 ? ', ' + argc(c, 1, T.int) : ''})`, T.bool) },
  'String.substring': { call: (c) => fresh(`${strRecv(c)}.jsSubstring(${c.args.map((_, i) => argc(c, i, T.int)).join(', ')})`, T.string) },
  'String.slice': { call: (c) => fresh(`${strRecv(c)}.jsSlice(${c.args.map((_, i) => argc(c, i, T.int)).join(', ')})`, T.string) },
  'String.toUpperCase': { call: (c) => fresh(`${strRecv(c)}.toUpperCase()`, T.string) },
  'String.toLowerCase': { call: (c) => fresh(`${strRecv(c)}.toLowerCase()`, T.string) },
  'String.trim': { call: (c) => fresh(`${strRecv(c)}.trim()`, T.string) },
  'String.replace': { call: (c) => fresh(`${strRecv(c)}.replace(${argc(c, 0, T.string)}, ${argc(c, 1, T.string)})`, T.string) },
  'String.replaceAll': { call: (c) => fresh(`${strRecv(c)}.replaceAll(${argc(c, 0, T.string)}, ${argc(c, 1, T.string)})`, T.string) },
  'String.padStart': { call: (c) => fresh(`${strRecv(c)}.jsPad(${argc(c, 0, T.int)}, ${c.args.length > 1 ? argc(c, 1, T.string) : '${STR_MACRO}(" ")'}, true)`, T.string) },
  'String.padEnd': { call: (c) => fresh(`${strRecv(c)}.jsPad(${argc(c, 0, T.int)}, ${c.args.length > 1 ? argc(c, 1, T.string) : '${STR_MACRO}(" ")'}, false)`, T.string) },
  'String.repeat': { call: (c) => fresh(`${strRecv(c)}.repeat(${argc(c, 0, T.int)})`, T.string) },
  'String.concat': { call: (c) => fresh(`${NS}cat(${strRecv(c)}, ${c.args.map((_, i) => argc(c, i, T.string)).join(', ')})`, T.string) },
  'String.toString': { call: (c) => fresh(strRecv(c), T.string) },
  'String.split': { call: (c) => fresh(`${NS}rt::split(${strRecv(c)}, ${c.args.length ? argc(c, 0, T.string) : `${NS}String()`})`, T.array(T.string)) },

  // ---------------------------------------------------------------- arrays
  ...arrayEntries('Array'),
  ...arrayEntries('ReadonlyArray'),
  // ---------------------------------------------------------------- Map / Set
  ...mapEntries('Map'),
  ...mapEntries('ReadonlyMap'),
  ...setEntries('Set'),
  ...setEntries('ReadonlySet'),


  // typed arrays (number arrays natively)
  'new Float32Array': typedArrayNew,
  'Float32Array.length': { get: (c) => fresh(`${r(c)}.length()`, T.int) },
  'Float32Array.fill': { call: (c) => (nargs(c, 1) ? fresh(`({ auto a_ = ${r(c)}; float v_ = ${argc(c, 0, T.float)}; for (int32_t i_ = 0; i_ < a_.length(); i_++) a_.set(i_, v_); a_; })`, T.array(T.float)) : fresh('0', T.error)) },
  'Float32Array.set': { call: (c) => (nargs(c, 1, 2) ? fresh(`({ auto a_ = ${r(c)}; auto s_ = ${argc(c, 0, T.array(T.float))}; int32_t o_ = ${c.args.length > 1 ? argc(c, 1, T.int) : '0'}; for (int32_t i_ = 0; i_ < s_.length(); i_++) a_.set(o_ + i_, s_.get(i_)); })`, T.void) : fresh('0', T.error)) },
  'new Float64Array': typedArrayNew,
  'Float64Array.length': { get: (c) => fresh(`${r(c)}.length()`, T.int) },
  'Float64Array.fill': { call: (c) => (nargs(c, 1) ? fresh(`({ auto a_ = ${r(c)}; float v_ = ${argc(c, 0, T.float)}; for (int32_t i_ = 0; i_ < a_.length(); i_++) a_.set(i_, v_); a_; })`, T.array(T.float)) : fresh('0', T.error)) },
  'Float64Array.set': { call: (c) => (nargs(c, 1, 2) ? fresh(`({ auto a_ = ${r(c)}; auto s_ = ${argc(c, 0, T.array(T.float))}; int32_t o_ = ${c.args.length > 1 ? argc(c, 1, T.int) : '0'}; for (int32_t i_ = 0; i_ < s_.length(); i_++) a_.set(o_ + i_, s_.get(i_)); })`, T.void) : fresh('0', T.error)) },
  'new Int8Array': typedArrayNew,
  'Int8Array.length': { get: (c) => fresh(`${r(c)}.length()`, T.int) },
  'Int8Array.fill': { call: (c) => (nargs(c, 1) ? fresh(`({ auto a_ = ${r(c)}; float v_ = ${argc(c, 0, T.float)}; for (int32_t i_ = 0; i_ < a_.length(); i_++) a_.set(i_, v_); a_; })`, T.array(T.float)) : fresh('0', T.error)) },
  'Int8Array.set': { call: (c) => (nargs(c, 1, 2) ? fresh(`({ auto a_ = ${r(c)}; auto s_ = ${argc(c, 0, T.array(T.float))}; int32_t o_ = ${c.args.length > 1 ? argc(c, 1, T.int) : '0'}; for (int32_t i_ = 0; i_ < s_.length(); i_++) a_.set(o_ + i_, s_.get(i_)); })`, T.void) : fresh('0', T.error)) },
  'new Int16Array': typedArrayNew,
  'Int16Array.length': { get: (c) => fresh(`${r(c)}.length()`, T.int) },
  'Int16Array.fill': { call: (c) => (nargs(c, 1) ? fresh(`({ auto a_ = ${r(c)}; float v_ = ${argc(c, 0, T.float)}; for (int32_t i_ = 0; i_ < a_.length(); i_++) a_.set(i_, v_); a_; })`, T.array(T.float)) : fresh('0', T.error)) },
  'Int16Array.set': { call: (c) => (nargs(c, 1, 2) ? fresh(`({ auto a_ = ${r(c)}; auto s_ = ${argc(c, 0, T.array(T.float))}; int32_t o_ = ${c.args.length > 1 ? argc(c, 1, T.int) : '0'}; for (int32_t i_ = 0; i_ < s_.length(); i_++) a_.set(o_ + i_, s_.get(i_)); })`, T.void) : fresh('0', T.error)) },
  'new Int32Array': typedArrayNew,
  'Int32Array.length': { get: (c) => fresh(`${r(c)}.length()`, T.int) },
  'Int32Array.fill': { call: (c) => (nargs(c, 1) ? fresh(`({ auto a_ = ${r(c)}; float v_ = ${argc(c, 0, T.float)}; for (int32_t i_ = 0; i_ < a_.length(); i_++) a_.set(i_, v_); a_; })`, T.array(T.float)) : fresh('0', T.error)) },
  'Int32Array.set': { call: (c) => (nargs(c, 1, 2) ? fresh(`({ auto a_ = ${r(c)}; auto s_ = ${argc(c, 0, T.array(T.float))}; int32_t o_ = ${c.args.length > 1 ? argc(c, 1, T.int) : '0'}; for (int32_t i_ = 0; i_ < s_.length(); i_++) a_.set(o_ + i_, s_.get(i_)); })`, T.void) : fresh('0', T.error)) },
  'new Uint16Array': typedArrayNew,
  'Uint16Array.length': { get: (c) => fresh(`${r(c)}.length()`, T.int) },
  'Uint16Array.fill': { call: (c) => (nargs(c, 1) ? fresh(`({ auto a_ = ${r(c)}; float v_ = ${argc(c, 0, T.float)}; for (int32_t i_ = 0; i_ < a_.length(); i_++) a_.set(i_, v_); a_; })`, T.array(T.float)) : fresh('0', T.error)) },
  'Uint16Array.set': { call: (c) => (nargs(c, 1, 2) ? fresh(`({ auto a_ = ${r(c)}; auto s_ = ${argc(c, 0, T.array(T.float))}; int32_t o_ = ${c.args.length > 1 ? argc(c, 1, T.int) : '0'}; for (int32_t i_ = 0; i_ < s_.length(); i_++) a_.set(o_ + i_, s_.get(i_)); })`, T.void) : fresh('0', T.error)) },
  'new Uint32Array': typedArrayNew,
  'Uint32Array.length': { get: (c) => fresh(`${r(c)}.length()`, T.int) },
  'Uint32Array.fill': { call: (c) => (nargs(c, 1) ? fresh(`({ auto a_ = ${r(c)}; float v_ = ${argc(c, 0, T.float)}; for (int32_t i_ = 0; i_ < a_.length(); i_++) a_.set(i_, v_); a_; })`, T.array(T.float)) : fresh('0', T.error)) },
  'Uint32Array.set': { call: (c) => (nargs(c, 1, 2) ? fresh(`({ auto a_ = ${r(c)}; auto s_ = ${argc(c, 0, T.array(T.float))}; int32_t o_ = ${c.args.length > 1 ? argc(c, 1, T.int) : '0'}; for (int32_t i_ = 0; i_ < s_.length(); i_++) a_.set(o_ + i_, s_.get(i_)); })`, T.void) : fresh('0', T.error)) },
  'new Uint8ClampedArray': typedArrayNew,
  'Uint8ClampedArray.length': { get: (c) => fresh(`${r(c)}.length()`, T.int) },
  'Uint8ClampedArray.fill': { call: (c) => (nargs(c, 1) ? fresh(`({ auto a_ = ${r(c)}; float v_ = ${argc(c, 0, T.float)}; for (int32_t i_ = 0; i_ < a_.length(); i_++) a_.set(i_, v_); a_; })`, T.array(T.float)) : fresh('0', T.error)) },
  'Uint8ClampedArray.set': { call: (c) => (nargs(c, 1, 2) ? fresh(`({ auto a_ = ${r(c)}; auto s_ = ${argc(c, 0, T.array(T.float))}; int32_t o_ = ${c.args.length > 1 ? argc(c, 1, T.int) : '0'}; for (int32_t i_ = 0; i_ < s_.length(); i_++) a_.set(o_ + i_, s_.get(i_)); })`, T.void) : fresh('0', T.error)) },
};
