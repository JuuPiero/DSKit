/**
 * The C++ type model of the TypeScript → C++ compiler: what a TypeScript type becomes in generated code.
 *
 *   number          → float (int32_t for locals proven integral)
 *   boolean / string → bool / <ns>String
 *   engine math types → value structs (copied on assignment, like C# structs) — named by the engine profile
 *   engine objects / components → handles — named by the engine profile
 *   script classes / plain classes → <ns>Ref<T> (reference counted)
 *   T[] / Map / Set → <ns>Array / Map / Set (reference semantics)
 *   function types → <ns>Function<R(A...)>
 *
 * `<ns>` is the C++ namespace of the consumer's script runtime (`configureRuntime`): every generated
 * name of the runtime is spelled through `NS`.
 */

/** names of value structs / handles / assets: chosen by the engine profile */
export type ValueName = string;
export type HandleName = string;
export type AssetName = string;

/** The script runtime the generated code targets (set by the compiler from its engine profile before compiling). */
export interface RuntimeNames {
  /** C++ namespace with leading / trailing `::` (`::dsk::`) */
  ns: string;
  /** macro wrapping a C string literal into a runtime string (`DSK_STR`) */
  str: string;
  /** class template of events (`<ns>Event<A...>`, TypeScript name for messages) */
  event: string;
  /** members of the runtime's RefObject: the dynamic cast by generated type id, the object of an interface */
  cast: string;
  object: string;
  /** extra identifiers user code must not take (the runtime namespace's name...) */
  reserved: string[];
}

export let NS = '::dsk::';
export let STR_MACRO = 'DSK_STR';
export let EVENT_CLASS = 'Event';
export let CAST = 'dskCast_';
export let OBJECT_MEMBER = 'dskObject_';

export function configureRuntime(r: RuntimeNames): void {
  NS = r.ns;
  STR_MACRO = r.str;
  EVENT_CLASS = r.event;
  CAST = r.cast;
  OBJECT_MEMBER = r.object;
  for (const n of r.reserved) CPP_RESERVED.add(n);
}

export interface ClassRef {
  /** fully qualified C++ name (::game::Rotator) */
  cpp: string;
  name: string;
  isScript: boolean;
  /** opaque: the compiler's class info */
  info: unknown;
}
export interface EnumRef {
  cpp: string; // the enum value type (::game::m_x::State::Value)
  name: string;
  isString: boolean;
  members: Map<string, number | string>;
}

export type CType =
  | { k: 'void' }
  | { k: 'float' }
  | { k: 'int' }
  | { k: 'bool' }
  | { k: 'string' }
  /** a std::string returned by the engine (name, tag): converted to <ns>String on demand */
  | { k: 'stdstr' }
  /** a C string literal not yet wrapped (string literals passed to engine `const char*` params) */
  | { k: 'null' }
  | { k: 'value'; name: ValueName }
  | { k: 'handle'; name: HandleName; /** AnyHandle: the component handles of a union (MeshRenderer | SpriteRenderer), tag = index */ members?: HandleName[] }
  | { k: 'asset'; name: AssetName }
  /** a class; generic classes: their C++ type arguments */
  | { k: 'class'; cls: ClassRef; targs?: CType[] }
  /** an interface (abstract C++ class, held through <ns>IRef) */
  | { k: 'iface'; iface: ClassRef; targs?: CType[] }
  /** a type parameter of a generic class / function (a C++ template parameter) */
  | { k: 'tparam'; name: string }
  /** an event object: Event<[A, B]> (<ns>Event<A, B>, reference counted; class name from configureRuntime) */
  | { k: 'event'; args: CType[] }
  | { k: 'enum'; e: EnumRef }
  | { k: 'array'; elem: CType }
  | { k: 'map'; key: CType; val: CType }
  | { k: 'set'; elem: CType }
  /** `unknown` / `any`: a dynamic JSON value (<ns>Json: JSON.parse, JSON assets) */
  | { k: 'json' }
  /** `number | null`, `Vector3 | null`...: a value that may be absent (<ns>Opt<T>) */
  | { k: 'opt'; inner: CType }
  | { k: 'numUnion'; object: CType }
  | { k: 'func'; params: CType[]; ret: CType }
  | { k: 'generator' }
  | { k: 'coroutine' }
  | { k: 'asyncop' }
  | { k: 'task'; ret?: CType }
  | { k: 'wait' }
  | { k: 'awaitop' }
  /** a class used as a value (getComponent(SpriteRenderer)): not a runtime value */
  | { k: 'typeref'; target: CType }
  /** engine `Scene` objects: only `.name` / `.buildIndex` are supported */
  | { k: 'scene' }
  | { k: 'error' };

