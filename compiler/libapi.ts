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
    [`${A}.pop`]: { call: (c) => maybeElem(c, (a) => `${a}.pop()`, (a) => `${a}.length() > 0`) },
    [`${A}.shift`]: { call: (c) => maybeElem(c, (a) => `${a}.shift()`, (a) => `${a}.length() > 0`) },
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
    [`${A}.find`]: {
      call: (c) => {
        if (!optElem(c)) return fresh(`${r(c)}.find(${cb(c, 0, T.bool)})`, nullableElem(c));
        // T | undefined of a number / boolean / value element: Opt<T> (the first element the predicate accepts)
        const el = elemOf(c);
        const [a, f, i, o] = [c.e.tmp(), c.e.tmp(), c.e.tmp(), c.e.tmp()];
        const O = cppType(T.opt(el));
        return fresh(`({ auto ${a} = ${r(c)}; auto ${f} = ${cb(c, 0, T.bool)}; ${O} ${o}; if (!${a}.isNull()) for (int32_t ${i} = 0; ${i} < ${a}.length(); ${i}++) if ([](auto& g, const auto& x, int32_t j) -> bool { if constexpr (std::is_invocable<decltype(g), decltype(x), int32_t>::value) return g(x, j); else return g(x); }(${f}, ${a}.get(${i}), ${i})) { ${o} = ${O}(${a}.get(${i})); break; } ${o}; })`, T.opt(el));
      },
    },
    [`${A}.findIndex`]: { call: (c) => fresh(`${r(c)}.findIndex(${cb(c, 0, T.bool)})`, T.int) },
    [`${A}.some`]: { call: (c) => fresh(`${r(c)}.some(${cb(c, 0, T.bool)})`, T.bool) },
    [`${A}.every`]: { call: (c) => fresh(`${r(c)}.every(${cb(c, 0, T.bool)})`, T.bool) },
    [`${A}.at`]: {
      call: (c) => {
        if (!optElem(c)) return fresh(`${r(c)}.at(${argc(c, 0, T.int)})`, nullableElem(c));
        const [a, i] = [c.e.tmp(), c.e.tmp()];
        const O = cppType(T.opt(elemOf(c)));
        return fresh(`({ auto ${a} = ${r(c)}; int32_t ${i} = ${argc(c, 0, T.int)}; if (${i} < 0 && !${a}.isNull()) ${i} += ${a}.length(); !${a}.isNull() && ${i} >= 0 && ${i} < ${a}.length() ? ${O}(${a}.get(${i})) : ${O}(); })`, T.opt(elemOf(c)));
      },
    },
    [`${A}.keys`]: { call: (c) => fresh(`${NS}rt::indices(${r(c)})`, T.array(T.float)) },
    [`${A}.values`]: { call: (c) => fresh(`${r(c)}.slice(0)`, c.recv!.t) },
    [`${A}.flat`]: {
      call: (c) => {
        if (c.args.length && !(arg(c, 0).lit === 1)) return c.e.error(c.node, 'flat() / flat(1) only (one level)');
        const el = elemOf(c);
        return el.k === 'array' ? fresh(`${NS}rt::flat(${r(c)})`, el) : fresh(`${r(c)}.slice(0)`, c.recv!.t);
      },
    },
    [`${A}.flatMap`]: {
      call: (c) => {
        const t = c.e.typeOfNode(c.node, 'flatMap result');
        if (t.k !== 'array') return { c: '0', t: T.error };
        return fresh(`${NS}rt::flat(${r(c)}.map(${cb(c, 0, t)}))`, t);
      },
    },
    [`${A}.reduceRight`]: {
      call: (c) => {
        if (c.args.length !== 2) return c.e.error(c.node, 'reduceRight(fn, initialValue): the initial value is required');
        const t = c.e.typeOfNode(c.node, 'reduceRight result');
        const init = argc(c, 1, t);
        const f = c.e.expr(c.args[0], { k: 'func', params: [t, elemOf(c), T.int], ret: t });
        return fresh(`${r(c)}.reduceRight(${f.c}, ${cppType(t)}(${init}))`, t);
      },
    },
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

/** T | undefined of an element that has no null (number / boolean / value / enum) used where undefined matters: Opt<T> */
function optElem(c: ApiCtx): boolean {
  const el = elemOf(c);
  if (isNullable(el) || !OPT_KINDS.has(el.k)) return false;
  const ts = c.e.ts;
  let p = c.node.parent;
  while (p && ts.isParenthesizedExpression(p)) p = p.parent;
  return !(p && (ts.isNonNullExpression(p) || ts.isExpressionStatement(p)));
}
const OPT_KINDS = new Set(['float', 'int', 'bool', 'enum', 'value', 'string']);
/** pop / shift: the element, or Opt<T> when undefined matters (`has` = the C++ test that there is one) */
function maybeElem(c: ApiCtx, take: (a: string) => string, has: (a: string) => string): Expr {
  if (!optElem(c)) return fresh(take(r(c)), nullableElem(c));
  const a = c.e.tmp();
  const O = cppType(T.opt(elemOf(c)));
  return fresh(`({ auto ${a} = ${r(c)}; !${a}.isNull() && ${has(a)} ? ${O}(${take(a)}) : ${O}(); })`, T.opt(elemOf(c)));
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
        if (!isNullable(t.val) && !(p && ts.isNonNullExpression(p))) {
          // V | undefined of a number / boolean / value: Opt<V>
          if (OPT_KINDS.has(t.val.k)) return fresh(`${NS}rt::getOpt(${r(c)}, ${argc(c, 0, t.key)})`, T.opt(t.val));
          return c.e.error(c.node, `Map.get may return undefined, which ${describe(t.val)} cannot hold: use map.get(k) ?? default, or check has(k) and add '!'`);
        }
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
    [`${S}.keys`]: { call: (c) => fresh(`${r(c)}.values()`, T.array(elemOf(c))) },
  };
}


/** String.fromCharCode(a, b) (spread arguments: the compiler's call path packs them into an array) */
function fromCodes(c: ApiCtx, fn: string): Expr {
  if (!c.args.length) return fresh(`${NS}String(${STR_MACRO}(""))`, T.string);
  return fresh(`${NS}rt::${fn}({${c.args.map((_, i) => argc(c, i, T.float)).join(', ')}})`, T.string);
}

/** Array.from(array | set, mapFn?) and Array.from({ length: n }, (_, i) => ...) */
function arrayFrom(c: ApiCtx): Expr {
  const ts = c.e.ts;
  if (!nargs(c, 1, 2)) return fresh('0', T.error);
  const t = c.e.typeOfNode(c.node, 'Array.from result');
  if (t.k !== 'array') return { c: '0', t: T.error };
  const a0 = c.args[0];
  if (ts.isObjectLiteralExpression(a0) && a0.properties.length === 1 && ts.isPropertyAssignment(a0.properties[0]) && a0.properties[0].name.getText() === 'length') {
    const n = c.e.coerce(c.e.expr(a0.properties[0].initializer, T.int), T.int, a0.properties[0].initializer);
    if (c.args.length < 2) return c.e.error(c.node, 'Array.from({ length }) without a map function: the elements would be undefined (pass (_, i) => value)');
    const fnNode = c.args[1];
    const f = c.e.expr(fnNode, { k: 'func', params: [T.float, T.int], ret: t.elem });
    if (f.t.k !== 'func') return f.t.k === 'error' ? f : c.e.error(fnNode, 'a function is expected');
    // the element argument is undefined in JavaScript: value-initialized here
    const params = ts.isArrowFunction(fnNode) || ts.isFunctionExpression(fnNode) ? fnNode.parameters.length : 2;
    const call = params === 0 ? 'f_()' : params === 1 ? 'f_({})' : 'f_({}, i_)';
    return fresh(`({ auto f_ = ${f.c}; int32_t n_ = ${n}; auto a_ = ${cppType(t)}::withLength(n_); for (int32_t i_ = 0; i_ < n_; i_++) a_.set(i_, ${call}); a_; })`, t);
  }
  const x = arg(c, 0);
  let src: string;
  let el: CType;
  if (x.t.k === 'array') { src = `${x.c}.slice(0)`; el = x.t.elem; }
  else if (x.t.k === 'set') { src = `${x.c}.values()`; el = x.t.elem; }
  else return c.e.error(a0, `Array.from(${describe(x.t)}): an array, a Set, map.keys() / values() or { length: n }`);
  if (c.args.length < 2) return fresh(c.e.coerce({ c: src, t: T.array(el), fresh: true }, t, a0), t);
  const f = c.e.expr(c.args[1], { k: 'func', params: [el, T.int], ret: t.elem });
  if (f.t.k !== 'func') return f.t.k === 'error' ? f : c.e.error(c.args[1], 'a function is expected');
  return fresh(`${src}.map(${f.c})`, t);
}