export const T = {
  void: { k: 'void' } as CType,
  float: { k: 'float' } as CType,
  int: { k: 'int' } as CType,
  bool: { k: 'bool' } as CType,
  string: { k: 'string' } as CType,
  stdstr: { k: 'stdstr' } as CType,
  null: { k: 'null' } as CType,
  error: { k: 'error' } as CType,
  generator: { k: 'generator' } as CType,
  coroutine: { k: 'coroutine' } as CType,
  asyncop: { k: 'asyncop' } as CType,
  task: { k: 'task' } as CType,
  wait: { k: 'wait' } as CType,
  awaitop: { k: 'awaitop' } as CType,
  scene: { k: 'scene' } as CType,
  value: (name: ValueName): CType => ({ k: 'value', name }),
  handle: (name: HandleName): CType => ({ k: 'handle', name }),
  asset: (name: AssetName): CType => ({ k: 'asset', name }),
  array: (elem: CType): CType => ({ k: 'array', elem }),
  opt: (inner: CType): CType => ({ k: 'opt', inner }),
  json: { k: 'json' } as CType,
};

export const isNumeric = (t: CType) => t.k === 'float' || t.k === 'int';
export const isStringy = (t: CType) => t.k === 'string' || t.k === 'stdstr';
/** types with a null value (`= null`, `=== null`, truthiness = not null) */
export const isNullable = (t: CType) =>
  t.k === 'string' || t.k === 'handle' || t.k === 'class' || t.k === 'iface' || t.k === 'event' || t.k === 'tparam' || t.k === 'array' || t.k === 'map' || t.k === 'set' || t.k === 'func' ||
  t.k === 'generator' || t.k === 'coroutine' || t.k === 'asyncop' || t.k === 'task' || t.k === 'asset' || t.k === 'scene' || t.k === 'null' || t.k === 'opt' || t.k === 'json' || t.k === 'numUnion';

export function sameType(a: CType, b: CType): boolean {
  if (a.k !== b.k) return false;
  switch (a.k) {
    case 'value': return a.name === (b as typeof a).name;
    case 'handle': return a.name === (b as typeof a).name && (a.members ?? []).join('|') === ((b as typeof a).members ?? []).join('|');
    case 'asset': return a.name === (b as typeof a).name;
    case 'class': {
      const o = b as typeof a;
      return a.cls.cpp === o.cls.cpp && (a.targs ?? []).length === (o.targs ?? []).length && (a.targs ?? []).every((x, i) => sameType(x, o.targs![i]));
    }
    case 'iface': {
      const o = b as typeof a;
      return a.iface.cpp === o.iface.cpp && (a.targs ?? []).length === (o.targs ?? []).length && (a.targs ?? []).every((x, i) => sameType(x, o.targs![i]));
    }
    case 'tparam': return a.name === (b as typeof a).name;
    case 'event': {
      const o = b as typeof a;
      return a.args.length === o.args.length && a.args.every((x, i) => sameType(x, o.args[i]));
    }
    case 'enum': return a.e.cpp === (b as typeof a).e.cpp;
    case 'array': return sameType(a.elem, (b as typeof a).elem);
    case 'set': return sameType(a.elem, (b as typeof a).elem);
    case 'opt': return sameType(a.inner, (b as typeof a).inner);
    case 'numUnion': return sameType(a.object, (b as typeof a).object);
    case 'map': return sameType(a.key, (b as typeof a).key) && sameType(a.val, (b as typeof a).val);
    case 'func': {
      const o = b as typeof a;
      return a.params.length === o.params.length && a.params.every((p, i) => sameType(p, o.params[i])) && sameType(a.ret, o.ret);
    }
    default: return true;
  }
}

/** C++ spelling of a type. */
export function cppType(t: CType): string {
  switch (t.k) {
    case 'void': return 'void';
    case 'float': return 'float';
    case 'int': return 'int32_t';
    case 'bool': return 'bool';
    case 'string': return `${NS}String`;
    case 'stdstr': return `${NS}String`;
    case 'null': return 'std::nullptr_t';
    case 'value': return `${NS}${t.name}`;
    case 'handle': return `${NS}${t.name}`;
    case 'asset': return `${NS}${t.name}*`;
    case 'class': return `${NS}Ref<${classCpp(t.cls.cpp, t.targs)}>`;
    case 'iface': return `${NS}IRef<${classCpp(t.iface.cpp, t.targs)}>`;
    case 'tparam': return t.name;
    case 'event': return `${NS}Ref<${NS}${EVENT_CLASS}<${t.args.map(cppType).join(', ')}>>`;
    case 'enum': return t.e.isString ? `${NS}String` : t.e.cpp;
    case 'array': return `${NS}Array<${cppType(t.elem)}>`;
    case 'map': return `${NS}Map<${cppType(t.key)}, ${cppType(t.val)}>`;
    case 'set': return `${NS}Set<${cppType(t.elem)}>`;
    case 'opt': return `${NS}Opt<${cppType(t.inner)}>`;
    case 'numUnion': return `${NS}NumberUnion<${cppType(t.object)}>`;
    case 'json': return `${NS}Json`;
    case 'func': return `${NS}Function<${cppType(t.ret)}(${t.params.map(cppType).join(', ')})>`;
    case 'generator': return `${NS}Generator`;
    case 'coroutine': return `${NS}Ref<${NS}Coroutine>`;
    case 'asyncop': return `${NS}Ref<${NS}AsyncOperation>`;
    case 'task': return t.ret ? `${NS}Ref<${NS}AsyncFrameT<${cppType(t.ret)}>>` : `${NS}Task`;
    case 'wait': return `${NS}Wait`;
    case 'awaitop': return `${NS}AwaitOp`;
    case 'scene': return `${NS}Scene*`;
    case 'typeref': return 'void';
    case 'error': return 'int';
  }
}