const TYPED_ARRAYS = ['Float32Array', 'Float64Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Uint16Array', 'Uint32Array', 'Uint8ClampedArray'];
const BYTES: Record<string, number> = { Float32Array: 4, Float64Array: 8, Int8Array: 1, Int16Array: 2, Int32Array: 4, Uint16Array: 2, Uint32Array: 4, Uint8ClampedArray: 1 };
/** typed arrays are number arrays natively: the array members, a numeric sort() (not by strings) and BYTES_PER_ELEMENT */
function typedArrayEntries(): Record<string, ApiEntry> {
  const out: Record<string, ApiEntry> = {};
  for (const A of TYPED_ARRAYS) {
    const e = arrayEntries(A);
    for (const m of ['indexOf', 'lastIndexOf', 'includes', 'slice', 'reverse', 'join', 'toString', 'forEach', 'map', 'filter', 'find', 'findIndex', 'some', 'every', 'reduce', 'reduceRight', 'at', 'keys', 'values'])
      out[`${A}.${m}`] = e[`${A}.${m}`];
    out[`${A}.sort`] = { call: (c) => (c.args.length ? val(`${r(c)}.sort(${cbCmp(c)})`, c.recv!.t) : val(`${r(c)}.sortDefault()`, c.recv!.t)) };
    out[`${A}.BYTES_PER_ELEMENT`] = constant(`${BYTES[A]}.0f`, T.float);
    out[`${A}Constructor.BYTES_PER_ELEMENT`] = constant(`${BYTES[A]}.0f`, T.float);
  }
  return out;
}

// ---------------------------------------------------------------- Date (dsk/jsdate.h; the runtime's Date class)
// number is float natively: epoch milliseconds (1.7e12) would be ±2 min off, so the members that hand them out
// or take them (getTime, valueOf, Date.now / parse / UTC, setTime, new Date(ms) but a literal) are refused.
const EPOCH_MS = 'epoch milliseconds do not fit a 3DS number (float: ±2 minutes); use performance.now() / Time for durations and the date fields (getFullYear()...) or toISOString() for dates';
const DATE_GET: Record<string, string> = { FullYear: 'Year', Month: 'Month', Date: 'Day', Day: 'WeekDay', Hours: 'Hours', Minutes: 'Minutes', Seconds: 'Seconds', Milliseconds: 'Millis' };
const DATE_SET: Record<string, [string, number]> = { FullYear: ['Year', 3], Month: ['Month', 2], Date: ['Day', 1], Hours: ['Hours', 4], Minutes: ['Minutes', 3], Seconds: ['Seconds', 2], Milliseconds: ['Millis', 1] };
const DATE_FORMAT: Record<string, string> = { toISOString: 'ISO', toJSON: 'ISO', toDateString: 'DateString', toUTCString: 'UTCString', toGMTString: 'UTCString', toString: 'ToString', toTimeString: 'TimeString', toLocaleString: 'LocaleString', toLocaleDateString: 'LocaleDateString', toLocaleTimeString: 'LocaleTimeString' };
const DATE_API: Record<string, ApiEntry> = {
  'new Date': {
    call: (c) => {
      const D = T.handle('Date');
      if (!c.args.length) return fresh(`${NS}Date::now()`, D);
      if (c.args.length === 1) {
        const x = arg(c, 0);
        if (isStringy(x.t)) return fresh(`${NS}Date::parse(${c.e.coerce(x, T.string, c.args[0])})`, D);
        if (x.t.k === 'handle' && x.t.name === 'Date') return fresh(`${NS}Date::copyOf(${x.c})`, D);
        const ts = c.e.ts;
        let n: TS.Node = c.args[0];
        let neg = false;
        if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken) { neg = true; n = n.operand; }
        if (ts.isNumericLiteral(n)) {
          const text = String(Number(n.text.replace(/_/g, '')));
          return fresh(`${NS}Date::fromTime(${neg ? '-' : ''}${/[.e]/.test(text) ? text : text + '.0'})`, D);  // a double literal: exact
        }
        return c.e.error(c.args[0], `new Date(milliseconds): ${EPOCH_MS}`);
      }
      if (c.args.length > 7) return c.e.error(c.node, 'new Date(year, month, day?, hours?, minutes?, seconds?, ms?)');
      return fresh(`${NS}Date::fromParts(${c.args.map((_, i) => argc(c, i, T.float)).join(', ')})`, D);
    },
  },
  'DateConstructor.now': { call: (c) => c.e.error(c.node, `Date.now(): ${EPOCH_MS}`) },
  'DateConstructor.parse': { call: (c) => c.e.error(c.node, `Date.parse(): ${EPOCH_MS} (new Date(text) parses)`) },
  'DateConstructor.UTC': { call: (c) => c.e.error(c.node, `Date.UTC(): ${EPOCH_MS} (new Date('2024-03-05T10:20:30Z') makes a UTC date)`) },
  'Date.getTime': { call: (c) => c.e.error(c.node, `getTime(): ${EPOCH_MS}`) },
  'Date.valueOf': { call: (c) => c.e.error(c.node, `valueOf(): ${EPOCH_MS}`) },
  'Date.setTime': { call: (c) => c.e.error(c.node, `setTime(): ${EPOCH_MS}`) },
  'Date.getTimezoneOffset': { call: (c) => fresh(`${r(c)}.timezoneOffset()`, T.float) },
  ...Object.fromEntries(Object.entries(DATE_GET).flatMap(([n, f]) => [
    [`Date.get${n}`, { call: (c: ApiCtx) => fresh(`${r(c)}.get(${NS}jsdate::${f}, false)`, T.float) }],
    [`Date.getUTC${n}`, { call: (c: ApiCtx) => fresh(`${r(c)}.get(${NS}jsdate::${f}, true)`, T.float) }],
  ])),
  ...Object.fromEntries(Object.entries(DATE_SET).flatMap(([n, [f, max]]) => ['', 'UTC'].map((u) => [`Date.set${u}${n}`, {
    call: (c: ApiCtx) => {
      if (!nargs(c, 1, max)) return fresh('0', T.error);
      const ts = c.e.ts;
      let p = c.node.parent;
      while (p && ts.isParenthesizedExpression(p)) p = p.parent;
      if (p && !ts.isExpressionStatement(p) && !(ts.isVoidExpression(p))) return c.e.error(c.node, `the result of set${u}${n}() is the time value: ${EPOCH_MS}`);
      return val(`${r(c)}.set(${NS}jsdate::${f}, ${u ? 'true' : 'false'}, {${c.args.map((_, i) => argc(c, i, T.float)).join(', ')}})`, T.void);
    },
  }]))),
  ...Object.fromEntries(Object.entries(DATE_FORMAT).map(([m, k]) => [`Date.${m}`, {
    call: (c: ApiCtx) => (c.args.length ? c.e.error(c.node, `${m}(): locales / options are not supported (en-US)`) : fresh(`${r(c)}.format(${NS}jsdate::${k})`, T.string)),
  }])),
};