/** A class name with its template arguments (generic classes). */
export function classCpp(cpp: string, targs?: CType[]): string {
  return targs?.length ? `${cpp}<${targs.map(cppType).join(', ')}>` : cpp;
}

/** Parameter spelling: big values by const reference. */
export function cppParamType(t: CType): string {
  switch (t.k) {
    case 'float': case 'int': case 'bool': case 'enum': case 'asset': case 'handle': case 'scene':
      return cppType(t);
    default:
      return `const ${cppType(t)}&`;
  }
}

/** Human-readable name for messages. */
export function describe(t: CType): string {
  switch (t.k) {
    case 'value': case 'asset': return t.name;
    case 'handle': return t.members ? t.members.join(' | ') : t.name;
    case 'class': return t.targs?.length ? `${t.cls.name}<${t.targs.map(describe).join(', ')}>` : t.cls.name;
    case 'iface': return t.targs?.length ? `${t.iface.name}<${t.targs.map(describe).join(', ')}>` : t.iface.name;
    case 'tparam': return t.name;
    case 'event': return `${EVENT_CLASS}<[${t.args.map(describe).join(', ')}]>`;
    case 'enum': return t.e.name;
    case 'array': return `${describe(t.elem)}[]`;
    case 'map': return `Map<${describe(t.key)}, ${describe(t.val)}>`;
    case 'set': return `Set<${describe(t.elem)}>`;
    case 'opt': return `${describe(t.inner)} | null`;
    case 'numUnion': return `${describe(t.object)} | number`;
    case 'json': return 'unknown (a JSON value)';
    case 'func': return `(${t.params.map(describe).join(', ')}) => ${describe(t.ret)}`;
    case 'int': return 'number (int)';
    case 'float': return 'number';
    case 'stdstr': return 'string';
    default: return t.k;
  }
}

/** Default (zero) value expression of a type. */
export function zeroValue(t: CType): string {
  switch (t.k) {
    case 'float': return '0.0f';
    case 'int': return '0';
    case 'bool': return 'false';
    case 'asset': case 'scene': return 'nullptr';
    case 'enum': return t.e.isString ? `${NS}String()` : `(${t.e.cpp})0`;
    default: {
      // pointer types (engine objects held by pointer): `X*()` is not an expression
      const c = cppType(t);
      return c.endsWith('*') ? 'nullptr' : `${c}()`;
    }
  }
}

/** C++ reserved words and names of the runtime's base classes that user members must not shadow. */
export const CPP_RESERVED = new Set([
  'alignas', 'alignof', 'and', 'and_eq', 'asm', 'auto', 'bitand', 'bitor', 'bool', 'break', 'case', 'catch', 'char', 'char16_t', 'char32_t',
  'class', 'compl', 'const', 'constexpr', 'const_cast', 'continue', 'decltype', 'default', 'delete', 'do', 'double', 'dynamic_cast', 'else',
  'enum', 'explicit', 'export', 'extern', 'false', 'float', 'for', 'friend', 'goto', 'if', 'inline', 'int', 'long', 'mutable', 'namespace',
  'new', 'noexcept', 'not', 'not_eq', 'nullptr', 'operator', 'or', 'or_eq', 'private', 'protected', 'public', 'register', 'reinterpret_cast',
  'return', 'short', 'signed', 'sizeof', 'static', 'static_assert', 'static_cast', 'struct', 'switch', 'template', 'this', 'thread_local',
  'throw', 'true', 'try', 'typedef', 'typeid', 'typename', 'union', 'unsigned', 'using', 'virtual', 'void', 'volatile', 'wchar_t', 'while',
  'xor', 'xor_eq', 'override', 'final', 'NULL', 'EOF', 'int8_t', 'int16_t', 'int32_t', 'int64_t', 'uint8_t', 'uint16_t', 'uint32_t',
  'uint64_t', 'size_t', 'std', 'game', 'main', 'errno', 'assert', 'min', 'max', 'abs', 'sin', 'cos', 'sqrt', 'floor', 'ceil', 'round',
  // members of the runtime's base classes (RefObject, components, GeneratorFrame, AsyncFrame)
  'retain', 'release', 'refCount', 'refDead', 'typeId', 'typeName', 'isDestroyed', 'staticTypeId', 'deserialize', 'step', 'done',
  'self', 'out_', 'resume_', 'await_', 'done_', 'entity_', 'typeId_', 'state_', 'enabled_', 'loopSlot_', 'f_', 'v_',
]);

export function cppIdent(name: string): string {
  let n = name.replace(/\$/g, '_S_');
  if (/^_[A-Z_]/.test(n) || n.includes('__')) n = 'u' + n;
  if (CPP_RESERVED.has(n)) n = n + '_';
  return n;
}