export const LIB_API: Record<string, ApiEntry> = {
  // ---------------------------------------------------------------- Math (JavaScript)
  'Math.PI': constant('3.14159265358979f', T.float),
  'Math.E': constant('2.71828182845905f', T.float),
  'Math.SQRT2': constant('1.41421356237310f', T.float),
  'Math.SQRT1_2': constant('0.707106781186548f', T.float),
  'Math.LN2': constant('0.693147180559945f', T.float),
  'Math.LN10': constant('2.30258509299405f', T.float),
  'Math.LOG2E': constant('1.44269504088896f', T.float),
  'Math.LOG10E': constant('0.434294481903252f', T.float),
  // int32 in and out: constants like 73856093 (hash primes) don't fit a float exactly
  'Math.clz32': { call: (c) => (nargs(c, 1) ? fresh(`${NS}jslib::clz32(${argc(c, 0, T.int)})`, T.int) : fresh('0', T.error)) },
  'Math.imul': { call: (c) => (nargs(c, 2) ? fresh(`${NS}jslib::imul(${argc(c, 0, T.int)}, ${argc(c, 1, T.int)})`, T.int) : fresh('0', T.error)) },
  'Math.fround': { call: (c) => (nargs(c, 1) ? fresh(argc(c, 0, T.float), T.float) : fresh('0', T.error)) },  // number is float already
  ...Object.fromEntries(
    (['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sqrt', 'cbrt', 'exp', 'log', 'log10', 'log2', 'floor', 'ceil', 'trunc', 'sinh', 'cosh', 'tanh', 'log1p', 'expm1', 'asinh', 'acosh', 'atanh'] as const).map((n) => [
      `Math.${n}`, sfn(`::std::${n}`, [T.float], T.float),
    ]),
  ),
  'Math.abs': sfn('::std::fabs', [T.float], T.float),
  'Math.atan2': sfn('::std::atan2', [T.float, T.float], T.float),
  'Math.pow': sfn('::std::pow', [T.float, T.float], T.float),
  'Math.hypot': {
    call: (c) => {
      if (c.args.length === 2) return fresh(`::std::hypot(${argc(c, 0, T.float)}, ${argc(c, 1, T.float)})`, T.float);
      if (c.args.some((a) => c.e.ts.isSpreadElement(a))) return c.e.error(c.node, 'Math.hypot(...spread) is not supported');
      if (!c.args.length) return fresh('0.0f', T.float);
      // sqrt of the sum of squares (each argument evaluated once)
      const ts = c.args.map(() => c.e.tmp());
      return fresh(`({ ${ts.map((t, i) => `float ${t} = ${argc(c, i, T.float)};`).join(' ')} ::std::sqrt(${ts.map((t) => `${t} * ${t}`).join(' + ')}); })`, T.float);
    },
  },
  'Math.round': sfn('~rt::jsRound', [T.float], T.float),
  'Math.sign': sfn('~rt::jsSign', [T.float], T.float),
  'Math.min': { call: (c) => (c.args.length < 2 ? c.e.error(c.node, 'Math.min needs 2+ arguments') : fresh(`${NS}rt::jsMin(${c.args.map((_, i) => argc(c, i, T.float)).join(', ')})`, T.float)) },
  'Math.max': { call: (c) => (c.args.length < 2 ? c.e.error(c.node, 'Math.max needs 2+ arguments') : fresh(`${NS}rt::jsMax(${c.args.map((_, i) => argc(c, i, T.float)).join(', ')})`, T.float)) },

  // ---------------------------------------------------------------- numbers / strings (JavaScript)
  'Number.toFixed': { call: (c) => fresh(`${NS}toFixed(${c.e.coerce(c.recv!, T.float, c.node)}, ${c.args.length ? argc(c, 0, T.int) : '0'})`, T.string) },
  'Number.toString': { call: (c) => fresh(`${NS}toString(${c.recv!.c})`, T.string) },
  'Number.toPrecision': { call: (c) => fresh(c.args.length ? `${NS}rt::toPrecision(${c.e.coerce(c.recv!, T.float, c.node)}, ${argc(c, 0, T.int)})` : `${NS}toString(${c.recv!.c})`, T.string) },
  'Number.toExponential': { call: (c) => fresh(`${NS}rt::toExponential(${c.e.coerce(c.recv!, T.float, c.node)}, ${c.args.length ? argc(c, 0, T.int) : '-1'})`, T.string) },
  'Number.valueOf': { call: (c) => c.recv! },
  'NumberConstructor.NaN': constant('__builtin_nanf("")', T.float),
  'NumberConstructor.MIN_SAFE_INTEGER': constant('(-16777216.0f)', T.float),
  'NumberConstructor.isSafeInteger': { call: (c) => fresh(`({ float v_ = ${argc(c, 0, T.float)}; ${NS}rt::isFiniteBits(v_) && ::std::floor(v_) == v_ && ::std::fabs(v_) <= 16777216.0f; })`, T.bool) },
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
  // bit tests: the 3DS builds use -ffast-math, where std::isnan / isfinite fold to false / true
  '.isNaN': { call: (c) => fresh(`${NS}rt::isNaNBits(${argc(c, 0, T.float)})`, T.bool) },
  '.isFinite': { call: (c) => fresh(`${NS}rt::isFiniteBits(${argc(c, 0, T.float)})`, T.bool) },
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
  'String.padStart': { call: (c) => fresh(`${strRecv(c)}.jsPad(${argc(c, 0, T.int)}, ${c.args.length > 1 ? argc(c, 1, T.string) : `${STR_MACRO}(" ")`}, true)`, T.string) },
  'String.padEnd': { call: (c) => fresh(`${strRecv(c)}.jsPad(${argc(c, 0, T.int)}, ${c.args.length > 1 ? argc(c, 1, T.string) : `${STR_MACRO}(" ")`}, false)`, T.string) },
  'String.repeat': { call: (c) => fresh(`${strRecv(c)}.repeat(${argc(c, 0, T.int)})`, T.string) },
  'String.concat': { call: (c) => fresh(`${NS}cat(${strRecv(c)}, ${c.args.map((_, i) => argc(c, i, T.string)).join(', ')})`, T.string) },
  'String.toString': { call: (c) => fresh(strRecv(c), T.string) },
  'String.trimStart': { call: (c) => fresh(`${strRecv(c)}.trimStart()`, T.string) },
  'String.trimLeft': { call: (c) => fresh(`${strRecv(c)}.trimStart()`, T.string) },
  'String.trimEnd': { call: (c) => fresh(`${strRecv(c)}.trimEnd()`, T.string) },
  'String.trimRight': { call: (c) => fresh(`${strRecv(c)}.trimEnd()`, T.string) },
  'String.valueOf': { call: (c) => fresh(strRecv(c), T.string) },
  'String.substr': {
    call: (c) => {
      const len = c.args.length > 1 ? `int32_t k_ = ${argc(c, 1, T.int)}; s_.jsSlice(a_, k_ > 0 ? a_ + k_ : a_);` : 's_.jsSlice(a_);';
      return fresh(`({ ${NS}String s_ = ${strRecv(c)}; int32_t a_ = ${c.args.length ? argc(c, 0, T.int) : '0'}; if (a_ < 0) { a_ += s_.jsLength(); if (a_ < 0) a_ = 0; } ${len} })`, T.string);
    },
  },
  // ICU root order for ASCII (what V8 uses for en-US); locales / options are not supported
  'String.localeCompare': { call: (c) => (nargs(c, 1) ? fresh(`${NS}rt::localeCompare(${strRecv(c)}, ${argc(c, 0, T.string)})`, T.float) : fresh('0', T.error)) },
  'StringConstructor.fromCharCode': { call: (c) => fromCodes(c, 'fromCharCodes') },
  'StringConstructor.fromCodePoint': { call: (c) => fromCodes(c, 'fromCodePoints') },
  'String.split': { call: (c) => fresh(`${NS}rt::split(${strRecv(c)}, ${c.args.length ? argc(c, 0, T.string) : `${NS}String()`})`, T.array(T.string)) },

  // ---------------------------------------------------------------- arrays
  ...arrayEntries('Array'),
  ...arrayEntries('ReadonlyArray'),
  // ---------------------------------------------------------------- Map / Set
  ...mapEntries('Map'),
  ...mapEntries('ReadonlyMap'),
  ...setEntries('Set'),
  ...setEntries('ReadonlySet'),


  // Object: native objects can't be frozen (TypeScript's readonly types already refuse writes)
  'ObjectConstructor.freeze': { call: (c) => (nargs(c, 1) ? arg(c, 0) : fresh('0', T.error)) },
  'ObjectConstructor.seal': { call: (c) => (nargs(c, 1) ? arg(c, 0) : fresh('0', T.error)) },
  'ObjectConstructor.preventExtensions': { call: (c) => (nargs(c, 1) ? arg(c, 0) : fresh('0', T.error)) },
  'ObjectConstructor.is': {
    call: (c) => {
      if (!nargs(c, 2)) return fresh('0', T.error);
      const a = arg(c, 0), b = arg(c, 1);
      if (isNumeric(a.t) && isNumeric(b.t)) return fresh(`${NS}rt::sameValue(${c.e.coerce(a, T.float, c.args[0])}, ${c.e.coerce(b, T.float, c.args[1])})`, T.bool);
      return fresh(`(${a.c} == ${c.e.coerce(b, a.t, c.args[1])})`, T.bool);
    },
  },
  'ArrayConstructor.from': { call: arrayFrom },
  'ArrayConstructor.of': {
    call: (c) => {
      const t = c.e.typeOfNode(c.node, 'Array.of result');
      if (t.k !== 'array') return { c: '0', t: T.error };
      return fresh(c.args.length ? `${cppType(t)}{${c.args.map((_, i) => argc(c, i, t.elem)).join(', ')}}` : `${cppType(t)}::create()`, t);
    },
  },
  ...DATE_API,

  // typed arrays (number arrays natively)
  ...typedArrayEntries(),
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
