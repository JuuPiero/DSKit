/**
 * Ahead-of-time compiler from an engine project's TypeScript scripts to C++ (the IL2CPP of the 3DS
 * build targets). Engine-independent: everything an engine decides — its API table, the types its
 * classes map to, the script base classes and lifecycle messages, the runtime's C++ namespace — comes
 * from an `EngineProfile` and the overridable hooks of a subclass (PiaEngine: com.pia.3ds
 * Build/pia2cpp/compiler.ts `Pia2Cpp`).
 *
 * Input: the project's script modules, type-checked with the TypeScript compiler API (full type
 * information; the engine's modules resolved to its sources through `EngineProfile.paths`). Output:
 * one header + one source file targeting the engine's native runtime. Every script class the scenes
 * use (and what it references, transitively: other classes, enums, module functions / constants) is
 * compiled; script classes register under their export name (= the component type name in scenes).
 *
 * Anything outside the supported subset is a diagnostic with file:line:column — never a silent
 * miscompile.
 */
import { transformRecords } from './records';
import { configureLowering, LOWERING, lowerAwaits, lowerObjectDefaults, lowerDestructuring, lowerMethodObjects, lowerModuleObjects, lowerShapes, shapesFileOf } from './lower';
import { type NativeMethod, nativeField, nativeIndex, nativeMethods } from './native';
import type * as TS from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { Out, cString, floatLit, intLit, isInt32, strLit, stringHash } from './out';
import {
  type ClassRef, type CType, type EnumRef, type HandleName, type RuntimeNames, type ValueName, NS, STR_MACRO, CAST, OBJECT_MEMBER, configureRuntime,
  T, classCpp, cppIdent, cppParamType, cppType, describe, isNullable, isNumeric, isStringy, sameType, zeroValue,
} from './types';

export interface Diagnostic {
  file: string;
  line: number;
  col: number;
  message: string;
}

/** Comparable absolute path (Windows: lower case — paths there are case-insensitive). */
export const normPath = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

export interface CompileOptions {
  ts: typeof TS;
  projectRoot: string;
  engineRoot: string;
  /** script modules (absolute paths) where script classes are looked for */
  files: string[];
  /** script classes to compile (export names); null / undefined = every exported script class of `files` */
  classes?: Iterable<string> | null;
  /** classes implemented by hand-written native code: name → its header (for generated code referencing it) or null */
  overrides?: Map<string, string | null>;
  /** emit field dumps (tests) */
  dump?: boolean;
  /** Development Build (EngineProfile.buildConstants reads it) */
  development?: boolean;
  headerName?: string;
  /** texts used instead of files on disk (absolute path → source): generated variants of project modules, virtual modules */
  sources?: Map<string, string>;
}

export interface CompileResult {
  headerName: string;
  header: string;
  source: string;
  /** generated script + behaviour classes (registered) */
  classes: string[];
  /** script classes left to native overrides */
  overridden: string[];
  /** compiled modules (project-relative) */
  modules: string[];
  errors: Diagnostic[];
  warnings: Diagnostic[];
  /** a script uses throw / try: the game must be built with -fexceptions */
  usesExceptions: boolean;
  /** a script uses regular expressions: the game links the runtime's regex engine */
  usesRegExp: boolean;
  /** a regex literal / constant pattern uses p{...}: the Unicode property tables are linked too */
  usesRegExpProperties: boolean;
  ms: number;
}

// ------------------------------------------------------------------ expressions

export interface Expr {
  c: string;
  t: CType;
  /** numeric literal value (int / float contexts decide the spelling) */
  lit?: number;
  /** string literal text */
  str?: string;
  /** a new value (not a reference to a variable / field): value types may be mutated freely */
  fresh?: boolean;
  /** pieces of a <ns>cat(...) call being built (string concatenation chains) */
  cat?: string[];
}

// ------------------------------------------------------------------ engine API table

export interface ApiCtx<C extends TsCppCompiler = TsCppCompiler> {
  e: C;
  node: TS.Node;
  recv: Expr | null;
  recvNode: TS.Expression | null;
  args: readonly TS.Expression[];
}

/** How one engine / lib member compiles (key `Owner.member`, `.fn` for free functions): EngineProfile.api. */
export interface ApiEntry<C extends TsCppCompiler = TsCppCompiler> {
  get?(c: ApiCtx<C>): Expr;
  set?(c: ApiCtx<C>, value: Expr): string;
  call?(c: ApiCtx<C>, expected?: CType): Expr;
  /** the getter returns the engine's own object (TS): `x.color.a = 1` changes it → get / modify / set */
  live?: boolean;
  /** the setter keeps the object it is given (TS): mutating the source afterwards would change it */
  storesRef?: boolean;
}

// ------------------------------------------------------------------ engine profile

/** An engine math value struct (copied on assignment, members assignable). */
export interface ValueTypeInfo {
  /** members by index (v[0], v['x']) */
  components?: string[];
  /** not usable as a class value (`X.zero`, `new X()` go through the API table only) */
  noTypeRef?: boolean;
  /** members can't be assigned in place (`v.x = 1`) / it is no C++ enum parameter candidate */
  noFields?: boolean;
  /** not written by test field dumps */
  noDump?: boolean;
  /** converts from / to JSON values (rt::fromJson / toJson) */
  json?: boolean;
  /** a field default the engine's serializer infers (fields without a decorator: EngineProfile.serializeUndecorated) */
  inferable?: boolean;
  /** `X | number` is a NumberUnion */
  numUnion?: boolean;
  /** a field animation curves may drive: kind of the reflection table + the components written */
  reflect?: { kind: number; components: string[] };
}

export interface EngineProfile {
  /** messages: the tool's name ('pia2cpp'), the engine's ('Pia'), the native runtime's ('PiaNative') */
  tool: string;
  engineName: string;
  nativeName: string;
  runtime: RuntimeNames;
  lowering: Partial<typeof LOWERING>;
  /** module specifier → files of the type-checked program (the engine's modules → their sources) */
  paths: Record<string, string[]>;
  /** a (normalized: normPath) file whose declarations are engine API */
  isEngineFile(file: string): boolean;
  api: Record<string, ApiEntry>;
  /** native headers indexed for the automatic API mapping: `<include>/<top>.h` + `<include>/<top>/*.h` */
  nativeInclude: string | null;
  nativeTop: string;
  /** engine classes script components extend (directly or through project classes) */
  scriptBases: string[];
  /** the C++ class every script derives from (registry, reflection and dump function pointers take it) */
  scriptRoot: string;
  /** engine base of behaviours created by name from engine data (Pia: StateMachineBehaviour); null = none */
  behaviourBase: string | null;
  /**
   * engine bases of plain (non-component) classes the engine creates itself (Pia: com.pia.entities' SystemBase):
   * name → the C++ base class; `auto` = every exported subclass in the project's files is compiled (the engine
   * finds them through their registration: nothing in the project names them). The class's extra members and
   * registration statement come from engineBaseMembers / engineBaseRegistration.
   */
  engineBases?: Record<string, { cpp: string; auto?: boolean }>;
  /** engine bases whose subclasses are read like serializable data (Pia: ScriptableObject) */
  serializableBases: string[];
  /** decorator names: class read from data, field metadata, field never serialized */
  decorators: { serializable: string[]; field: string[]; nonSerialized: string[] };
  /** fields without a decorator are serialized when the engine can infer their type from the default */
  serializeUndecorated: boolean;
  /** handle types whose script fields are read even without a decorator (fields the runtime binds by name) */
  serializeHandles?: string[];
  /** script macros of the class declaration / registration (`<script>(Name)`, `<scriptBase>(Name, Base)`, `<register>(Name)`) */
  /**
   * `engineScriptBase`: a script deriving an engine script base other than scriptRoot (Pia: com.pia.injector's
   * LifetimeScope) is declared with `<scriptBase>(Name, <ns>Base)` and its deserialize() reads the base's fields first
   */
  /**
   * moduleInit: a macro registering `moduleInit_` (the module's top-level statements, e.g. `Registry.configure(...)`)
   * with the runtime, which runs them once before the first scene; without it top-level statements are not compiled
   */
  macros: { script: string; scriptBase: string; register: string; engineScriptBase?: boolean; moduleInit?: string };
  /**
   * lifecycle messages (no parameters) and messages with arguments (name → the C++ type of its argument, or of each
   * argument in order; runtime classes are passed by const reference)
   */
  lifecycle: string[];
  messageArgs: Record<string, string | string[]>;
  /**
   * messages whose signature depends on the script base a class derives (engine base name → messages): they replace
   * `messageArgs` entries of the same name for those classes (UE: an actor's Tick(DeltaSeconds) vs a widget's
   * Tick(MyGeometry, InDeltaTime))
   */
  classMessageArgs?: Record<string, Record<string, string | string[]>>;
  /**
   * messages whose script-base implementation does work (UE's UUserWidget::NativeTick fires the Tick event): `super.x()`
   * reaching the engine base calls it instead of compiling to nothing; per engine script base: base name → messages
   */
  lifecycleSuperCalls?: string[] | Record<string, string[]>;
  /** where scripts initialize themselves, for messages ('awake / start') */
  initMethods: string;
  /** script methods only the editor calls (not compiled) / messages the native runtime never sends (warned) */
  editorOnlyMethods: string[];
  neverCalled: string[];
  /** engine enums with a native counterpart (others: their values as numbers / strings) */
  enums: Record<string, CType>;
  /** math value structs */
  values: Record<string, ValueTypeInfo>;
  /** plain struct values: member → float / bool (assignable members) */
  valueMembers: Record<string, Record<string, 'float' | 'bool'>>;
  /** members of value structs that are other values (read-only access) */
  valueVectorMembers: Record<string, Record<string, string>>;
  /** methods of values that modify them in place: by-reference parameters / writes of the variable */
  inPlaceMethods: string[];
  writeMethods: string[];
  /** engine classes standing for reference strings: name → 'string', or the handle wrapping the string (constructible from it, `.reference()`) */
  stringClasses: Record<string, 'string' | HandleName>;
  /** handles that are no components (never part of a component union) */
  nonComponentHandles: string[];
  /** values whose `| null` is the value itself (an empty value natively) */
  nullAsEmptyValues: string[];
  /** engine classes whose members compile to nothing (editor-only drawing) */
  noopClasses: string[];
  /** owners an API member is looked up in for receivers typed 'any' (by C++ type) */
  apiOwners(t: CType): string[];
  /** engine constants folded at compile time (dead branches skipped) */
  buildConstants: Record<string, boolean>;
  /** constructors whose function argument reads the live coroutine frame (Pia: WaitUntil / WaitWhile) */
  liveFramePredicates: string[];
  /** #include lines of the generated header (after `#pragma once`) and the banner of both files */
  includes: string[];
  banner: string;
  /** test field dumps: the entry struct and table names (linked by the runtime's test harness) */
  dumpNames: { entry: string; table: string };
  /** error message for `new Script()` */
  newScriptMessage(name: string): string;
}

/** EngineProfile.messageArgs types passed by value (C++ built-ins, not runtime classes) */
const PRIMITIVE_MESSAGE_ARGS = new Set(['float', 'double', 'int32_t', 'bool']);
/** JS error classes (lib): thrown as <ns>ErrorObject */
const ERROR_TYPES = new Set(['Error', 'RangeError', 'TypeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError']);
/** JavaScript's byte types: native handles of the script runtime */
const LIB_HANDLES = ['ArrayBuffer', 'DataView', 'Uint8Array', 'TextDecoder', 'TextEncoder', 'Date'];

export interface ModuleInfo {
  sf: TS.SourceFile;
  rel: string;
  /** C++ namespace of the module's private declarations (::game::m_Scripts_Foo) */
  ns: string;
  nsName: string;
}

export interface FieldInfo {
  name: string;
  cpp: string;
  t: CType;
  init?: TS.Expression;
  isStatic: boolean;
  serialized: boolean;
  node: TS.Node;
  paramProp?: boolean;
  /** field decorator options naming the enum's options (strings) */
  enumNames?: string[];
}

export interface ParamInfo {
  name: string;
  cpp: string;
  t: CType;
  init?: TS.Expression;
  node: TS.ParameterDeclaration;
  sym?: TS.Symbol;
  /** `...xs: T[]` (methods / functions): the call site packs the trailing arguments into an array */
  rest?: boolean;
  /**
   * a math value (Vector3, Color...) the function modifies in place (`out.set(...)`, `out.x = 1`): passed by
   * reference (`T&`), so the caller's variable / field changes like the shared object in TypeScript
   */
  byRef?: boolean;
}

export interface MethodInfo {
  name: string;
  cpp: string;
  /** generic methods / functions: template parameter names */
  tparams?: string[];
  node: TS.MethodDeclaration | TS.FunctionDeclaration;
  isStatic: boolean;
  params: ParamInfo[];
  ret: CType;
  kind: 'normal' | 'gen' | 'async';
  virtual: boolean;
  override: boolean;
  lifecycle: boolean;
  /** the message's argument types (EngineProfile.messageArgs / classMessageArgs) when it takes arguments */
  messageArg?: string | string[];
  /** `abstract m(): T;`: a pure virtual member (no body) */
  abstract?: boolean;
}

export interface AccessorInfo {
  name: string;
  cpp: string;
  setCpp: string;
  getter?: TS.GetAccessorDeclaration;
  setter?: TS.SetAccessorDeclaration;
  t: CType;
  isStatic: boolean;
  virtual: boolean;
  override: boolean;
}

export interface ClassInfo {
  kind: 'class';
  node: TS.ClassDeclaration;
  name: string;
  cpp: string;
  module: ModuleInfo;
  isScript: boolean;
  /** extends EngineProfile.behaviourBase (directly or through project classes): created by name from engine data */
  isBehaviour?: boolean;
  /** extends one of EngineProfile.engineBases (directly or through project classes): its name */
  engineBase?: string;
  base: ClassInfo | null;
  serializable: boolean;
  /** implemented by hand-written native code: its header (or null) */
  native?: { header: string | null };
  fields: FieldInfo[];
  statics: FieldInfo[];
  methods: MethodInfo[];
  accessors: AccessorInfo[];
  ctor: TS.ConstructorDeclaration | null;
  ctorParams: ParamInfo[];
  ref: ClassRef;
  analyzed: boolean;
  subclasses: ClassInfo[];
  /** extends the JS Error class: derives <runtime>::ErrorObject (throwable) */
  isError: boolean;
  /** generated type id (casts / instanceof through the runtime's cast member, RuntimeNames.cast) */
  id: number;
  /** interfaces of `implements` (with their C++ type) */
  ifaces: { info: IfaceInfo; t: CType }[];
  /** generic classes: template parameter names */
  tparams: string[];
}

export interface EnumInfo {
  kind: 'enum';
  node: TS.EnumDeclaration;
  name: string;
  module: ModuleInfo;
  ref: EnumRef;
  struct: string;
}

export interface FuncInfo {
  kind: 'func';
  node: TS.FunctionDeclaration;
  name: string;
  cpp: string;
  module: ModuleInfo;
  m?: MethodInfo;
}

export interface VarInfo {
  kind: 'var';
  node: TS.VariableDeclaration;
  name: string;
  cpp: string;
  module: ModuleInfo;
  t: CType;
  isConst: boolean;
}

/** A member of an interface: a method, or a property (virtual getter / setter). */
export interface IfaceMember {
  kind: 'method' | 'prop';
  name: string;
  cpp: string;
  params: ParamInfo[];
  ret: CType;
  readonly: boolean;
  node: TS.Node;
}

export interface IfaceInfo {
  kind: 'iface';
  node: TS.InterfaceDeclaration;
  name: string;
  cpp: string;
  module: ModuleInfo;
  bases: { info: IfaceInfo; t: CType }[];
  members: IfaceMember[];
  tparams: string[];
  ref: ClassRef;
  id: number;
  analyzed: boolean;
}

export type DeclInfo = ClassInfo | EnumInfo | FuncInfo | VarInfo | IfaceInfo;

export interface LocalInfo {
  cpp: string;
  t: CType;
  isParam: boolean;
  /** value-type local initialized from a variable / field (TS would share the object) */
  aliased: boolean;
  /** stored somewhere by reference (TS) at this source position */
  escapedAt: number;
  fn: FnCtx;
  /** captured by a closure and reassigned: the C++ name of its `std::shared_ptr` box (`cpp` = `(*box)`) */
  box?: string;
}

export interface FnCtx {
  kind: 'method' | 'func' | 'ctor' | 'lambda' | 'gen' | 'async' | 'init';
  cls: ClassInfo | null;
  isStatic: boolean;
  self: string;
  ret: CType;
  locals: Map<TS.Symbol, LocalInfo>;
  names: Set<string>;
  ints: Set<TS.Symbol>;
  written: Set<TS.Symbol>;
  /** locals / parameters captured by a closure AND reassigned somewhere: shared boxes (JS closures share variables) */
  boxed: Set<TS.Symbol>;
  /** generator / async frames: hoisted locals (member declarations) */
  hoisted: string[] | null;
  outer: FnCtx | null;
  labels: { name: string | null; brk: string | null; cont: string | null; loop: boolean }[];
  owner: TS.Node;
  /** closures inside generator / async frames: frame locals copied in (by value) */
  frameCaptures?: Set<string>;
  /** a WaitUntil / WaitWhile predicate: reads the live frame (it only runs while the frame waits) */
  frameByRef?: boolean;
}

// ------------------------------------------------------------------ the compiler

export class TsCppCompiler {
  readonly ts: typeof TS;
  readonly program: TS.Program;
  readonly checker: TS.TypeChecker;
  readonly errors: Diagnostic[] = [];
  readonly warnings: Diagnostic[] = [];
  readonly profile: EngineProfile;
  protected readonly projectRoot: string;
  /** JS errors (lib Error classes and project classes extending them) */
  readonly errorT: CType;
  protected readonly lifecycleSet: Set<string>;
  /** EngineProfile.values by name */
  readonly valueTypes: Map<string, ValueTypeInfo>;
  protected readonly modules = new Map<TS.SourceFile, ModuleInfo>();
  protected readonly infos = new Map<TS.Node, DeclInfo>();
  protected readonly queue: DeclInfo[] = [];
  protected readonly emitted = new Set<DeclInfo>();
  protected readonly natives = new Map<string, string | null>();
  protected readonly nativeUsed = new Set<string>();
  protected tmpN = 0;
  protected labelN = 0;
  fn!: FnCtx;
  protected readonly dump: boolean;
  // output pieces
  protected readonly classDefs = new Map<ClassInfo, () => string>();
  protected readonly enumDefs: { e: EnumInfo; text: string }[] = [];
  protected readonly protos: { m: ModuleInfo; text: string; early?: boolean }[] = [];
  protected readonly varDefs: string[] = [];
  protected readonly frameDefs: string[] = [];
  protected readonly methodDefs: string[] = [];
  protected readonly staticDefs: string[] = [];
  protected readonly registers: string[] = [];
  protected readonly dumpers: string[] = [];
  /** throw / try seen in compiled code */
  usesExceptions = false;
  usesRegExp = false;
  usesRegExpProperties = false;
  /** type ids of generated classes / interfaces (RuntimeNames.cast) */
  protected nextTypeId = 1000;

  constructor(readonly opts: CompileOptions, profile: EngineProfile) {
    const ts = (this.ts = opts.ts);
    this.profile = profile;
    // the runtime's names are module state of types.ts / out.ts / lower.ts: one compilation at a time
    configureRuntime(profile.runtime);
    configureLowering(profile.lowering);
    this.errorT = { k: 'class', cls: { cpp: `${NS}ErrorObject`, name: 'Error', isScript: false, info: null } };
    this.lifecycleSet = new Set([...profile.lifecycle, ...Object.keys(profile.messageArgs)]);
    this.valueTypes = new Map(Object.entries(profile.values));
    this.projectRoot = path.resolve(opts.projectRoot);
    this.dump = !!opts.dump;
    for (const [k, v] of opts.overrides ?? []) this.natives.set(k, v);
    const options: TS.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      experimentalDecorators: true,
      useDefineForClassFields: true,
      resolveJsonModule: true,
      lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
      types: [],
      paths: profile.paths,
    };
    // TypeScript's lib folder: next to the loaded typescript module, else the engine's (bundled tests)
    let libDir = path.dirname(ts.getDefaultLibFilePath(options));
    if (!ts.sys.fileExists(path.join(libDir, 'lib.es5.d.ts'))) libDir = path.join(opts.engineRoot, 'node_modules', 'typescript', 'lib');
    const host = ts.createCompilerHost(options);
    host.getDefaultLibLocation = () => libDir;
    host.getDefaultLibFileName = (o) => path.join(libDir, ts.getDefaultLibFileName(o));
    const roots = opts.files.map((f) => path.resolve(f));
    // source lowering (lower.ts: module objects → static classes, anonymous object types → shape interfaces;
    // records.ts: object literals of record interfaces / type aliases → classes), each pass followed by the
    // program again over the rewritten texts
    const key = (f: string) => path.resolve(f).split(path.sep).join('/').toLowerCase();
    const texts = new Map<string, string>();
    for (const [file, text] of opts.sources ?? []) texts.set(key(file), text);
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (fileName, lang, onError, create) => {
      const text = texts.get(key(fileName));
      return text !== undefined ? ts.createSourceFile(fileName, text, lang, true) : getSourceFile(fileName, lang, onError, create);
    };
    const fileExists = host.fileExists.bind(host);
    host.fileExists = (fileName) => texts.has(key(fileName)) || fileExists(fileName);
    const readFile = host.readFile.bind(host);
    host.readFile = (fileName) => texts.get(key(fileName)) ?? readFile(fileName);
    let prog = ts.createProgram(roots, options, host);
    const projectFiles = new Set(opts.files.map(key));
    const inProject = () => new Set(prog.getSourceFiles().filter((sf) => projectFiles.has(key(sf.fileName))).map((sf) => sf.fileName));
    const pass = (rewritten: Map<string, string>) => {
      if (!rewritten.size) return;
      for (const [file, text] of rewritten) texts.set(key(file), text);
      prog = ts.createProgram(roots, options, host, prog);
    };
    pass(lowerDestructuring(ts, prog, inProject()));
    // object destructuring with defaults / ...rest (nested patterns: next round)
    for (let round = 0; round < 4; round++) {
      const r = lowerObjectDefaults(ts, prog, inProject());
      if (!r.size) break;
      pass(r);
    }
    // awaits inside expressions: one statement level per round (nested statements of a rewritten one next round)
    for (let round = 0; round < 8; round++) {
      const r = lowerAwaits(ts, prog, inProject());
      if (!r.size) break;
      pass(r);
    }
    pass(lowerModuleObjects(ts, prog, inProject()));
    pass(lowerMethodObjects(ts, prog, inProject()));
    const shapesFile = shapesFileOf(this.projectRoot);
    const lowered = lowerShapes(ts, prog, inProject(), shapesFile);
    if (lowered.shapes) {
      texts.set(key(shapesFile), lowered.shapes);
      roots.push(shapesFile);
      projectFiles.add(key(shapesFile));
      lowered.texts.set(shapesFile, lowered.shapes);
    }
    pass(lowered.texts);
    pass(transformRecords(ts, prog, inProject()));
    // debugging the lowering: PIA2CPP_DUMP_LOWERED=<dir> writes every rewritten file there
    const dump = process.env.PIA2CPP_DUMP_LOWERED;
    if (dump) {
      fs.mkdirSync(dump, { recursive: true });
      for (const [file, text] of texts) fs.writeFileSync(path.join(dump, file.replace(/[:/\\]+/g, '_')), text);
    }
    this.program = prog;
    this.checker = this.program.getTypeChecker();
  }

  // ---------------------------------------------------------------- diagnostics

  protected pos(node: TS.Node): { file: string; line: number; col: number } {
    const sf = node.getSourceFile();
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return { file: path.relative(this.projectRoot, sf.fileName).split(path.sep).join('/'), line: line + 1, col: character + 1 };
  }
  error(node: TS.Node, message: string): Expr {
    const p = this.pos(node);
    if (!this.errors.some((e) => e.file === p.file && e.line === p.line && e.col === p.col && e.message === message)) this.errors.push({ ...p, message });
    return { c: '0', t: T.error };
  }

  warn(node: TS.Node, message: string): void {
    const p = this.pos(node);
    if (!this.warnings.some((e) => e.file === p.file && e.line === p.line && e.message === message)) this.warnings.push({ ...p, message });
  }

  // ---------------------------------------------------------------- entry

  run(): CompileResult {
    const t0 = Date.now();
    const ts = this.ts;
    const wanted = this.opts.classes ? new Set(this.opts.classes) : null;
    const found = new Map<string, TS.ClassDeclaration>();
    for (const f of this.opts.files) {
      const sf = this.program.getSourceFile(path.resolve(f));
      if (!sf) continue;
      for (const st of sf.statements) {
        if (ts.isClassDeclaration(st) && st.name && this.isExported(st)) found.set(st.name.text, st);
      }
    }
    const overridden: string[] = [];
    const names = wanted ? [...wanted] : [...found.keys()].filter((n) => this.isScriptClass(found.get(n)!));
    for (const name of names) {
      if (this.natives.has(name)) {
        overridden.push(name);
        continue;
      }
      const decl = found.get(name);
      if (!decl) {
        this.errors.push({ file: '(scenes)', line: 0, col: 0, message: `script class '${name}' is used by a scene but no exported TypeScript class has that name` });
        continue;
      }
      if (!this.isScriptClass(decl) && !(this.profile.behaviourBase && this.extendsEngine(decl, this.profile.behaviourBase))) {
        this.error(decl.name ?? decl, `'${name}' is used as a component but does not extend ${this.profile.scriptBases.join(' / ')}`);
        continue;
      }
      // TypeScript errors of the modules we compile: the types drive code generation
      this.require(decl);
    }
    // classes the engine creates itself (EngineProfile.engineBases with auto): every exported one of the project
    if (this.profile.engineBases)
      for (const [name, decl] of found) {
        const b = this.engineBaseOf(decl);
        if (b && this.profile.engineBases[b]?.auto && !this.natives.has(name)) this.require(decl);
      }
    for (let i = 0; ; ) {
      for (; i < this.queue.length; i++) this.emitDecl(this.queue[i]);
      // modules' top-level statements (once; they may require more declarations)
      this.emitModuleInits();
      // engine support code generated from what the scripts use (may require more classes)
      this.afterQueue();
      if (i >= this.queue.length) break;
    }
    for (const m of this.modules.values()) {
      for (const d of this.ts.getPreEmitDiagnostics(this.program, m.sf)) {
        if (d.category !== ts.DiagnosticCategory.Error || !d.file || d.start === undefined) continue;
        const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
        this.errors.push({
          file: path.relative(this.projectRoot, d.file.fileName).split(path.sep).join('/'),
          line: line + 1,
          col: character + 1,
          message: `TypeScript: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`,
        });
      }
    }
    const classes = [...this.emitted].filter((d): d is ClassInfo => d.kind === 'class' && (d.isScript || !!d.isBehaviour) && !d.native).map((c) => c.name);
    const headerName = this.opts.headerName ?? 'scripts.h';
    const { header, source } = assemble(this, headerName);
    const sortDiag = (a: Diagnostic, b: Diagnostic) => a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col;
    return {
      headerName,
      header,
      source,
      classes,
      overridden,
      modules: [...this.modules.values()].map((m) => m.rel).sort(),
      errors: this.errors.sort(sortDiag),
      warnings: this.warnings.sort(sortDiag),
      usesExceptions: this.usesExceptions,
      usesRegExp: this.usesRegExp,
      usesRegExpProperties: this.usesRegExpProperties,
      ms: Date.now() - t0,
    };
  }

  protected isExported(n: TS.Node): boolean {
    const mods = this.ts.canHaveModifiers(n) ? this.ts.getModifiers(n) : undefined;
    return !!mods?.some((m) => m.kind === this.ts.SyntaxKind.ExportKeyword);
  }

  protected hasModifier(n: TS.Node, kind: TS.SyntaxKind): boolean {
    const mods = this.ts.canHaveModifiers(n) ? this.ts.getModifiers(n) : undefined;
    return !!mods?.some((m) => m.kind === kind);
  }

  // ---------------------------------------------------------------- symbols and declarations

  /** a module of the engine (EngineProfile.isEngineFile): its declarations are engine API */
  isEngineFile(sf: TS.SourceFile): boolean {
    // case-insensitive on Windows: the drive letter / folders arrive as f:/... or F:... depending on the caller
    return this.profile.isEngineFile(normPath(sf.fileName));
  }
  isProjectFile(sf: TS.SourceFile): boolean {
    const f = path.resolve(sf.fileName);
    return f.startsWith(this.projectRoot + path.sep) && !f.includes(`${path.sep}node_modules${path.sep}`) && !sf.isDeclarationFile;
  }

  /** the variable an identifier reads (the name of a shorthand property `{ x }` is both: TypeScript answers the property) */
  protected valueSymbol(id: TS.Identifier): TS.Symbol | undefined {
    const p = id.parent;
    if (p && this.ts.isShorthandPropertyAssignment(p) && p.name === id) return this.checker.getShorthandAssignmentValueSymbol(p);
    return this.checker.getSymbolAtLocation(id);
  }

  resolveSymbol(node: TS.Node, known?: TS.Symbol): TS.Symbol | undefined {
    let s = known ?? this.checker.getSymbolAtLocation(node);
    if (s && s.flags & this.ts.SymbolFlags.Alias) s = this.checker.getAliasedSymbol(s);
    return s;
  }

  declOf(s: TS.Symbol | undefined): TS.Declaration | undefined {
    return s?.valueDeclaration ?? s?.declarations?.[0];
  }

  /** Name of the class / interface / object constant declaring an engine or lib member. */
  ownerOf(decl: TS.Node): string {
    const ts = this.ts;
    for (let p: TS.Node | undefined = decl.parent; p; p = p.parent) {
      if (ts.isClassDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isEnumDeclaration(p)) return p.name?.text ?? '';
      if (ts.isObjectLiteralExpression(p)) {
        const v = p.parent;
        if (v && ts.isVariableDeclaration(v) && ts.isIdentifier(v.name)) return v.name.text;
        if (v && ts.isAsExpression(v) && v.parent && ts.isVariableDeclaration(v.parent) && ts.isIdentifier(v.parent.name)) return v.parent.name.text;
        return '';
      }
      if (ts.isSourceFile(p) || ts.isModuleBlock(p)) return '';
    }
    return '';
  }

  /** API table key of an engine / lib symbol: `Owner.member`, `.fn` for free functions. */
  apiKey(s: TS.Symbol | undefined): string | null {
    const d = this.declOf(s);
    if (!d || !s) return null;
    const sf = d.getSourceFile();
    if (this.isProjectFile(sf)) return null;
    const lib = sf.isDeclarationFile && /[\\/]typescript[\\/]lib[\\/]/.test(sf.fileName);
    if (!this.isEngineFile(sf) && !lib) return `?${path.basename(sf.fileName)}`;
    const ts = this.ts;
    if (ts.isFunctionDeclaration(d) || (ts.isVariableDeclaration(d) && !this.ownerOf(d))) return `.${s.name}`;
    const owner = this.ownerOf(d);
    return owner ? `${owner}.${s.name}` : `.${s.name}`;
  }

  protected moduleOf(sf: TS.SourceFile): ModuleInfo {
    let m = this.modules.get(sf);
    if (!m) {
      const rel = path.relative(this.projectRoot, sf.fileName).split(path.sep).join('/');
      const nsName = 'm_' + rel.replace(/^Assets\//, '').replace(/\.[jt]sx?$/, '').replace(/[^A-Za-z0-9]/g, '_');
      m = { sf, rel, nsName, ns: `::game::${nsName}` };
      this.modules.set(sf, m);
    }
    return m;
  }

  /** a script component class: extends one of EngineProfile.scriptBases (directly or through project classes) */
  protected isScriptClass(c: TS.ClassDeclaration): boolean {
    const b = this.engineBaseOf(c);
    return !!b && this.profile.scriptBases.includes(b);
  }

  /** the engine class at the root of a project class's chain (null: extends nothing / a lib class) */
  protected engineBaseOf(c: TS.ClassDeclaration, depth = 0): string | null {
    const base = this.baseClassDecl(c);
    if (!base || depth > 20) return null;
    if (base.kind === 'engine') return base.name;
    return this.engineBaseOf(base.decl, depth + 1);
  }

  protected extendsEngine(c: TS.ClassDeclaration, engineName: string, depth = 0): boolean {
    const base = this.baseClassDecl(c);
    if (!base || depth > 20) return false;
    if (base.kind === 'engine') return base.name === engineName;
    return this.extendsEngine(base.decl, engineName, depth + 1);
  }

  protected baseClassDecl(c: TS.ClassDeclaration): { kind: 'engine'; name: string; node: TS.Node } | { kind: 'user'; decl: TS.ClassDeclaration; node: TS.Node } | null {
    const ts = this.ts;
    const h = c.heritageClauses?.find((x) => x.token === ts.SyntaxKind.ExtendsKeyword);
    const e = h?.types[0];
    if (!e) return null;
    const s = this.resolveSymbol(e.expression);
    const d = this.declOf(s);
    if (!d) return null;
    const sf = d.getSourceFile();
    if (ts.isClassDeclaration(d) && this.isProjectFile(sf)) return { kind: 'user', decl: d, node: e };
    return { kind: 'engine', name: s!.name, node: e };
  }

  /** Marks a project declaration as needed (compiled) and returns its info. */
  require(decl: TS.Node): DeclInfo | null {
    const info = this.infoOf(decl);
    if (info && !this.emitted.has(info)) {
      this.emitted.add(info);
      this.queue.push(info);
    }
    return info;
  }

  protected infoOf(decl: TS.Node): DeclInfo | null {
    const ts = this.ts;
    const known = this.infos.get(decl);
    if (known) return known;
    const sf = decl.getSourceFile();
    if (!this.isProjectFile(sf)) return null;
    const m = this.moduleOf(sf);
    let info: DeclInfo | null = null;
    if (ts.isClassDeclaration(decl) && decl.name) {
      const name = decl.name.text;
      const isScript = this.isScriptClass(decl);
      const nativeHeader = isScript && this.natives.has(name) ? this.natives.get(name)! : undefined;
      const cpp = nativeHeader !== undefined ? `::${name}` : isScript ? `::game::${cppIdent(name)}` : `${m.ns}::${cppIdent(name)}`;
      const ci: ClassInfo = {
        kind: 'class', node: decl, name, cpp, module: m, isScript, base: null, serializable: false,
        fields: [], statics: [], methods: [], accessors: [], ctor: null, ctorParams: [],
        ref: { cpp, name, isScript, info: null }, analyzed: false, subclasses: [], isError: false, id: this.nextTypeId++, ifaces: [], tparams: [],
      };
      if (nativeHeader !== undefined) ci.native = { header: nativeHeader };
      ci.ref.info = ci;
      info = ci;
    } else if (ts.isEnumDeclaration(decl)) {
      const name = decl.name.text;
      const struct = `${m.ns}::${cppIdent(name)}`;
      const members = new Map<string, number | string>();
      let isString = false;
      for (const mem of decl.members) {
        const v = this.checker.getConstantValue(mem);
        if (typeof v === 'string') isString = true;
        members.set(mem.name.getText(), v ?? 0);
      }
      info = { kind: 'enum', node: decl, name, module: m, struct, ref: { cpp: `${struct}::Value`, name, isString, members } };
    } else if (ts.isFunctionDeclaration(decl) && decl.name) {
      info = { kind: 'func', node: decl, name: decl.name.text, cpp: `${m.ns}::${cppIdent(decl.name.text)}`, module: m };
    } else if (ts.isInterfaceDeclaration(decl)) {
      const name = decl.name.text;
      const cpp = `${m.ns}::${cppIdent(name)}`;
      const ii: IfaceInfo = { kind: 'iface', node: decl, name, cpp, module: m, bases: [], members: [], tparams: [], ref: { cpp, name, isScript: false, info: null }, id: this.nextTypeId++, analyzed: false };
      ii.ref.info = ii;
      info = ii;
    } else if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) {
      const list = decl.parent;
      const isConst = !!(list && ts.isVariableDeclarationList(list) && list.flags & ts.NodeFlags.Const);
      info = { kind: 'var', node: decl, name: decl.name.text, cpp: `${m.ns}::${this.varLocal(decl)}`, module: m, t: T.error, isConst };
    }
    if (info) this.infos.set(decl, info);
    return info;
  }

  classInfo(decl: TS.ClassDeclaration): ClassInfo {
    const ci = this.require(decl) as ClassInfo;
    this.analyzeClass(ci);
    return ci;
  }

  // ---------------------------------------------------------------- types

  /** C++ type of a TypeScript type; `node` locates errors. */
  mapType(t: TS.Type, node: TS.Node, what = 'type'): CType {
    const ts = this.ts;
    const F = ts.TypeFlags;
    // unknown / any: a dynamic JSON value (converted where TypeScript gives it a type)
    if (t.flags & (F.Any | F.Unknown)) return T.json;
    if (t.flags & (F.Void | F.Undefined)) return T.void;
    if (t.flags & F.Null) return T.null;
    if (t.flags & F.Never) return T.void;
    if (t.flags & (F.Number | F.NumberLiteral)) return T.float;
    if (t.flags & (F.Boolean | F.BooleanLiteral)) return T.bool;
    if (t.flags & (F.String | F.StringLiteral | F.TemplateLiteral)) return T.string;
    {
      const early = this.mapEngineTypeEarly(t, node, what);
      if (early) return early;
    }
    if (t.flags & F.EnumLike || (t.flags & F.Union && (t as TS.UnionType).types.every((x) => x.flags & F.EnumLiteral))) {
      const sym = t.flags & F.Union ? (t as TS.UnionType).types[0].symbol : t.symbol;
      let d = this.declOf(sym);
      if (d && ts.isEnumMember(d)) d = d.parent;
      if (d && ts.isEnumDeclaration(d)) {
        const e = this.require(d) as EnumInfo | null;
        if (e) return e.ref.isString ? T.string : { k: 'enum', e: e.ref };
        if (this.isEngineFile(d.getSourceFile()) && this.profile.enums[d.name.text]) return this.profile.enums[d.name.text];
        // other enums of the engine / its packages: their values (flags combine with | & ~)
        if (this.isEngineFile(d.getSourceFile())) return d.members.some((m) => typeof this.checker.getConstantValue(m) === 'string') ? T.string : T.int;
      }
      return this.error(node, `enum type of ${what} is not supported (only enums declared in project scripts)`).t;
    }
    // tuples of one element type ([number, number]): arrays (a tuple mixing types needs a class)
    if (this.checker.isTupleType(t)) {
      const elems = (this.checker.getTypeArguments(t as TS.TypeReference) ?? []).map((x) => this.mapType(x, node, `element of ${what}`));
      if (elems.some((x) => x.k === 'error')) return T.error;
      // [string, unknown] (Object.entries), [number, unknown]...: JSON values
      if (elems.length && !elems.every((x) => sameType(x, elems[0])) && elems.every((x) => ['float', 'int', 'bool', 'string', 'json', 'array', 'map', 'opt'].includes(x.k)) && elems.some((x) => x.k === 'json'))
        return T.array(T.json);
      if (!elems.length || !elems.every((x) => sameType(x, elems[0])))
        return this.error(node, `${what}: tuple '${this.checker.typeToString(t)}' mixes element types (declare a class, or use one type)`).t;
      return T.array(elems[0]);
    }
    if (t.flags & F.Union) {
      const parts = (t as TS.UnionType).types.filter((x) => !(x.flags & (F.Null | F.Undefined | F.Void)));
      if (parts.length === 0) return (t as TS.UnionType).types.some((x) => x.flags & F.Null) ? T.null : T.void; // void | undefined: the result of a?.f()
      // `'Cube' | 'Sphere' | (string & {})` (a string with suggestions): a string
      // (engine classes standing for reference strings: EngineProfile.stringClasses)
      const refClass = (x: TS.Type) => {
        const s = x.getSymbol(), d = s?.declarations?.[0];
        return !!s && !!d && this.profile.stringClasses[s.name] === 'string' && this.isEngineFile(d.getSourceFile());
      };
      const stringy = (x: TS.Type) => !!(x.flags & (F.String | F.StringLiteral)) || (x.isIntersection() && x.types.some((y) => y.flags & F.String)) || refClass(x);
      if (parts.every((x) => x.flags & (F.Boolean | F.BooleanLiteral))) return T.bool;
      if (parts.every(stringy)) return T.string;
      // a class wrapping a reference string (EngineProfile.stringClasses: Mesh | string → the handle)
      const refHandle = (x: TS.Type) => {
        const s = x.getSymbol(), d = s?.declarations?.[0];
        const h = s ? this.profile.stringClasses[s.name] : undefined;
        return h && h !== 'string' && !!d && this.isEngineFile(d.getSourceFile()) ? h : null;
      };
      const isMesh = (x: TS.Type) => !!refHandle(x);
      const meshPart = parts.find(isMesh);
      if (meshPart && parts.every((x) => isMesh(x) || stringy(x))) return T.handle(refHandle(meshPart)!);
      if (parts.every((x) => x.flags & (F.Number | F.NumberLiteral))) {
        // number | null: a number that may be absent
        if (parts.length !== (t as TS.UnionType).types.length) return T.opt(T.float);
        return T.float;
      }
      // string | number | boolean (mixed primitives): a JSON value
      if (parts.length > 1 && parts.every((x) => stringy(x) || isMesh(x) || x.flags & (F.Number | F.NumberLiteral | F.Boolean | F.BooleanLiteral)) && !parts.every((x) => x.flags & (F.Boolean | F.BooleanLiteral))) return T.json;
      // number | number[], string | string[] (primitives and arrays of them): a JSON value too (Array.isArray / typeof narrow it)
      const primitive = (x: TS.Type) => stringy(x) || !!(x.flags & (F.Number | F.NumberLiteral | F.Boolean | F.BooleanLiteral));
      if (parts.length > 1 && parts.some((x) => this.checker.isArrayType(x)) && parts.every((x) => primitive(x) || (this.checker.isArrayType(x) && (this.checker.getTypeArguments(x as TS.TypeReference) ?? []).every((e) => primitive(e) || !!(e.flags & F.Union && (e as TS.UnionType).types.every(primitive))))))
        return T.json;
      if (parts.length === 1) {
        const c = this.mapType(parts[0], node, what);
        // values whose null is an empty value natively (EngineProfile.nullAsEmptyValues)
        if (c.k === 'value' && this.profile.nullAsEmptyValues.includes(c.name)) return c;
        // Vector3 | null, Color | null, an enum | null: a value that may be absent
        if (parts.length !== (t as TS.UnionType).types.length && !isNullable(c) && c.k !== 'error') {
          if (c.k === 'value' || c.k === 'enum' || isNumeric(c)) return T.opt(c);
          return this.error(node, `${what}: '${describe(c)} | null' — ${describe(c)} values have no null in C++`).t;
        }
        return c;
      }
      // MeshRenderer | SpriteRenderer (component handles): one AnyHandle (entity + which), members dispatched by tag
      {
        const rest = parts.filter((x) => !(x.flags & (F.Number | F.NumberLiteral)));
        if (rest.length === 1 && rest.length < parts.length) {
          const object = this.quietMapType(rest[0], node);
          if (object && (object.k === 'class' || (object.k === 'value' && !!this.valueTypes.get(object.name)?.numUnion)))
            return { k: 'numUnion', object };
        }
        const hs = parts.map((x) => this.quietMapType(x, node));
        if (hs.every((h) => h && h.k === 'handle' && !h.members && !LIB_HANDLES.includes(h.name) && !this.profile.nonComponentHandles.includes(h.name))) {
          const names = [...new Set(hs.map((h) => (h as Extract<CType, { k: 'handle' }>).name))];
          if (names.length === 1) return T.handle(names[0]);
          return { k: 'handle', name: 'AnyHandle', members: names };
        }
      }
      // Rotator | Enemy...: unsupported
      return this.error(node, `${what}: union type '${this.checker.typeToString(t)}' is not supported`).t;
    }
    if (t.aliasSymbol?.name === 'Readonly' && t.aliasTypeArguments?.length === 1 && this.isLibSymbol(t.aliasSymbol)) return this.mapType(t.aliasTypeArguments[0], node, what);
    if (t.aliasSymbol?.name === 'ArrayBufferLike' && this.isLibSymbol(t.aliasSymbol)) return T.handle('ArrayBuffer');
    const rec = this.recordArgs(t);
    if (rec) return { k: 'map', key: this.mapKey(rec[0], node, what), val: this.mapType(rec[1], node, `value of ${what}`) };
    if (t.flags & F.Object) {
      const sym = t.getSymbol() ?? t.aliasSymbol;
      const call = t.getCallSignatures();
      if (call.length && !(sym && (sym.flags & ts.SymbolFlags.Class))) {
        if (call.length > 1) return this.error(node, `${what}: overloaded function types are not supported`).t;
        const sig = call[0];
        const params = sig.getParameters().map((p) => this.mapType(this.checker.getTypeOfSymbolAtLocation(p, node), node, `parameter '${p.name}'`));
        return { k: 'func', params, ret: this.mapType(sig.getReturnType(), node, 'return type') };
      }
      const anon = this.mapEngineTypeLiteral(t);
      if (anon) return anon;
      if (!sym) return this.error(node, `${what}: object type '${this.checker.typeToString(t)}' is not supported (use a class)`).t;
      // an interface merged with a constant of the same name (`export const IScore = new InjectionToken<IScore>(...)`): the interface
      const d = sym.declarations?.find((x) => ts.isClassDeclaration(x) || ts.isInterfaceDeclaration(x)) ?? this.declOf(sym);
      const sf = d?.getSourceFile();
      if (d && sf && this.isProjectFile(sf)) {
        if (ts.isClassDeclaration(d)) {
          const ci = this.require(d) as ClassInfo;
          if (ci.native) this.nativeUsed.add(ci.name);
          const targs = d.typeParameters?.length ? this.typeArgsOf(t, node, what) : [];
          return targs.length ? { k: 'class', cls: ci.ref, targs } : { k: 'class', cls: ci.ref };
        }
        if (ts.isInterfaceDeclaration(d)) {
          const ii = this.require(d) as IfaceInfo;
          const targs = this.typeArgsOf(t, node, what);
          return targs.length ? { k: 'iface', iface: ii.ref, targs } : { k: 'iface', iface: ii.ref };
        }
        return this.error(node, `${what}: type '${sym.name}' is not supported`).t;
      }
      const name = sym.name;
      const args = (t as TS.TypeReference).typeArguments ?? this.checker.getTypeArguments(t as TS.TypeReference) ?? [];
      if (ERROR_TYPES.has(name) && sf && sf.isDeclarationFile) return this.errorT;
      // regular expressions (regexp.h): RegExp, exec / match results (an Array<String> + index / input / groups)
      if (sf && this.program.isSourceFileDefaultLibrary(sf)) {
        if (name === 'RegExp') return T.handle('RegExp');
        if (name === 'RegExpExecArray' || name === 'RegExpMatchArray') return T.handle('RegExpMatch');
        if ((name === 'RegExpStringIterator' || name === 'IterableIterator' || name === 'MapIterator' || name === 'ArrayIterator') && args.length && /^RegExp(Exec|Match)Array$/.test(args[0].getSymbol()?.name ?? ''))
          return T.array(T.handle('RegExpMatch'));
      }
      // JavaScript's byte types (files.h)
      if (sf && this.program.isSourceFileDefaultLibrary(sf) && (LIB_HANDLES.includes(name) || name === 'SharedArrayBuffer')) return T.handle((name === 'SharedArrayBuffer' ? 'ArrayBuffer' : name) as HandleName);
      // other lib types an engine gives a native counterpart (the subclass decides)
      if (sf && this.program.isSourceFileDefaultLibrary(sf)) {
        const l = this.mapLibType(name, args, node, what);
        if (l) return l;
      }
      // the engine's classes (the subclass decides)
      if (sf && this.isEngineFile(sf)) {
        const e = this.mapEngineType(name, sf, args, node, what);
        if (e) return e;
      }
      switch (name) {
        case 'Generator': case 'IterableIterator': case 'Iterator':
          return T.generator;
        case 'Promise': {
          const inner = args[0];
          if (inner && !(inner.flags & (F.Void | F.Undefined))) {
            const r = this.mapType(inner, node, `result of ${what}`);
            return r.k === 'error' ? r : { k: 'task', ret: r };
          }
          return T.task;
        }
        // typed arrays (engine APIs returning Float32Array...): number arrays
        case 'Float32Array': case 'Float64Array': case 'Int8Array': case 'Int16Array': case 'Int32Array': case 'Uint16Array': case 'Uint32Array': case 'Uint8ClampedArray':
          return T.array(T.float);
        case 'Array': case 'ReadonlyArray':
          if (args[0]) {
            const el = this.mapType(args[0], node, `element of ${what}`);
            return T.array(el);
          }
          break;
        case 'Map': case 'ReadonlyMap':
          if (args.length === 2) return { k: 'map', key: this.mapKey(args[0], node, what), val: this.mapType(args[1], node, `value of ${what}`) };
          break;
        case 'Set': case 'ReadonlySet':
          if (args.length === 1) return { k: 'set', elem: this.mapKey(args[0], node, what) };
          break;
      }
      if (sf && this.isEngineFile(sf)) return this.error(node, this.unsupportedEngineType(what, name)).t;
      return this.error(node, `${what}: type '${this.checker.typeToString(t)}' is not supported`).t;
    }
    if (t.flags & F.TypeParameter) {
      // the polymorphic `this` type (`set(...): this`): the class it is used in
      if ((t as TS.TypeParameter & { isThisType?: boolean }).isThisType) {
        const c = this.checker.getBaseConstraintOfType(t);
        if (c && c !== t) return this.mapType(c, node, what);
      }
      const d = this.declOf(t.symbol);
      if (d && ts.isTypeParameterDeclaration(d) && this.isProjectFile(d.getSourceFile())) return { k: 'tparam', name: d.name.text };
      return this.error(node, `${what}: type parameter '${t.symbol?.name}' is not supported here`).t;
    }
    return this.error(node, `${what}: type '${this.checker.typeToString(t)}' is not supported`).t;
  }

  /** Record<K, V> / Partial<Record<K, V>> / Readonly<Record<K, V>>: [K, V] (a Map object in C++), else null */
  recordArgs(t: TS.Type): [TS.Type, TS.Type] | null {
    const ts = this.ts;
    // { [key: string]: V }
    if (!t.aliasSymbol && t.flags & ts.TypeFlags.Object && !t.getProperties().length && !t.getCallSignatures().length) {
      const v = t.getStringIndexType();
      if (v) return [this.checker.getStringType(), v];
    }
    for (let i = 0; i < 4 && t.aliasSymbol; i++) {
      const n = t.aliasSymbol.name;
      const args = t.aliasTypeArguments ?? [];
      if (!this.isLibSymbol(t.aliasSymbol)) {
        // a project alias of a Record (type Raw = Record<string, unknown>)
        const d = t.aliasSymbol.declarations?.[0];
        if (!d || !ts.isTypeAliasDeclaration(d) || d.typeParameters?.length) return null;
        // (read from the alias's type node: the instantiated type carries the project alias again)
        let node: TS.TypeNode = d.type;
        while (ts.isTypeReferenceNode(node) && ['Partial', 'Readonly'].includes(node.typeName.getText()) && node.typeArguments?.length === 1) node = node.typeArguments[0];
        if (!ts.isTypeReferenceNode(node) || node.typeName.getText() !== 'Record' || node.typeArguments?.length !== 2) return null;
        return [this.checker.getTypeFromTypeNode(node.typeArguments[0]), this.checker.getTypeFromTypeNode(node.typeArguments[1])];
      }
      if (n === 'Record' && args.length === 2) return [args[0], args[1]];
      if ((n === 'Partial' || n === 'Readonly') && args.length === 1) t = args[0];
      else return null;
    }
    return null;
  }

  /** a symbol of TypeScript's lib (Readonly, Record, Partial...) */
  isLibSymbol(sym: TS.Symbol): boolean {
    const d = sym.declarations?.[0];
    return !!d && this.program.isSourceFileDefaultLibrary(d.getSourceFile());
  }

  protected mapKey(t: TS.Type, node: TS.Node, what: string): CType {
    const k = this.mapType(t, node, `key of ${what}`);
    if (k.k === 'enum' && k.e.isString) return T.string;
    if (k.k === 'float' || k.k === 'string' || k.k === 'bool' || k.k === 'class' || k.k === 'handle' || k.k === 'enum' || k.k === 'asset' || k.k === 'func' || k.k === 'error') return k;
    return this.error(node, `${what}: ${describe(k)} keys are not supported (numbers, strings, enums, objects, functions)`).t;
  }

  typeOfNode(node: TS.Node, what = 'expression'): CType {
    return this.mapType(this.checker.getTypeAtLocation(node), node, what);
  }

  // ---------------------------------------------------------------- engine hooks (overridden by the engine's compiler)

  /** C++ type of the engine class `name` (declared in an engine file); undefined = not mapped (reported) */
  /** a type of TypeScript's lib (lib.dom AbortSignal...) the engine maps to a native type: undefined = the default rules */
  protected mapLibType(_name: string, _args: readonly TS.Type[], _node: TS.Node, _what: string): CType | undefined {
    return undefined;
  }

  protected mapEngineType(_name: string, _sf: TS.SourceFile, _args: readonly TS.Type[], _node: TS.Node, _what: string): CType | undefined {
    return undefined;
  }
  /** an anonymous object type of the engine's API mapped to a value struct (undefined = none) */
  protected mapEngineTypeLiteral(_t: TS.Type): CType | undefined {
    return undefined;
  }
  /** the message for an engine class without a C++ mapping */
  protected unsupportedEngineType(what: string, name: string): string {
    return `${what}: the ${this.profile.engineName} type '${name}' is not available on 3DS yet (${this.profile.tool} subset)`;
  }
  /** a field's C++ type adjusted by its decorators (asset fields holding native assets...) */
  protected engineFieldType(_mem: TS.PropertyDeclaration, mapped: CType): CType {
    return mapped;
  }
  /** an engine-specific conversion of `x` to `to` (coerce), or undefined */
  protected coerceEngine(_x: Expr, _to: CType, _node: TS.Node): string | undefined {
    return undefined;
  }
  /** an argument of a method called by name (reflection) of an engine handle / class: its conversion, null = not callable by name, undefined = the default */
  protected engineArgConv(_t: CType, _a: string): string | null | undefined {
    return undefined;
  }
  /** an engine class / object used as a value (getComponent(X), X.staticMember): null = the default (<ns>X, a static-only class) */
  protected engineTypeRefExpr(_name: string, _sf: TS.SourceFile): Expr | null {
    return null;
  }
  /** extra declarations of a behaviour class (EngineProfile.behaviourBase): forwarders from the runtime's hooks */
  /** A read-only property the engine's script base gives a script class (an expression on `this`), for interface members it implements; undefined = none. */
  protected engineBaseProperty(_ci: ClassInfo, _name: string): { c: string; t: CType } | undefined {
    return undefined;
  }

  protected behaviourMembers(_ci: ClassInfo): string[] {
    return [];
  }
  /** called once every required declaration is emitted (again while it requires more) */
  protected afterQueue(): void {}

  /** declarations appended to the header inside `namespace game` (after the classes) */
  headerTail(): string[] {
    return [];
  }

  /** definitions appended to the source after the methods (before the registrations) */
  sourceTail(): string[] {
    return [];
  }

  /** extra declarations of a script class (forwarders from an engine script base's virtual hooks) */
  protected scriptMembers(_ci: ClassInfo): string[] {
    return [];
  }

  /** the engine script base of a root script class when it isn't scriptRoot and macros.engineScriptBase is set */
  protected engineScriptBase(ci: ClassInfo): string | null {
    if (!ci.isScript || ci.base || !this.profile.macros.engineScriptBase) return null;
    const b = this.engineBaseOf(ci.node);
    return b && b !== this.profile.scriptRoot ? b : null;
  }

  /** extra declarations of a class of EngineProfile.engineBases (forwarders from the engine's virtual hooks) */
  protected engineBaseMembers(_ci: ClassInfo): string[] {
    return [];
  }
  /** the registration statement of a (non-abstract) class of EngineProfile.engineBases; null = none */
  protected engineBaseRegistration(_ci: ClassInfo, _cpp: string): string | null {
    return null;
  }
  /** an engine type the general rules can't map (intersections / mapped type aliases of the engine's API); undefined = the general rules */
  protected mapEngineTypeEarly(_t: TS.Type, _node: TS.Node, _what: string): CType | undefined {
    return undefined;
  }
  /**
   * an expression the engine profile compiles itself (calls building engine data from literals, members of the
   * engine's mapped types, literals of them); undefined = the general rules. Called for every expression: keep it cheap.
   */
  protected engineExpr(_e: TS.Expression, _expected?: CType): Expr | undefined {
    return undefined;
  }
  /** the registration statement of a behaviour class (created by name from engine data) */
  protected behaviourRegistration(_ci: ClassInfo, _cpp: string): string | null {
    return null;
  }

  // ---------------------------------------------------------------- class analysis

  protected analyzeClass(ci: ClassInfo): void {
    if (ci.analyzed) return;
    ci.analyzed = true;
    const ts = this.ts;
    const c = ci.node;
    const base = this.baseClassDecl(c);
    if (base?.kind === 'user') {
      ci.base = this.classInfo(base.decl);
      ci.base.subclasses.push(ci);
      ci.isError = ci.base.isError;
      if (ci.base.isBehaviour) ci.isBehaviour = true;
      if (ci.base.engineBase) ci.engineBase = ci.base.engineBase;
    } else if (base?.kind === 'engine' && ERROR_TYPES.has(base.name) && !ci.isScript) {
      ci.isError = true;
    } else if (base?.kind === 'engine' && base.name === this.profile.behaviourBase && !ci.isScript) {
      ci.isBehaviour = true;
    } else if (base?.kind === 'engine' && this.profile.engineBases?.[base.name] && !ci.isScript) {
      ci.engineBase = base.name;
    } else if (base?.kind === 'engine' && this.profile.serializableBases.includes(base.name) && !ci.isScript) {
      // a data asset class (Pia: ScriptableObject): its assets are read like serializable data (one instance per asset)
      ci.serializable = true;
    } else if (base?.kind === 'engine' && !this.profile.scriptBases.includes(base.name)) {
      this.error(base.node, `extending the ${this.profile.engineName} class '${base.name}' is not supported (scripts extend ${this.profile.scriptBases.join(' / ')}; plain classes extend nothing or another project class)`);
    }
    // behaviours read their fields from the engine's data like a serializable class
    if (ci.isBehaviour) ci.serializable = true;
    if (c.typeParameters?.length) {
      if (ci.isBehaviour) this.error(c.name ?? c, `generic ${this.profile.behaviourBase} classes are not supported (created by name from the controller)`);
      else if (ci.engineBase) this.error(c.name ?? c, `generic ${ci.engineBase} classes are not supported (the engine creates them)`);
      else if (ci.isScript) this.error(c.name ?? c, 'generic script classes are not supported (components are created by name): make a generic plain class and use it from the script');
      else ci.tparams = c.typeParameters.map((p) => p.name.text);
    }
    for (const h of c.heritageClauses ?? []) {
      if (h.token !== ts.SyntaxKind.ImplementsKeyword) continue;
      for (const e of h.types) {
        const it = this.checker.getTypeAtLocation(e);
        const id = this.declOf(it.getSymbol());
        if (id && this.isEngineFile(id.getSourceFile())) continue;
        const t = this.mapType(it, e, 'implemented interface');
        if (t.k === 'iface') ci.ifaces.push({ info: t.iface.info as IfaceInfo, t });
        else if (t.k === 'class') this.error(e, 'implementing a class as an interface is not supported (extend it, or declare an interface)');
      }
    }
    for (const d of ts.getDecorators(c) ?? []) {
      const ex = d.expression;
      const n = ts.isCallExpression(ex) ? ex.expression.getText() : ex.getText();
      if (this.profile.decorators.serializable.includes(n)) ci.serializable = true;
    }
    for (const mem of c.members) {
      if (ts.isPropertyDeclaration(mem)) {
        const name = mem.name.getText();
        if (!ts.isIdentifier(mem.name) && !ts.isPrivateIdentifier(mem.name)) { this.error(mem.name, 'computed / string property names are not supported'); continue; }
        const isStatic = this.hasModifier(mem, ts.SyntaxKind.StaticKeyword);
        const t = this.fieldType(mem, name);
        const meta = this.fieldMeta(mem);
        // core registry.getFields: a @field decorator, or a default value whose type it can infer
        const serialized = !isStatic && !ts.isPrivateIdentifier(mem.name) && !meta.nonSerialized && (ci.isScript || ci.serializable) &&
          (meta.decorated || (this.profile.serializeUndecorated && !name.startsWith('_') && this.inferableDefault(mem.initializer, t)) ||
            (t.k === 'handle' && !!this.profile.serializeHandles?.includes(t.name)));
        const f: FieldInfo = { name, cpp: cppIdent(name.replace(/^#/, 'p_')), t, init: mem.initializer, isStatic, serialized, node: mem, enumNames: meta.options };
        (isStatic ? ci.statics : ci.fields).push(f);
      } else if (ts.isMethodDeclaration(mem)) {
        const name = mem.name.getText();
        if (!ts.isIdentifier(mem.name)) { this.error(mem.name, 'computed method names are not supported'); continue; }
        if (!mem.body) {
          // abstract methods: pure virtual (subclasses override them); else an overload signature
          if (this.hasModifier(mem, ts.SyntaxKind.AbstractKeyword) && !this.hasModifier(mem, ts.SyntaxKind.StaticKeyword)) {
            const m = this.methodInfo(mem, name, ci);
            if (m) {
              m.abstract = true;
              m.virtual = true;
              ci.methods.push(m);
            }
          }
          continue;
        }
        if (ci.isScript && this.profile.editorOnlyMethods.includes(name)) continue; // called by the editor only (Gizmos / Handles)
        const m = this.methodInfo(mem, name, ci);
        if (m) ci.methods.push(m);
        if (ci.isScript && this.profile.neverCalled.includes(name)) this.warn(mem.name, `${name}() is never called on 3DS yet (no such event on 3DS)`);
      } else if (ts.isGetAccessorDeclaration(mem) || ts.isSetAccessorDeclaration(mem)) {
        const name = mem.name.getText();
        const isStatic = this.hasModifier(mem, ts.SyntaxKind.StaticKeyword);
        let a = ci.accessors.find((x) => x.name === name && x.isStatic === isStatic);
        if (!a) {
          const t = ts.isGetAccessorDeclaration(mem)
            ? this.mapType(this.checker.getSignatureFromDeclaration(mem)!.getReturnType(), mem.name, `getter '${name}'`)
            : this.typeOfNode(mem.parameters[0], `setter '${name}'`);
          a = { name, cpp: cppIdent(name), setCpp: cppIdent('set_' + name), t, isStatic, virtual: false, override: false };
          ci.accessors.push(a);
        }
        if (ts.isGetAccessorDeclaration(mem)) a.getter = mem;
        else a.setter = mem;
      } else if (ts.isConstructorDeclaration(mem)) {
        if (!mem.body) continue;
        ci.ctor = mem;
        if (ci.isScript && mem.parameters.length) this.error(mem, `components are created by the engine: a ${this.profile.scriptBases[0]} constructor cannot take parameters (use ${this.profile.initMethods})`);
        for (const p of mem.parameters) {
          const pi = this.paramInfo(p);
          ci.ctorParams.push(pi);
          if (ts.isParameterPropertyDeclaration(p, mem)) {
            const name = p.name.getText();
            ci.fields.unshift({ name, cpp: cppIdent(name), t: pi.t, isStatic: false, serialized: false, node: p, paramProp: true });
          }
        }
      } else if (ts.isClassStaticBlockDeclaration(mem)) {
        this.error(mem, 'static blocks are not supported');
      } else if (ts.isIndexSignatureDeclaration(mem) || ts.isSemicolonClassElement(mem)) {
        // nothing
      }
    }
    // parameter properties first (TS assigns them before field initializers)
    ci.fields.sort((a, b) => (a.paramProp ? 0 : 1) - (b.paramProp ? 0 : 1));
    // virtual methods: overridden in a subclass or overriding a base method
    for (let b = ci.base; b; b = b.base) {
      for (const m of ci.methods) {
        const bm = b.methods.find((x) => x.name === m.name && !x.isStatic);
        if (bm && !m.isStatic) {
          bm.virtual = true;
          m.override = true;
        }
      }
      for (const a of ci.accessors) {
        const ba = b.accessors.find((x) => x.name === a.name && !x.isStatic);
        if (ba && !a.isStatic) {
          ba.virtual = true;
          a.override = true;
        }
      }
    }
  }

  protected fieldMeta(mem: TS.PropertyDeclaration): { nonSerialized: boolean; decorated: boolean; options?: string[] } {
    const ts = this.ts;
    let nonSerialized = false;
    let decorated = false;
    let options: string[] | undefined;
    for (const d of ts.getDecorators(mem) ?? []) {
      const ex = d.expression;
      const name = ts.isCallExpression(ex) ? ex.expression.getText() : ex.getText();
      if (this.profile.decorators.nonSerialized.includes(name)) nonSerialized = true;
      if (this.profile.decorators.field.includes(name)) decorated = true;
      if (this.profile.decorators.field.includes(name) && ts.isCallExpression(ex)) {
        for (const a of ex.arguments) {
          if (!ts.isObjectLiteralExpression(a)) continue;
          for (const p of a.properties) {
            if (!ts.isPropertyAssignment(p)) continue;
            const k = p.name.getText();
            if (k === 'nonSerialized' && p.initializer.kind === ts.SyntaxKind.TrueKeyword) nonSerialized = true;
            if (k === 'options' && ts.isArrayLiteralExpression(p.initializer) && p.initializer.elements.every(ts.isStringLiteral))
              options = p.initializer.elements.map((e) => (e as TS.StringLiteral).text);
          }
        }
      }
    }
    return { nonSerialized, decorated, options };
  }

  /** Whether core's inferType recognizes the default value (number, boolean, string, Vector2 / 3, Color, @serializable; arrays: their first element). */
  protected inferableDefault(init: TS.Expression | undefined, t: CType): boolean {
    const ts = this.ts;
    if (!init) return false;
    while (ts.isParenthesizedExpression(init) || ts.isAsExpression(init)) init = init.expression;
    if (init.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(init) && init.text === 'undefined')) return false;
    if (t.k === 'array') return ts.isArrayLiteralExpression(init) && init.elements.length > 0 && this.inferableDefault(init.elements[0], t.elem);
    switch (t.k) {
      case 'float': case 'int': case 'bool': case 'string': case 'enum': case 'event': return true;
      case 'value': return !!this.valueTypes.get(t.name)?.inferable;
      case 'class': { const ci = t.cls.info as ClassInfo | null; if (ci) this.analyzeClass(ci); return !!ci?.serializable; }
      default: return false;
    }
  }

  protected fieldType(mem: TS.PropertyDeclaration, name: string): CType {
    const ts = this.ts;
    const t = this.checker.getTypeAtLocation(mem.name);
    const F = ts.TypeFlags;
    // `x = []` without annotation would be never[]: require an annotation
    if (!mem.type && mem.initializer && ts.isArrayLiteralExpression(mem.initializer) && mem.initializer.elements.length === 0)
      return this.error(mem.name, `field '${name}': annotate the element type of the empty array (e.g. \`${name}: number[] = []\`)`).t;
    if (t.flags & (F.Any | F.Unknown)) return T.json;
    const mapped = this.mapType(t, mem.name, `field '${name}'`);
    return this.engineFieldType(mem, mapped);
  }

  protected paramInfo(p: TS.ParameterDeclaration): ParamInfo {
    const ts = this.ts;
    const name = p.name.getText();
    if (!ts.isIdentifier(p.name)) this.error(p.name, 'destructuring parameters are not supported');
    const fn = p.parent;
    if (p.dotDotDotToken && !(ts.isMethodDeclaration(fn) || ts.isFunctionDeclaration(fn) || ts.isConstructorDeclaration(fn)))
      this.error(p, 'rest parameters of arrow functions / function expressions are not supported (use a method)');
    const t = this.typeOfNode(p, `parameter '${name}'`);
    if (p.dotDotDotToken && t.k !== 'array' && t.k !== 'error') this.error(p, `rest parameter '${name}': type it as an array (T[])`);
    // a parameter property's name is the property symbol; the constructor body reads the parameter's
    const sym = !ts.isIdentifier(p.name) ? undefined : ts.isParameterPropertyDeclaration(p, p.parent) ? this.checker.getSymbolsOfParameterPropertyDeclaration(p, p.name.text)[0] : this.checker.getSymbolAtLocation(p.name);
    const byRef = t.k === 'value' && !!sym && (ts.isMethodDeclaration(fn) || ts.isFunctionDeclaration(fn)) && !!fn.body && this.mutatesInPlace(fn.body, sym);
    return { name, cpp: cppIdent(name), t, init: p.initializer, node: p, sym, rest: !!p.dotDotDotToken, byRef };
  }

  /** mapType without diagnostics (null where it would report one) */
  quietMapType(t: TS.Type, node: TS.Node): CType | null {
    const n = this.errors.length;
    const m = this.mapType(t, node);
    if (this.errors.length > n) {
      this.errors.length = n;
      return null;
    }
    return m;
  }

  /** types a JSON value converts to (rt::fromJson); classes get a generated fromJson_ */
  jsonConvertible(t: CType): boolean {
    switch (t.k) {
      case 'float': case 'int': case 'bool': case 'string': case 'stdstr': case 'json': return true;
      case 'value': return !!this.valueTypes.get(t.name)?.json;
      case 'enum': return true;
      case 'array': return this.jsonConvertible(t.elem);
      case 'map': return t.key.k === 'string' && this.jsonConvertible(t.val);
      case 'opt': return this.jsonConvertible(t.inner);
      case 'class': {
        const ci = t.cls.info as ClassInfo | null;
        // script components: by identity, if the engine's runtime holds them in JSON values (jsonEngineType)
        if (ci?.isScript) return this.jsonEngineType(t);
        return !!ci && !ci.native && !t.targs?.length;
      }
      default: return this.jsonEngineType(t);
    }
  }
  /** engine types a JSON value may hold (the engine's runtime converts them with rt::toJson / fromJson) */
  protected jsonEngineType(_t: CType): boolean {
    return false;
  }

  /** classes JSON values become (their fromJson_ / toJson_ are generated), with the classes of their fields */
  protected readonly jsonClasses = new Set<ClassInfo>();
  protected needJson(t: CType): void {
    if (t.k === 'array') return this.needJson(t.elem);
    if (t.k === 'map') return this.needJson(t.val);
    if (t.k === 'opt') return this.needJson(t.inner);
    if (t.k !== 'class') return;
    const ci = t.cls.info as ClassInfo | null;
    if (!ci || ci.isScript || this.jsonClasses.has(ci)) return;
    this.analyzeClass(ci);
    this.jsonClasses.add(ci);
    for (let c: ClassInfo | null = ci; c; c = c.base) for (const f of c.fields) if (this.jsonConvertible(f.t)) this.needJson(f.t);
  }

  /** a class standing for a JavaScript plain object: a record (records.ts) or an object literal with methods (lower.ts) */
  isPlainObjectClass(ci: ClassInfo): boolean {
    return ci.name.startsWith('__PiaObj') || ci.methods.some((m) => m.isStatic && m.name === `${LOWERING.prefix}New`);
  }

  /** the JSON conversions of a class (inline in its declaration) */
  protected jsonMembers(ci: ClassInfo, name: string): string[] {
    const fields: FieldInfo[] = [];
    for (let c: ClassInfo | null = ci; c; c = c.base) fields.unshift(...c.fields.filter((f) => !f.name.startsWith('#') && this.jsonConvertible(f.t)));
    if (ci.ctorParams.some((p) => !p.init)) this.error(ci.node.name ?? ci.node, `${ci.name}: a JSON value becomes this class through a constructor without required parameters`);
    const cls = classCpp(ci.cpp, undefined);
    const read = fields.map((f) => `if (j_.has(${strLit(f.name)})) o_->${f.cpp} = ${NS}rt::fromJson<${cppType(f.t)}>(j_.at(${strLit(f.name)}));`).join(' ');
    const write = fields.map((f) => `o_.set(${strLit(f.name)}, ${NS}rt::toJson(${f.cpp}));`).join(' ');
    return [
      // records / object literals are plain objects (a JSON value copies their fields), other classes keep their identity
      `static constexpr bool jsonPlain_ = ${this.isPlainObjectClass(ci)}; static constexpr int32_t jsonTypeId_ = ${ci.id};`,
      `static ${NS}Ref<${cls}> fromJson_(const ${NS}Json& j_) { ${NS}Ref<${cls}> o_ = ${NS}adoptNew(new ${name}()); jsonFill_(o_.get(), j_); return o_; }`,
      // the fields alone: an object made first can be referenced from inside its own value (cycles)
      `static void jsonFill_(${cls}* o_, const ${NS}Json& j_) { ${read} }`,
      `${NS}Json toJson_() const { ${NS}Map<${NS}String, ${NS}Json> o_ = ${NS}Map<${NS}String, ${NS}Json>::create(); ${write} return ${NS}Json(o_); }`,
    ];
  }

  /** whether `body` modifies the value `sym` names in place (member writes, ++, set / copy / normalize / setFromEuler) */
  protected mutatesInPlace(body: TS.Node, sym: TS.Symbol): boolean {
    const ts = this.ts;
    const rootIs = (e: TS.Expression): boolean => {
      while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
      if (!ts.isPropertyAccessExpression(e)) return false;
      let r: TS.Expression = e;
      while (ts.isPropertyAccessExpression(r) || ts.isParenthesizedExpression(r) || ts.isNonNullExpression(r)) r = r.expression;
      return ts.isIdentifier(r) && this.checker.getSymbolAtLocation(r) === sym;
    };
    let found = false;
    const visit = (n: TS.Node): void => {
      if (found) return;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && rootIs(n.left)) found = true;
      else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) && rootIs(n.operand)) found = true;
      else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && this.profile.inPlaceMethods.includes(n.expression.name.text)) {
        let r: TS.Expression = n.expression.expression;
        while (ts.isParenthesizedExpression(r) || ts.isNonNullExpression(r)) r = r.expression;
        if ((ts.isIdentifier(r) && this.checker.getSymbolAtLocation(r) === sym) || rootIs(r)) found = true;
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
    return found;
  }

  /** a lifecycle / message method of a script class (classMessageArgs: only for classes on that script base) */
  protected isLifecycle(name: string, ci: ClassInfo): boolean {
    return this.lifecycleSet.has(name) || this.messageArgOf(name, ci) !== undefined;
  }

  /** argument types of a message for a class: its script base's classMessageArgs entry, else messageArgs ([] = none) */
  protected messageArgOf(name: string, ci: ClassInfo | null): string | string[] | undefined {
    const byBase = this.profile.classMessageArgs;
    if (byBase && ci) {
      const b = this.engineBaseOf(ci.node);
      const o = b ? byBase[b] : undefined;
      if (o && Object.prototype.hasOwnProperty.call(o, name)) return o[name];
    }
    return this.profile.messageArgs[name];
  }

  /** parameters of a lifecycle / message override (the script base's virtual signature) */
  protected messageParams(m: { name: string; params: { cpp: string }[]; messageArg?: string | string[] }): string {
    const arg = m.messageArg ?? this.profile.messageArgs[m.name];
    if (!arg) return '';
    // a number (UE Tick(DeltaSeconds)): by value; an engine object (Pia onCollisionEnter(Collision)): <ns>Arg by const reference
    const one = (a: string, i: number) => {
      const name = m.params[i] ? ' ' + m.params[i].cpp : '';
      return PRIMITIVE_MESSAGE_ARGS.has(a) ? `${a}${name}` : `const ${NS}${a}&${name}`;
    };
    return Array.isArray(arg) ? arg.map(one).join(', ') : one(arg, 0);
  }

  protected methodInfo(node: TS.MethodDeclaration | TS.FunctionDeclaration, name: string, ci: ClassInfo | null): MethodInfo | null {
    const ts = this.ts;
    const tparams = (node.typeParameters ?? []).map((p) => p.name.text);
    const isStatic = this.hasModifier(node, ts.SyntaxKind.StaticKeyword);
    const isAsync = this.hasModifier(node, ts.SyntaxKind.AsyncKeyword);
    const kind = node.asteriskToken ? 'gen' : isAsync ? 'async' : 'normal';
    const params = node.parameters.map((p) => this.paramInfo(p));
    const sig = this.checker.getSignatureFromDeclaration(node);
    let ret: CType;
    if (kind === 'gen') ret = T.generator;
    else if (kind === 'async') {
      const r = sig ? this.checker.getAwaitedType(sig.getReturnType()) : undefined;
      ret = T.task;
      if (r && !(r.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined))) {
        const v = this.mapType(r, node.name ?? node, `result of ${name}()`);
        if (v.k !== 'error') ret = { k: 'task', ret: v };
      }
    } else ret = sig ? this.mapType(sig.getReturnType(), node.name ?? node, `return type of ${name}()`) : T.void;
    // a module function returning only bitwise results (hashes): int32_t, exact (a float keeps 24 bits)
    if (!ci && kind === 'normal' && !tparams.length && ret.k === 'float' && ts.isFunctionDeclaration(node) && this.returnsBitwiseInt(node)) ret = T.int;
    const lifecycle = !!ci?.isScript && this.isLifecycle(name, ci) && !isStatic;
    if (lifecycle && kind === 'gen') this.error(node.name ?? node, `${name}() as a generator is not supported: call this.startCoroutine(...) from ${name}() instead`);
    const arg = lifecycle ? this.messageArgOf(name, ci) : undefined;
    if (lifecycle && arg) {
      // messages with arguments: (other) or no parameter; an engine object is taken as `const <ns><Arg>&`
      if (kind !== 'normal') this.error(node.name ?? node, `${name}() must be a plain method (no async / generator)`);
      const args = Array.isArray(arg) ? arg : [arg];
      if (params.length > args.length) this.error(node.parameters[args.length], `${name}() takes ${args.length === 1 ? 'one parameter' : `${args.length} parameters`} (${args.join(', ')})`);
      args.forEach((a, i) => {
        const p = params[i];
        if (!p) return;
        const argOk = (t: CType) => (PRIMITIVE_MESSAGE_ARGS.has(a) ? (a === 'bool' ? t.k === 'bool' : isNumeric(t)) : t.k === 'handle' && t.name === a);
        if (!argOk(p.t) && p.t.k !== 'error') this.error(node.parameters[i], `${name}(): ${args.length > 1 ? `parameter ${i + 1}` : 'the parameter'} is a ${PRIMITIVE_MESSAGE_ARGS.has(a) ? (a === 'bool' ? 'boolean' : 'number') : a}`);
        // a number parameter is passed as the C++ type of the base's virtual (float / int32_t)
        if (PRIMITIVE_MESSAGE_ARGS.has(a) && a !== 'bool') p.t = a === 'float' || a === 'double' ? T.float : T.int;
      });
    } else if (lifecycle && params.length) this.error(node.name ?? node, `${name}() takes no parameters`);
    if (tparams.length && kind !== 'normal') this.error(node.name ?? node, 'generic generator / async methods are not supported');
    if (tparams.length && lifecycle) this.error(node.name ?? node, `${name}() cannot be generic`);
    return { name, cpp: cppIdent(name), tparams, node, isStatic, params, ret, kind, virtual: false, override: false, lifecycle, messageArg: arg };
  }

  // ---------------------------------------------------------------- emission of declarations

  protected emitDecl(info: DeclInfo): void {
    switch (info.kind) {
      case 'iface': return this.emitIface(info);
      case 'class': return this.emitClass(info);
      case 'enum': return this.emitEnum(info);
      case 'func': return this.emitFunction(info);
      case 'var': return this.emitVar(info);
    }
  }

  /** C++ type arguments of a generic type reference (none for plain types). */
  typeArgsOf(t: TS.Type, node: TS.Node, what: string): CType[] {
    const args = (t as TS.TypeReference).typeArguments ?? [];
    return args.map((a, i) => this.mapType(a, node, `type argument ${i + 1} of ${what}`));
  }

  analyzeIface(ii: IfaceInfo): void {
    if (ii.analyzed) return;
    ii.analyzed = true;
    const ts = this.ts;
    const d = ii.node;
    ii.tparams = (d.typeParameters ?? []).map((p) => p.name.text);
    for (const h of d.heritageClauses ?? []) {
      for (const e of h.types) {
        const t = this.mapType(this.checker.getTypeAtLocation(e), e, 'base interface');
        if (t.k === 'iface') ii.bases.push({ info: t.iface.info as IfaceInfo, t });
        else if (t.k !== 'error') this.error(e, 'an interface can only extend project interfaces');
      }
    }
    for (const mem of d.members) {
      if (ts.isMethodSignature(mem)) {
        if (!ts.isIdentifier(mem.name)) { this.error(mem, 'computed interface member names are not supported'); continue; }
        if (mem.typeParameters?.length) { this.error(mem, 'generic interface methods are not supported'); continue; }
        if (ii.members.some((x) => x.name === mem.name.getText())) { this.error(mem, 'overloaded interface methods are not supported'); continue; }
        const sig = this.checker.getSignatureFromDeclaration(mem);
        const params = mem.parameters.map((p) => this.paramInfo(p));
        const ret = sig ? this.mapType(sig.getReturnType(), mem.name, `return type of ${mem.name.getText()}()`) : T.void;
        ii.members.push({ kind: 'method', name: mem.name.getText(), cpp: cppIdent(mem.name.getText()), params, ret, readonly: false, node: mem });
      } else if (ts.isPropertySignature(mem)) {
        if (!ts.isIdentifier(mem.name)) { this.error(mem, 'computed interface member names are not supported'); continue; }
        const t = this.typeOfNode(mem.name, `property '${mem.name.getText()}'`);
        if (mem.questionToken && !isNullable(t) && t.k !== 'error') this.error(mem, `optional property '${mem.name.getText()}' (${describe(t)}) has no undefined in C++`);
        const ro = !!(ts.getModifiers(mem) ?? []).some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword);
        ii.members.push({ kind: 'prop', name: mem.name.getText(), cpp: cppIdent(mem.name.getText()), params: [], ret: t, readonly: ro, node: mem });
      } else {
        this.error(mem, 'interfaces can declare methods and properties only (call / index signatures are not supported)');
      }
    }
  }

  protected readonly ifaceDefs = new Map<IfaceInfo, string>();
  /** definitions of templates (generic classes / methods / functions): in the header */
  protected readonly templateDefs: string[] = [];

  /** `template <class T>` lines of a definition (class, then method) */
  protected templatePrefix(ci: ClassInfo | null, m: MethodInfo | null): string {
    let p = '';
    if (ci?.tparams.length) p += `template <${ci.tparams.map((x) => `class ${x}`).join(', ')}>\n`;
    if (m?.tparams?.length) p += `template <${m.tparams.map((x) => `class ${x}`).join(', ')}>\n`;
    return p;
  }

  /** a definition: the .cpp, or the header for templates */
  protected pushDef(ci: ClassInfo | null, m: MethodInfo | null, text: string): void {
    const p = this.templatePrefix(ci, m);
    if (p) this.templateDefs.push(p + text);
    else this.methodDefs.push(text);
  }

  /** the class name inside its own definitions (`Box<T>` for generic classes) */
  protected selfCpp(ci: ClassInfo): string {
    const cpp = ci.cpp.replace(/^::/, '');
    return ci.tparams.length ? `${cpp}<${ci.tparams.join(', ')}>` : cpp;
  }

  /**
   * Type arguments of a call to a generic method / function: explicit ones, else inferred from the
   * resolved signature (parameters and return type matched against the declaration).
   */
  callTypeArgs(decl: TS.SignatureDeclaration, call: TS.CallExpression | TS.NewExpression, tparams: string[]): CType[] | null {
    const ts = this.ts;
    if (call.typeArguments?.length) return call.typeArguments.map((n) => this.typeOfNode(n, 'type argument'));
    const sig = this.checker.getResolvedSignature(call);
    if (!sig) return null;
    const bound = new Map<string, TS.Type>();
    const infer = (tn: TS.TypeNode | undefined, it: TS.Type | undefined): void => {
      if (!tn || !it) return;
      if (ts.isTypeReferenceNode(tn)) {
        const n = tn.typeName.getText();
        if (tparams.includes(n) && !tn.typeArguments) {
          if (!bound.has(n)) bound.set(n, it);
          return;
        }
        const args = (it as TS.TypeReference).typeArguments ?? [];
        tn.typeArguments?.forEach((a, i) => infer(a, args[i]));
        return;
      }
      if (ts.isArrayTypeNode(tn)) {
        const args = (it as TS.TypeReference).typeArguments ?? [];
        infer(tn.elementType, args[0]);
        return;
      }
      if (ts.isUnionTypeNode(tn)) {
        const parts = it.isUnion() ? it.types.filter((x) => !(x.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))) : [it];
        const nodes = tn.types.filter((x) => !(x.kind === ts.SyntaxKind.NullKeyword || x.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isLiteralTypeNode(x) && x.literal.kind === ts.SyntaxKind.NullKeyword)));
        if (nodes.length === 1 && parts.length === 1) infer(nodes[0], parts[0]);
        return;
      }
      if (ts.isFunctionTypeNode(tn)) {
        const cs = it.getCallSignatures()[0];
        if (!cs) return;
        tn.parameters.forEach((p, i) => infer(p.type, cs.parameters[i] ? this.checker.getTypeOfSymbolAtLocation(cs.parameters[i], call) : undefined));
        infer(tn.type, cs.getReturnType());
      }
    };
    decl.parameters.forEach((p, i) => {
      const ps = sig.parameters[i];
      if (ps) infer(p.type, this.checker.getTypeOfSymbolAtLocation(ps, call));
    });
    infer(decl.type, sig.getReturnType());
    const out: CType[] = [];
    for (const n of tparams) {
      const t = bound.get(n);
      if (!t) {
        this.error(call, `cannot infer the type argument ${n}: pass it explicitly (f<number>(...))`);
        return null;
      }
      out.push(this.mapType(t, call, `type argument ${n}`));
    }
    return out;
  }

  protected emitIface(ii: IfaceInfo): void {
    this.analyzeIface(ii);
    const name = cppIdent(ii.name);
    const bases = [`public virtual ${NS}IObject`, ...ii.bases.map((b) => `public virtual ${classCpp((b.t as Extract<CType, { k: 'iface' }>).iface.cpp, (b.t as Extract<CType, { k: 'iface' }>).targs)}`)];
    const lines: string[] = [];
    if (ii.tparams.length) lines.push(`template <${ii.tparams.map((p) => `class ${p}`).join(', ')}>`);
    lines.push(`class ${name} : ${bases.join(', ')} {`);
    lines.push('public:');
    for (const m of ii.members) {
      if (m.kind === 'method') lines.push(`    virtual ${cppType(m.ret)} ${m.cpp}(${m.params.map((p) => `${cppParamType(p.t)} ${p.cpp}`).join(', ')}) = 0;`);
      else {
        lines.push(`    virtual ${cppType(m.ret)} ${m.cpp}_get_() = 0;`);
        if (!m.readonly) lines.push(`    virtual void ${m.cpp}_set_(${cppParamType(m.ret)} v_) = 0;`);
      }
    }
    lines.push('protected:');
    lines.push(`    ~${name}() = default;`);
    lines.push('};');
    this.ifaceDefs.set(ii, lines.join('\n'));
  }

  /** Every interface a class implements (its own and its bases', interfaces' bases flattened) with the instantiated C++ type. */
  allInterfaces(ci: ClassInfo, inherited: boolean): { info: IfaceInfo; t: CType; cppT: string; id: number }[] {
    const out: { info: IfaceInfo; t: CType; cppT: string; id: number }[] = [];
    const add = (info: IfaceInfo, t: CType) => {
      const it = t as Extract<CType, { k: 'iface' }>;
      const cppT = classCpp(it.iface.cpp, it.targs);
      if (out.some((x) => x.cppT === cppT)) return;
      out.push({ info, t, cppT, id: info.id });
      this.analyzeIface(info);
      const map = this.tparamMap(info.tparams, it.targs);
      for (const b of info.bases) add(b.info, this.subst(b.t, map));
    };
    if (inherited) for (let b = ci.base; b; b = b.base) for (const i of b.ifaces) add(i.info, i.t);
    for (const i of ci.ifaces) add(i.info, i.t);
    return out;
  }

  /** type parameter → type argument */
  tparamMap(params: string[], args?: CType[]): Map<string, CType> {
    const m = new Map<string, CType>();
    params.forEach((p, i) => { if (args?.[i]) m.set(p, args[i]); });
    return m;
  }

  /** a type with type parameters replaced */
  subst(t: CType, map: Map<string, CType>): CType {
    if (!map.size) return t;
    switch (t.k) {
      case 'tparam': return map.get(t.name) ?? t;
      case 'array': return { k: 'array', elem: this.subst(t.elem, map) };
      case 'set': return { k: 'set', elem: this.subst(t.elem, map) };
      case 'map': return { k: 'map', key: this.subst(t.key, map), val: this.subst(t.val, map) };
      case 'func': return { k: 'func', params: t.params.map((p) => this.subst(p, map)), ret: this.subst(t.ret, map) };
      case 'class': return t.targs ? { ...t, targs: t.targs.map((a) => this.subst(a, map)) } : t;
      case 'iface': return t.targs ? { ...t, targs: t.targs.map((a) => this.subst(a, map)) } : t;
      case 'event': return { k: 'event', args: t.args.map((a) => this.subst(a, map)) };
      default: return t;
    }
  }

  /**
   * The members a class adds to implement its interfaces: property getters / setters over its
   * fields or accessors, forwarders to methods inherited from a base that doesn't implement the
   * interface. Checks that every member exists with the interface's C++ signature.
   * Returns [declarations (class body), definitions].
   */
  protected interfaceImpl(ci: ClassInfo): [string[], string[]] {
    const decls: string[] = [], defs: string[] = [];
    const own = this.allInterfaces(ci, false);
    if (!own.length) return [decls, defs];
    const inheritedSet = new Set(ci.base ? this.allInterfaces(ci.base, true).map((x) => x.cppT) : []);
    const done = new Set<string>();
    const cls = ci.cpp.replace(/^::/, '');
    for (const it of own) {
      if (inheritedSet.has(it.cppT)) continue; // the base class implements it already
      const map = this.tparamMap(it.info.tparams, (it.t as Extract<CType, { k: 'iface' }>).targs);
      for (const m of it.info.members) {
        if (done.has(m.name)) continue;
        done.add(m.name);
        if (m.kind === 'method') {
          const params = m.params.map((p) => this.subst(p.t, map));
          const ret = this.subst(m.ret, map);
          const sigOf = (ps: CType[], r: CType) => `${cppType(r)}(${ps.map(cppParamType).join(', ')})`;
          const found = this.findMethod(ci, m.name, false);
          if (!found) {
            this.error(ci.node.name ?? ci.node, `'${ci.name}' implements ${it.info.name} but has no method ${m.name}()`);
            continue;
          }
          const fsig = sigOf(found.params.map((p) => p.t), found.ret);
          if (fsig !== sigOf(params, ret)) {
            this.error(found.node.name ?? found.node, `${ci.name}.${m.name}: its C++ signature ${fsig} differs from ${it.info.name}.${m.name} ${sigOf(params, ret)} (use the interface's parameter / return types)`);
            continue;
          }
          if (found.kind !== 'normal') this.error(found.node.name ?? found.node, `${ci.name}.${m.name}: generator / async methods cannot implement an interface method`);
          if (!ci.methods.includes(found)) {
            // inherited from a base that doesn't implement the interface: forward
            const owner = this.ownerClassOf(ci, found);
            const ps = params.map((p, i) => `${cppParamType(p)} a${i}`).join(', ');
            decls.push(`${cppType(ret)} ${m.cpp}(${ps}) override;`);
            defs.push(`${cppType(ret)} ${cls}::${m.cpp}(${ps}) { return ${owner.cpp}::${found.cpp}(${params.map((_, i) => `a${i}`).join(', ')}); }`);
          } else {
            found.override = true;
          }
        } else {
          const t = this.subst(m.ret, map);
          const field = ci.fields.find((x) => x.name === m.name) ?? this.inheritedField(ci, m.name);
          const acc = field ? undefined : this.findAccessor(ci, m.name, false);
          // a member of the engine's script base (Pia: MonoBehaviour.gameObject)
          const eng = field || acc ? undefined : this.engineBaseProperty(ci, m.name);
          if (eng && m.readonly) {
            if (cppType(eng.t) !== cppType(t)) {
              this.error(ci.node.name ?? ci.node, `${ci.name}.${m.name}: ${describe(eng.t)} differs from ${it.info.name}.${m.name} (${describe(t)})`);
              continue;
            }
            decls.push(`${cppType(t)} ${m.cpp}_get_() override;`);
            defs.push(`${cppType(t)} ${cls}::${m.cpp}_get_() { return ${eng.c}; }`);
            continue;
          }
          if (!field && !acc) {
            this.error(ci.node.name ?? ci.node, `'${ci.name}' implements ${it.info.name} but has no field / accessor '${m.name}'`);
            continue;
          }
          const ft = field ? field.t : acc!.t;
          if (cppType(ft) !== cppType(t)) {
            this.error(ci.node.name ?? ci.node, `${ci.name}.${m.name}: ${describe(ft)} differs from ${it.info.name}.${m.name} (${describe(t)})`);
            continue;
          }
          decls.push(`${cppType(t)} ${m.cpp}_get_() override;`);
          defs.push(`${cppType(t)} ${cls}::${m.cpp}_get_() { return ${field ? field.cpp : `${acc!.cpp}()`}; }`);
          if (!m.readonly) {
            if (acc && !acc.setter) this.error(ci.node.name ?? ci.node, `${ci.name}.${m.name}: ${it.info.name} needs a setter`);
            decls.push(`void ${m.cpp}_set_(${cppParamType(t)} v_) override;`);
            defs.push(`void ${cls}::${m.cpp}_set_(${cppParamType(t)} v_) { ${field ? `${field.cpp} = v_;` : acc?.setter ? `${acc.setCpp}(v_);` : ''} }`);
          }
        }
      }
    }
    return [decls, defs];
  }

  /** the class statically implements the interface (`implements`, through its bases or base interfaces) */
  implementsIface(ci: ClassInfo | null, t: CType): boolean {
    if (!ci || t.k !== 'iface') return false;
    // a class used before the compiler reached its declaration (lowered object literals: declared at the end of the file)
    for (let c: ClassInfo | null = ci; c; c = c.base) this.analyzeClass(c);
    const want = classCpp(t.iface.cpp, t.targs);
    return this.allInterfaces(ci, true).some((x) => x.cppT === want);
  }

  protected emitEnum(e: EnumInfo): void {
    const name = cppIdent(e.name);
    const lines: string[] = [];
    if (e.ref.isString) {
      lines.push(`struct ${name} {`);
      for (const [k, v] of e.ref.members) lines.push(`    inline static const ${NS}String ${cppIdent(k)} = ${strLit(String(v))};`);
      lines.push('};');
    } else {
      lines.push(`struct ${name} {`);
      lines.push(`    enum Value : int32_t { ${[...e.ref.members].map(([k, v]) => `${cppIdent(k)} = ${intLit(Number(v))}`).join(', ')} };`);
      lines.push(`    static const char* const* names() { static const char* const n[] = {${[...e.ref.members.keys()].map(cString).join(', ')}}; return n; }`);
      lines.push('};');
    }
    this.enumDefs.push({ e, text: lines.join('\n') });
  }

  /** C++ name of a module variable: a constant merged with an interface / type of the same name gets a `_` (C++ has one namespace) */
  protected varLocal(d: TS.VariableDeclaration): string {
    const ts = this.ts;
    const name = (d.name as TS.Identifier).text;
    const sym = this.checker.getSymbolAtLocation(d.name);
    const merged = !!sym?.declarations?.some((x) => ts.isInterfaceDeclaration(x) || ts.isClassDeclaration(x) || ts.isTypeAliasDeclaration(x) || ts.isEnumDeclaration(x));
    return cppIdent(name) + (merged ? '_' : '');
  }

  protected emitVar(v: VarInfo): void {
    const ts = this.ts;
    const d = v.node;
    if (!d.initializer) this.error(d, `module variable '${v.name}' needs an initializer`);
    v.t = this.typeOfNode(d.name, `'${v.name}'`);
    const ctx = this.newFn('init', null, false, T.void, d);
    const prev = this.fn;
    this.fn = ctx;
    const init = d.initializer ? this.coerce(this.expr(d.initializer, v.t), v.t, d.initializer) : zeroValue(v.t);
    this.fn = prev;
    // a `const` value object that code changes in place (`const Scratch = new FVector()` + `Scratch.Set(...)`: the binding
    // is const in TypeScript, the object is not) stays mutable in C++
    const sym = ts.isIdentifier(d.name) ? this.checker.getSymbolAtLocation(d.name) : undefined;
    const mutated = v.t.k === 'value' && !!sym && this.program.getSourceFiles().some((sf) => this.isProjectFile(sf) && this.mutatesInPlace(sf, sym));
    const constQ = v.isConst && !mutated && (v.t.k === 'float' || v.t.k === 'int' || v.t.k === 'bool' || v.t.k === 'value' || v.t.k === 'string' || v.t.k === 'enum') ? 'const ' : '';
    const local = this.varLocal(d);
    const early = v.t.k === 'float' || v.t.k === 'int' || v.t.k === 'bool' || v.t.k === 'string' || v.t.k === 'enum';
    this.protos.push({ m: v.module, text: `extern ${constQ}${cppType(v.t)} ${local};`, early });
    // GCC statement expressions aren't allowed at namespace scope: such initializers run inside a lambda
    const initC = init.includes('({') ? `[]() -> ${cppType(v.t)} { return ${init}; }()` : init;
    this.varDefs.push(`namespace game { namespace ${v.module.nsName} { ${constQ}${cppType(v.t)} ${local} = ${initC}; } }`);
    void ts;
  }

  private moduleInitsDone = false;

  /** statements run when a module loads (not declarations / imports / 'use strict') */
  protected isModuleInitStatement(st: TS.Statement): boolean {
    const ts = this.ts;
    if (ts.isExpressionStatement(st)) return !ts.isStringLiteral(st.expression);
    return ts.isIfStatement(st) || ts.isForStatement(st) || ts.isForOfStatement(st) || ts.isForInStatement(st) || ts.isWhileStatement(st) || ts.isDoStatement(st) || ts.isBlock(st) || ts.isTryStatement(st) || ts.isSwitchStatement(st);
  }

  /**
   * Top-level statements of the project's modules (`ProjectLifetimeScope.configure(...)`): one `moduleInit_()` per
   * module, registered with `macros.moduleInit` (the runtime runs them in file order before the first scene; module
   * variables are initialized before that).
   */
  protected emitModuleInits(): void {
    const macro = this.profile.macros.moduleInit;
    if (!macro || this.moduleInitsDone) return;
    this.moduleInitsDone = true;
    for (const file of this.opts.files) {
      const sf = this.program.getSourceFile(path.resolve(file));
      if (!sf) continue;
      const stmts = sf.statements.filter((st) => this.isModuleInitStatement(st));
      if (!stmts.length) continue;
      const m = this.moduleOf(sf);
      const prev = this.fn;
      this.fn = this.newFn('func', null, true, T.void, sf);
      for (const st of stmts) this.prepareBody(st);
      const o = new Out();
      o.line(`void ${m.ns.replace(/^::/, '')}::moduleInit_() {`);
      o.indent(1);
      for (const st of stmts) this.stmt(st, o);
      o.indent(-1);
      o.line('}');
      this.fn = prev;
      this.protos.push({ m, text: 'void moduleInit_();' });
      this.methodDefs.push(o.text());
      this.registers.push(`namespace game { namespace ${m.nsName} { ${macro}(moduleInit_) } }`);
    }
  }

  protected emitFunction(f: FuncInfo): void {
    const m = this.methodInfo(f.node, f.name, null);
    if (!m) return;
    f.m = m;
    const local = cppIdent(f.name);
    const params = m.params.map((p) => `${p.byRef ? `${cppType(p.t)}&` : cppParamType(p.t)} ${p.cpp}${p.init ? ' = ' + this.defaultArg(p) : ''}`).join(', ');
    this.protos.push({ m: f.module, text: `${this.templatePrefix(null, m).replace(/\n/g, ' ')}${cppType(m.ret)} ${local}(${params});` });
    const body = this.emitBody(m, null, `${f.module.ns.replace(/^::/, '')}::${local}`, `${f.module.ns}::${local}`);
    this.pushDef(null, m, body);
  }

  /** whether an expression reads `this` (outside nested functions / classes) */
  usesThis(e: TS.Node): boolean {
    const ts = this.ts;
    let found = false;
    const visit = (n: TS.Node): void => {
      if (found) return;
      if (n.kind === ts.SyntaxKind.ThisKeyword) found = true;
      else if (!ts.isFunctionExpression(n) && !ts.isFunctionDeclaration(n) && !ts.isClassLike(n)) ts.forEachChild(n, visit);
    };
    visit(e);
    return found;
  }

  /**
   * A default parameter value compiled inside a method of `ci` (it may read `this` unless static) where the
   * parameters `before` are in scope (`roomId = content.rules.startRoom`) under their C++ names or `as` codes.
   */
  protected defaultArgIn(p: ParamInfo, ci: ClassInfo | null, self?: string, before: ParamInfo[] = [], isStatic = false, as?: string[]): string {
    const prev = this.fn;
    this.fn = ci && !isStatic ? this.newFn('method', ci, false, T.void, p.node) : this.newFn('init', ci, true, T.void, p.node);
    if (self) this.fn.self = self;
    before.forEach((q, i) => {
      if (q.sym) this.fn.locals.set(q.sym, { cpp: as ? `(${as[i]})` : q.cpp, t: q.t, isParam: true, aliased: false, escapedAt: -1, fn: this.fn });
    });
    const s = this.coerce(this.expr(p.init!, p.t), p.t, p.init!);
    this.fn = prev;
    return s;
  }

  /** queues the project declarations an expression names (module variables / functions / classes) */
  protected requireNamed(e: TS.Node): void {
    const ts = this.ts;
    const visit = (n: TS.Node): void => {
      if (ts.isIdentifier(n)) {
        const d = this.declOf(this.resolveSymbol(n));
        if (d && this.isProjectFile(d.getSourceFile()) && (ts.isVariableDeclaration(d) ? ts.isSourceFile(d.parent.parent.parent) : ts.isClassDeclaration(d) || ts.isFunctionDeclaration(d) || ts.isEnumDeclaration(d))) this.require(d);
      }
      ts.forEachChild(n, visit);
    };
    visit(e);
  }

  /** whether a default value reads one of the function's parameters (`b = a.x`) */
  usesParams(e: TS.Node, params: ParamInfo[]): boolean {
    const ts = this.ts;
    const syms = new Set(params.map((x) => x.sym).filter((x) => !!x));
    if (!syms.size) return false;
    let found = false;
    const visit = (n: TS.Node): void => {
      if (found) return;
      if (ts.isIdentifier(n)) {
        const sym = this.valueSymbol(n);
        if (sym && syms.has(sym)) found = true;
      } else if (!ts.isFunctionExpression(n) && !ts.isFunctionDeclaration(n) && !ts.isClassLike(n)) ts.forEachChild(n, visit);
    };
    visit(e);
    return found;
  }

  /** a default that can't be a C++ default argument: it reads `this` (instance members) or another parameter */
  protected forwardedDefault(p: ParamInfo, params: ParamInfo[], isStatic: boolean): boolean {
    return !!p.init && ((!isStatic && this.usesThis(p.init)) || this.usesParams(p.init, params));
  }

  protected defaultArg(p: ParamInfo): string {
    const prev = this.fn;
    this.fn = this.newFn('init', null, true, T.void, p.node);
    const s = this.coerce(this.expr(p.init!, p.t), p.t, p.init!);
    this.fn = prev;
    return s;
  }

  protected emitClass(ci: ClassInfo): void {
    this.analyzeClass(ci);
    if (ci.native) {
      if (!ci.native.header) this.error(ci.node.name ?? ci.node, `script class '${ci.name}' is implemented natively (Assets/Plugins/3DS) but generated code references it: add Assets/Plugins/3DS/${ci.name}.h declaring the class`);
      return;
    }
    const ts = this.ts;
    const name = cppIdent(ci.name);
    const ctorParams = ci.ctor ? ci.ctorParams : ci.base && !ci.isScript ? this.inheritedCtorParams(ci) : [];
    const serialized = ci.fields.filter((f) => f.serialized && this.isSerializable(f.t));
    // default values are compiled at assembly time too: what they name (module constants) must be queued now
    for (const p of [...ctorParams, ...ci.methods.flatMap((m) => m.params)]) if (p.init) this.requireNamed(p.init);
    // the declaration is built at assembly time: virtual / override flags depend on subclasses analyzed later
    this.classDefs.set(ci, () => {
    const h = new Out();
    const baseCpp = ci.base ? ci.base.cpp : ci.isScript ? `${NS}${this.engineBaseOf(ci.node)}` : ci.isBehaviour ? `${NS}${this.profile.behaviourBase}` : ci.engineBase && !ci.base ? this.profile.engineBases![ci.engineBase].cpp : ci.isError ? `${NS}ErrorObject` : `${NS}RefObject`;
    // a generic base class: its type arguments (class B<T> extends A<T>)
    let baseTCpp: string | null = null;
    if (ci.base?.tparams.length) {
      const he = ci.node.heritageClauses?.find((x) => x.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
      const bt = he ? this.mapType(this.checker.getTypeAtLocation(he), he, 'base class') : null;
      if (bt?.k === 'class') baseTCpp = classCpp(bt.cls.cpp, bt.targs);
    }
    const [implDecls, implDefs] = this.interfaceImpl(ci);
    for (const d of implDefs) this.methodDefs.push(d);
    const ifaceBases = ci.ifaces.map((i) => `, public virtual ${classCpp((i.t as Extract<CType, { k: 'iface' }>).iface.cpp, (i.t as Extract<CType, { k: 'iface' }>).targs)}`).join('');
    if (ci.tparams.length) h.line(`template <${ci.tparams.map((x) => `class ${x}`).join(', ')}>`);
    h.line(`class ${name} : public ${baseTCpp ?? baseCpp}${ifaceBases} {`);
    h.indent(1);
    const eb = this.engineScriptBase(ci);
    if (ci.isScript) h.line(ci.base ? `${this.profile.macros.scriptBase}(${name}, ${ci.base.cpp})` : eb ? `${this.profile.macros.scriptBase}(${name}, ${NS}${eb})` : `${this.profile.macros.script}(${name})`);
    h.indent(-1);
    h.line('public:');
    h.indent(1);
    if (ctorParams.some((p) => this.forwardedDefault(p, ctorParams, true))) {
      // a default reading another parameter: the full constructor + delegating ones per omitted trailing count
      h.line(`${name}(${ctorParams.map((p) => `${cppParamType(p.t)} ${p.cpp}`).join(', ')});`);
      let first = ctorParams.length;
      while (first > 0 && ctorParams[first - 1].init) first--;
      for (let k = first; k < ctorParams.length; k++) {
        const call = ctorParams.map((p, i) => (i < k ? p.cpp : this.defaultArgIn(p, ci, undefined, ctorParams.slice(0, k), true))).join(', ');
        // defined out of line: a default may read members of classes defined later in the header
        const ps = ctorParams.slice(0, k).map((p) => `${cppParamType(p.t)} ${p.cpp}`).join(', ');
        h.line(`${name}(${ps});`);
        this.pushDef(ci, null, `${this.selfCpp(ci)}::${name}(${ps}) : ${name}(${call}) {}`);
      }
    } else h.line(`${name}(${ctorParams.map((p) => `${cppParamType(p.t)} ${p.cpp}${p.init ? ' = ' + this.defaultArg(p) : ''}`).join(', ')});`);
    h.line(`${NS}RefObject::ConstructGuard guard_{this};  // before the fields: their initializers may pass this around`);
    for (const f of ci.fields) h.line(`${cppType(f.t)} ${f.cpp}${f.t.k === 'error' ? '' : '{}'};`);
    for (const f of ci.statics) h.line(`static ${cppType(f.t)} ${f.cpp};`);
    if (this.jsonClasses.has(ci)) for (const l of this.jsonMembers(ci, name)) h.line(l);
    for (const m of ci.methods) {
      const firstThisDefault = m.lifecycle || m.tparams?.length ? -1 : m.params.findIndex((p) => this.forwardedDefault(p, m.params, m.isStatic));
      if (firstThisDefault >= 0) {
        // the full signature without defaults + one inline overload per omitted trailing argument count
        const decl = (p: ParamInfo) => `${p.byRef ? `${cppType(p.t)}&` : cppParamType(p.t)} ${p.cpp}`;
        const pre = m.isStatic ? 'static ' : m.virtual || m.override ? 'virtual ' : '';
        h.line(`${pre}${cppType(m.ret)} ${m.cpp}(${m.params.map(decl).join(', ')})${m.override ? ' override' : ''}${m.abstract ? ' = 0' : ''};`);
        let first = m.params.length;
        while (first > 0 && m.params[first - 1].init) first--;
        for (let k = first; k < m.params.length; k++) {
          const call = m.params.map((p, i) => (i < k ? p.cpp : this.defaultArgIn(p, ci, undefined, m.params.slice(0, k), m.isStatic))).join(', ');
          const ps = m.params.slice(0, k).map(decl).join(', ');
          h.line(`${m.isStatic ? 'static ' : ''}${cppType(m.ret)} ${m.cpp}(${ps});`);
          this.pushDef(ci, null, `${cppType(m.ret)} ${this.selfCpp(ci)}::${m.cpp}(${ps}) { return ${m.cpp}(${call}); }`);
        }
        continue;
      }
      const params = m.params.map((p) => `${p.byRef ? `${cppType(p.t)}&` : cppParamType(p.t)} ${p.cpp}${p.init ? ' = ' + this.defaultArg(p) : ''}`).join(', ');
      if (m.lifecycle) {
        h.line(`void ${m.cpp}(${this.messageParams(m)}) override;`);
        if (m.kind === 'async') h.line(`${NS}Task ${m.cpp}_async_();`);
        continue;
      }
      if (m.tparams?.length) {
        if (m.virtual || m.override) this.error(m.node.name ?? m.node, `generic method ${m.name}() cannot be overridden (C++ member templates are not virtual)`);
        h.line(`template <${m.tparams.map((x) => `class ${x}`).join(', ')}> ${m.isStatic ? 'static ' : ''}${cppType(m.ret)} ${m.cpp}(${params});`);
        continue;
      }
      const pre = m.isStatic ? 'static ' : m.virtual || m.override ? 'virtual ' : '';
      h.line(`${pre}${cppType(m.ret)} ${m.cpp}(${params})${m.override ? ' override' : ''}${m.abstract ? ' = 0' : ''};`);
    }
    for (const a of ci.accessors) {
      const pre = a.isStatic ? 'static ' : a.virtual || a.override ? 'virtual ' : '';
      if (a.getter) h.line(`${pre}${cppType(a.t)} ${a.cpp}()${a.override ? ' override' : ''};`);
      if (a.setter) h.line(`${pre}void ${a.setCpp}(${cppParamType(a.t)} v_)${a.override ? ' override' : ''};`);
    }
    if (ci.isScript && serialized.length) h.line(`void deserialize(const ${NS}SerializedObject& f_) override;`);
    if (ci.isBehaviour) h.line(`void deserialize(const ${NS}SerializedValue& v_) override;`);
    else if (ci.serializable) h.line(`${ci.base ? 'virtual ' : ci.subclasses.length ? 'virtual ' : ''}void deserialize(const ${NS}SerializedValue& v_);`);
    if (ci.isBehaviour) for (const line of this.behaviourMembers(ci)) h.line(line);
    if (ci.engineBase) for (const line of this.engineBaseMembers(ci)) h.line(line);
    if (ci.isScript) for (const line of this.scriptMembers(ci)) h.line(line);
    if (this.dump && ci.isScript) h.line(`static void dump_(${NS}${this.profile.scriptRoot}* b_, ${NS}rt::Dump& d_);`);
    for (const line of this.castMembers(ci)) h.line(line);
    for (const line of implDecls) h.line(line);
    h.indent(-1);
    h.line('};');
    return h.text();
    });

    // ---- constructor
    const cpp = ci.cpp.replace(/^::/, '');
    let baseInitName: string | null = null;
    if (ci.base?.tparams.length) {
      const he = ci.node.heritageClauses?.find((x) => x.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
      const bt = he ? this.mapType(this.checker.getTypeAtLocation(he), he, 'base class') : null;
      if (bt?.k === 'class') baseInitName = classCpp(bt.cls.cpp, bt.targs);
    }
    const o = new Out();
    const ctx = this.newFn('ctor', ci, false, T.void, ci.ctor ?? ci.node);
    this.fn = ctx;
    for (const p of ctorParams) this.addParam(p);
    if (ci.ctor?.body) this.prepareBody(ci.ctor.body);
    const inits: string[] = [];
    let bodyStart = 0;
    if (ci.base && !ci.isScript) {
      const st = ci.ctor?.body?.statements[0];
      if (st && ts.isExpressionStatement(st) && ts.isCallExpression(st.expression) && st.expression.expression.kind === ts.SyntaxKind.SuperKeyword) {
        const baseParams = this.ctorParamsOf(ci.base);
        inits.push(`${ci.base.tparams.length ? (baseInitName ?? ci.base.cpp) : ci.base.cpp.split('::').pop()}(${this.args(st.expression.arguments, baseParams, st.expression)})`);
        bodyStart = 1;
      } else if (!ci.ctor && ctorParams.length) {
        inits.push(`${ci.base.cpp.split('::').pop()}(${ctorParams.map((p) => p.cpp).join(', ')})`);
      } else if (ci.ctor) {
        const sup = ci.ctor.body?.statements.findIndex((s) => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) && s.expression.expression.kind === ts.SyntaxKind.SuperKeyword) ?? -1;
        if (sup > 0) this.error(ci.ctor.body!.statements[sup], 'super(...) must be the first statement of the constructor');
      }
    } else if (ci.ctor?.body) {
      const st = ci.ctor.body.statements[0];
      if (st && ts.isExpressionStatement(st) && ts.isCallExpression(st.expression) && st.expression.expression.kind === ts.SyntaxKind.SuperKeyword) {
        bodyStart = 1;
        // super(message) of a class extending Error
        const a0 = st.expression.arguments[0];
        if (ci.isError && a0) inits.push(`ErrorObject(${this.coerce(this.expr(a0, T.string), T.string, a0)})`);
      }
    }
    for (const f of ci.fields) {
      if (f.paramProp) inits.push(`${f.cpp}(${cppIdent(f.name)})`);
      else if (f.init) inits.push(`${f.cpp}(${this.coerce(this.expr(f.init, f.t), f.t, f.init)})`);
    }
    o.line(`${this.selfCpp(ci)}::${name}(${ctorParams.map((p) => `${cppParamType(p.t)} ${p.cpp}`).join(', ')})${inits.length ? ' : ' + inits.join(', ') : ''} {`);
    o.indent(1);
    if (ci.ctor?.body) {
      for (const l of this.boxParams(ctorParams)) o.line(l);
      for (const p of ci.ctorParams) if (ts.isParameterPropertyDeclaration(p.node, ci.ctor)) { /* initialized above */ }
      ci.ctor.body.statements.slice(bodyStart).forEach((s) => this.stmt(s, o));
    }
    o.indent(-1);
    o.line('}');
    this.pushDef(ci, null, o.text());

    // ---- statics
    for (const f of ci.statics) {
      this.fn = this.newFn('init', ci, true, T.void, f.node);
      const init = f.init ? this.coerce(this.expr(f.init, f.t), f.t, f.init) : zeroValue(f.t);
      if (ci.tparams.length) this.templateDefs.push(`${this.templatePrefix(ci, null)}${cppType(f.t)} ${this.selfCpp(ci)}::${f.cpp} = ${init};`);
      else this.staticDefs.push(`${cppType(f.t)} ${cpp}::${f.cpp} = ${init};`);
    }

    // ---- methods
    if (ci.tparams.length) for (const m of ci.methods) if (m.kind !== 'normal') this.error(m.node.name ?? m.node, 'generator / async methods of generic classes are not supported');
    for (const m of ci.methods) if (!m.abstract) this.pushDef(ci, m, this.emitBody(m, ci, `${this.selfCpp(ci)}::${m.cpp}`, `${ci.name}_${m.name}`));
    for (const a of ci.accessors) {
      if (a.getter) {
        const m: MethodInfo = { name: a.name, cpp: a.cpp, node: a.getter as unknown as TS.MethodDeclaration, isStatic: a.isStatic, params: [], ret: a.t, kind: 'normal', virtual: false, override: false, lifecycle: false };
        this.pushDef(ci, null, this.emitBody(m, ci, `${this.selfCpp(ci)}::${a.cpp}`, `${ci.name}_get_${a.name}`));
      }
      if (a.setter) {
        const p = this.paramInfo(a.setter.parameters[0]);
        p.cpp = 'v_';
        const m: MethodInfo = { name: a.name, cpp: a.setCpp, node: a.setter as unknown as TS.MethodDeclaration, isStatic: a.isStatic, params: [p], ret: T.void, kind: 'normal', virtual: false, override: false, lifecycle: false };
        this.pushDef(ci, null, this.emitBody(m, ci, `${this.selfCpp(ci)}::${a.setCpp}`, `${ci.name}_set_${a.name}`));
      }
    }

    // ---- deserialize
    if ((ci.isScript && serialized.length) || ci.serializable) {
      const d = new Out();
      const src = ci.isScript ? 'f_' : `${NS}SerializedObject(v_)`;
      d.line(ci.isScript ? `void ${cpp}::deserialize(const ${NS}SerializedObject& f_) {` : `void ${cpp}::deserialize(const ${NS}SerializedValue& v_) {`);
      d.indent(1);
      if (ci.base && (ci.base.isScript ? ci.base.fields.some((f) => f.serialized) : ci.base.serializable)) d.line(`${ci.base.cpp}::deserialize(${ci.isScript ? 'f_' : 'v_'});`);
      else if (ci.isScript && this.engineScriptBase(ci)) d.line(`${NS}${this.engineScriptBase(ci)}::deserialize(f_);`);
      if (!ci.isScript) d.line(`${NS}SerializedObject f_(v_);`);
      for (const f of serialized) {
        if (f.enumNames && f.t.k === 'enum') d.line(`${NS}rt::readEnumNames(${ci.isScript ? 'f_' : 'f_'}, ${cString(f.name)}, ${f.cpp}, (const char* const[]){${f.enumNames.map(cString).join(', ')}}, ${f.enumNames.length});`);
        else d.line(`${NS}rt::read(f_, ${cString(f.name)}, ${f.cpp});`);
      }
      void src;
      d.indent(-1);
      d.line('}');
      this.methodDefs.push(d.text());
    }
    if (ci.serializable) for (const f of ci.fields) if (!this.isSerializable(f.t) && !f.name.startsWith('_') && f.t.k !== 'error') this.warn(f.node, `field '${f.name}' (${describe(f.t)}) is not read from scene data`);

    // ---- registration + dump
    if (ci.isBehaviour && !this.hasModifier(ci.node, ts.SyntaxKind.AbstractKeyword))
    {
      const r = this.behaviourRegistration(ci, cpp);
      if (r) this.registers.push(r);
    }
    if (ci.engineBase && !this.hasModifier(ci.node, ts.SyntaxKind.AbstractKeyword)) {
      const r = this.engineBaseRegistration(ci, cpp);
      if (r) this.registers.push(r);
    }
    if (ci.isScript) {
      this.registers.push(`namespace game { ${this.profile.macros.register}(${name}) }`);
      if (this.dump) {
        const d = new Out();
        d.line(`void ${cpp}::dump_(${NS}${this.profile.scriptRoot}* b_, ${NS}rt::Dump& d_) {`);
        d.indent(1);
        if (ci.base) d.line(`${ci.base.cpp}::dump_(b_, d_);`);
        d.line(`${name}* s_ = static_cast<${name}*>(b_);`);
        d.line('(void)s_;');
        for (const f of ci.fields) if (this.isDumpable(f.t)) d.line(`d_.field(${cString(f.name)}, s_->${f.cpp});`);
        d.indent(-1);
        d.line('}');
        this.methodDefs.push(d.text());
        this.dumpers.push(`{${cString(ci.name)}, &${cpp}::dump_}`);
      }
      this.emitReflection(ci);
    }
  }

  /**
   * The method / field tables of a script class (reflect.h): methods callable by name
   * (sendMessage, animation events, persistent calls of events / buttons) with the engine's
   * parameter kinds, and the numeric fields animation curves may drive.
   */
  protected emitReflection(ci: ClassInfo): void {
    const name = cppIdent(ci.name);
    const cls = ci.cpp;
    const id = `${ci.name.replace(/[^A-Za-z0-9_]/g, '_')}`;
    const lines: string[] = [];
    const methods: string[] = [];
    for (const m of ci.methods) {
      if (m.isStatic || m.name.startsWith('#')) continue;
      const conv: string[] = [];
      let ok = true;
      m.params.forEach((p, i) => {
        const c = this.argConv(p.t, i);
        if (!c) {
          ok = false;
          return;
        }
        conv.push(p.init ? `(n_ > ${i} ? ${c} : ${this.forwardedDefault(p, m.params, false) ? this.defaultArgIn(p, ci, `static_cast<${cls}*>(s_)`, m.params.slice(0, i), false, conv.slice(0, i)) : this.defaultArg(p)})` : c);
      });
      if (!ok) continue;
      // a message written without its parameter (`onCollisionEnter() {}`) still has it in C++ (messageParams)
      const msgArg = m.lifecycle ? (m.messageArg ?? this.profile.messageArgs[m.name]) : undefined;
      if (msgArg) while (conv.length < (Array.isArray(msgArg) ? msgArg.length : 1)) conv.push('{}');
      const fn = `rm_${id}_${m.cpp}`;
      const callName = m.lifecycle ? m.cpp : m.cpp;
      lines.push(`static void ${fn}(${NS}${this.profile.scriptRoot}* s_, const ${NS}Arg* a_, int n_) { (void)a_; (void)n_; (void)static_cast<${cls}*>(s_)->${callName}(${conv.join(', ')}); }`);
      methods.push(`{${cString(m.name)}, &${fn}, ${m.params.length}}`);
    }
    const fields: string[] = [];
    for (const f of ci.fields) {
      if (f.name.startsWith('#')) continue;
      const t = f.t;
      let kind = -1, set = '', get = '';
      const comp = (names: string[]) => names.map((n, i) => (i < names.length - 1 ? `k_ == ${i} ? o_->${f.cpp}.${n} : ` : `o_->${f.cpp}.${n}`)).join('');
      if (t.k === 'float') { kind = 0; set = `o_->${f.cpp} = v_;`; get = `o_->${f.cpp}`; }
      else if (t.k === 'int') { kind = 1; set = `o_->${f.cpp} = ${NS}rt::toInt32(v_);`; get = `(float)o_->${f.cpp}`; }
      else if (t.k === 'enum' && !t.e.isString) { kind = 1; set = `o_->${f.cpp} = (${t.e.cpp})${NS}rt::toInt32(v_);`; get = `(float)o_->${f.cpp}`; }
      else if (t.k === 'bool') { kind = 2; set = `o_->${f.cpp} = v_ >= 0.5f;`; get = `o_->${f.cpp} ? 1.0f : 0.0f`; }
      else if (t.k === 'value' && this.valueTypes.get(t.name)?.reflect) {
        const r = this.valueTypes.get(t.name)!.reflect!;
        const names = r.components;
        kind = r.kind;
        set = `(${comp(names)}) = v_;`;
        get = comp(names);
      }
      if (kind < 0) continue;
      const fn = `${id}_${f.cpp}`;
      lines.push(`static void rfs_${fn}(${NS}${this.profile.scriptRoot}* s_, int k_, float v_) { (void)k_; ${cls}* o_ = static_cast<${cls}*>(s_); ${set} }`);
      lines.push(`static float rfg_${fn}(${NS}${this.profile.scriptRoot}* s_, int k_) { (void)k_; ${cls}* o_ = static_cast<${cls}*>(s_); return ${get}; }`);
      fields.push(`{${cString(f.name)}, ${kind}, &rfs_${fn}, &rfg_${fn}}`);
    }
    if (methods.length) lines.push(`static const ${NS}MethodEntry rmt_${id}[] = {${methods.join(', ')}};`);
    if (fields.length) lines.push(`static const ${NS}FieldEntry rft_${id}[] = {${fields.join(', ')}};`);
    lines.push(
      `static const bool rreg_${id} __attribute__((used)) = (${NS}Reflect::add(${cls}::staticTypeId(), ${methods.length ? `rmt_${id}` : 'nullptr'}, ${methods.length}, ${fields.length ? `rft_${id}` : 'nullptr'}, ${fields.length}), true);`,
    );
    void name;
    this.registers.push(lines.join('\n'));
  }

  /** An argument of a method called by name (Arg) converted to a parameter type; null = not callable that way. */
  protected argConv(t: CType, i: number): string | null {
    const a = `a_, n_, ${i}`;
    switch (t.k) {
      case 'float': return `${NS}rt::argFloat(${a})`;
      case 'int': return `${NS}rt::argInt(${a})`;
      case 'bool': return `${NS}rt::argBool(${a})`;
      case 'string': return `${NS}rt::argString(${a})`;
      case 'enum': return t.e.isString ? `${NS}rt::argString(${a})` : `(${t.e.cpp})${NS}rt::argInt(${a})`;
      case 'handle': {
        if (this.isStringHandle(t.name)) return `${NS}${t.name}(${NS}rt::argString(${a}))`;
        const e = this.engineArgConv(t, a);
        if (e !== undefined) return e;
        return `${NS}rt::argHandle<${NS}${t.name}>(${a})`;
      }
      case 'class': {
        const e = this.engineArgConv(t, a);
        if (e !== undefined) return e;
        return t.cls.isScript && !t.targs?.length ? `${NS}rt::argScript<${t.cls.cpp}>(${a})` : null;
      }
      default: return null;
    }
  }

  /**
   * `<cast>(id)`: this object as the class / interface of a generated type id (null when it is
   * not one) and `<object>()` for interfaces (RuntimeNames.cast / object) — the dynamic casts of generated code (no RTTI).
   */
  castMembers(ci: ClassInfo): string[] {
    const name = cppIdent(ci.name);
    const ifaces = this.allInterfaces(ci, false);
    const rootHasCast = ci.isError || this.hierarchyHasCast(ci.base);
    const lines: string[] = [];
    const cases = [`if (id_ == ${ci.id}) return static_cast<${name}*>(this);`];
    for (const i of ifaces) cases.push(`if (id_ == ${i.id}) return static_cast<${i.cppT}*>(this);`);
    const base = ci.base ? `${ci.base.cpp}::${CAST}(id_)` : ci.isError ? `${NS}ErrorObject::${CAST}(id_)` : 'nullptr';
    lines.push(`${rootHasCast || ifaces.length ? '' : 'virtual '}void* ${CAST}(int32_t id_)${rootHasCast || ifaces.length ? ' override' : ''} { ${cases.join(' ')} return ${base}; }`);
    if (ifaces.length) lines.push(`${NS}RefObject* ${OBJECT_MEMBER}() override { return this; }`);
    return lines;
  }

  /** a handle wrapping a reference string (EngineProfile.stringClasses: constructible from a string, `.reference()`) */
  isStringHandle(name: string): boolean {
    for (const k in this.profile.stringClasses) if (this.profile.stringClasses[k] === name) return true;
    return false;
  }

  /** a math value whose members are assignable in place (`v.x = 1`, `t.position.x = 1`) */
  isFieldValue(name: string): boolean {
    const v = this.valueTypes.get(name);
    return !!v && !v.noFields;
  }

  /** a class of the hierarchy already declares the cast member (every generated class does) */
  protected hierarchyHasCast(ci: ClassInfo | null): boolean {
    return !!ci && !ci.native;
  }

  protected inheritedCtorParams(ci: ClassInfo): ParamInfo[] {
    for (let b = ci.base; b; b = b.base) if (b.ctor) return b.ctorParams;
    return [];
  }
  protected ctorParamsOf(ci: ClassInfo): ParamInfo[] {
    this.analyzeClass(ci);
    return ci.ctor ? ci.ctorParams : this.inheritedCtorParams(ci);
  }

  protected isSerializable(t: CType): boolean {
    switch (t.k) {
      case 'float': case 'int': case 'bool': case 'string': case 'value': case 'handle': case 'enum': case 'event': return true;
      case 'asset': return t.name !== 'Material' || true;
      case 'class': {
        const ci = t.cls.info as ClassInfo | null;
        if (ci && !ci.isScript) this.analyzeClass(ci);
        return t.cls.isScript || !!ci?.serializable;
      }
      case 'array': return this.isSerializable(t.elem);
      default: return false;
    }
  }
  protected isDumpable(t: CType): boolean {
    return t.k === 'float' || t.k === 'int' || t.k === 'bool' || t.k === 'string' || (t.k === 'value' && !this.valueTypes.get(t.name)?.noDump) || (t.k === 'enum' && !t.e.isString) || t.k === 'array';
  }

  // ---------------------------------------------------------------- function bodies

  newFn(kind: FnCtx['kind'], cls: ClassInfo | null, isStatic: boolean, ret: CType, owner: TS.Node, outer: FnCtx | null = null): FnCtx {
    return {
      kind, cls, isStatic, ret, owner, outer,
      self: outer ? outer.self : 'this',
      locals: new Map(), names: new Set(outer ? outer.names : []),
      ints: outer ? outer.ints : new Set(), written: outer ? outer.written : new Set(), boxed: outer ? outer.boxed : new Set(),
      hoisted: null, labels: [],
    };
  }

  protected addParam(p: ParamInfo): void {
    if (!p.sym) return;
    this.fn.names.add(p.cpp);
    this.fn.locals.set(p.sym, { cpp: p.cpp, t: p.t, isParam: !p.byRef, aliased: false, escapedAt: -1, fn: this.fn });
  }

  /** Parameters captured by a closure and reassigned: copied into a box at entry (returns the lines). */
  protected boxParams(params: ParamInfo[]): string[] {
    const lines: string[] = [];
    for (const p of params) {
      if (!p.sym || !this.fn.boxed.has(p.sym)) continue;
      const box = this.localName(`${p.cpp}_box`);
      lines.push(`auto ${box} = ::std::make_shared<${cppType(p.t)}>(${p.cpp});`);
      this.fn.locals.set(p.sym, { cpp: `(*${box})`, box, t: p.t, isParam: true, aliased: false, escapedAt: -1, fn: this.fn });
    }
    return lines;
  }

  /** A method / function body; generators and async methods become a frame class + a starter. */
  protected emitBody(m: MethodInfo, ci: ClassInfo | null, qualified: string, frameBase: string): string {
    const ts = this.ts;
    const node = m.node;
    const body = node.body;
    const o = new Out();
    const params = m.lifecycle ? this.messageParams(m) : m.params.map((p) => `${p.byRef ? `${cppType(p.t)}&` : cppParamType(p.t)} ${p.cpp}`).join(', ');
    if (!body) return '';
    const isLifecycleAsync = m.lifecycle && m.kind === 'async';
    if (m.kind === 'normal') {
      const ctx = this.newFn(ci ? 'method' : 'func', ci, m.isStatic, m.ret, node);
      this.fn = ctx;
      this.prepareBody(body);
      for (const p of m.params) this.addParam(p);
      o.line(`${m.lifecycle ? 'void' : cppType(m.ret)} ${qualified}(${params}) {`);
      o.indent(1);
      for (const l of this.boxParams(m.params)) o.line(l);
      this.block(body, o, false);
      o.indent(-1);
      o.line('}');
      return o.text();
    }
    // ---- generator / async: frame class
    const frame = `F_${frameBase.replace(/[^A-Za-z0-9_]/g, '_')}_${++this.tmpN}`;
    const isGen = m.kind === 'gen';
    const result = !isGen && m.ret.k === 'task' ? m.ret.ret : undefined;
    const ctx = this.newFn(isGen ? 'gen' : 'async', ci, m.isStatic, result ?? T.void, node);
    ctx.self = 'self';
    ctx.hoisted = [];
    this.fn = ctx;
    this.prepareBody(body);
    for (const p of m.params) {
      if (!p.sym) continue;
      const cpp = `P_${p.cpp}`;
      ctx.names.add(cpp);
      if (ctx.boxed.has(p.sym)) {
        ctx.hoisted.push(`::std::shared_ptr<${cppType(p.t)}> ${cpp}{};`);
        ctx.locals.set(p.sym, { cpp: `(*${cpp})`, box: cpp, t: p.t, isParam: true, aliased: false, escapedAt: -1, fn: ctx });
        continue;
      }
      ctx.hoisted.push(`${cppType(p.t)} ${cpp}{};`);
      ctx.locals.set(p.sym, { cpp, t: p.t, isParam: true, aliased: false, escapedAt: -1, fn: ctx });
    }
    const b = new Out();
    b.indent(1);
    b.line('if (resume_) goto *resume_;');
    this.block(body, b, false);
    if (isGen) b.line('return false;');
    else b.line('done_ = true;');
    const f = new Out();
    f.line(`struct ${frame} : public ${isGen ? `${NS}GeneratorFrame` : result ? `${NS}AsyncFrameT<${cppType(result)}>` : `${NS}AsyncFrame`} {`);
    f.indent(1);
    if (ci && !m.isStatic) f.line(`${NS}Ref<${ci.cpp}> self;`);
    for (const h of ctx.hoisted) f.line(h);
    f.line(isGen ? `bool step(${NS}Wait& out_) override;` : 'void step() override;');
    f.indent(-1);
    f.line('};');
    f.line(isGen ? `bool ${frame}::step(${NS}Wait& out_) {` : `void ${frame}::step() {`);
    f.append(b);
    f.line('}');
    this.frameDefs.push(f.text());
    // the starter (the method itself)
    const startName = isLifecycleAsync ? `${qualified}_async_` : qualified;
    o.line(`${isGen ? `${NS}Generator` : cppType(m.ret.k === 'task' ? m.ret : T.task)} ${startName}(${params}) {`);
    o.indent(1);
    o.line(`${frame}* f_ = new ${frame}();`);
    if (ci && !m.isStatic) o.line('f_->self = this;');
    for (const p of m.params) if (p.sym) o.line(ctx.boxed.has(p.sym) ? `f_->P_${p.cpp} = ::std::make_shared<${cppType(p.t)}>(${p.cpp});` : `f_->P_${p.cpp} = ${p.cpp};`);
    if (result) {
      o.line(`${cppType(m.ret)} r_(f_);`);
      o.line(`(void)${NS}startAsync(f_);`);
      o.line('return r_;');
    } else o.line(isGen ? `return ${NS}Generator(f_);` : `return ${NS}startAsync(f_);`);
    o.indent(-1);
    o.line('}');
    if (isLifecycleAsync) o.line(`void ${qualified}() { (void)${qualified}_async_(); }`);
    void ts;
    return o.text();
  }

  /** Pre-pass of a body: integer locals, written variables (closures capture by value). */
  protected prepareBody(body: TS.Node): void {
    const ts = this.ts;
    const written = this.fn.written;
    const isValueSym = (s: TS.Symbol | undefined) => {
      if (!s) return false;
      const d = this.declOf(s);
      if (!d) return false;
      const t = this.checker.getTypeOfSymbolAtLocation(s, d);
      const n = t.getSymbol()?.name;
      return !!n && this.valueTypes.has(n);
    };
    const rootSym = (e: TS.Expression): TS.Symbol | undefined => {
      while (ts.isPropertyAccessExpression(e) || ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
      return ts.isIdentifier(e) ? this.checker.getSymbolAtLocation(e) : undefined;
    };
    const visit = (n: TS.Node) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        if (ts.isArrayLiteralExpression(n.left) || ts.isObjectLiteralExpression(n.left)) {
          for (const x of this.destructuredTargets(n.left, n.right)) {
            const s = ts.isIdentifier(x.target) ? this.checker.getSymbolAtLocation(x.target) : ts.isPropertyAccessExpression(x.target) ? rootSym(x.target) : undefined;
            if (s && (ts.isIdentifier(x.target) || isValueSym(s))) written.add(s);
          }
        } else if (ts.isIdentifier(n.left)) {
          const s = this.checker.getSymbolAtLocation(n.left);
          if (s) written.add(s);
        } else if (ts.isPropertyAccessExpression(n.left)) {
          const s = rootSym(n.left);
          if (s && isValueSym(s)) written.add(s);
        }
      } else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) {
        const s = ts.isIdentifier(n.operand) ? this.checker.getSymbolAtLocation(n.operand) : ts.isPropertyAccessExpression(n.operand) ? rootSym(n.operand) : undefined;
        if (s) written.add(s);
      } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && this.profile.writeMethods.includes(n.expression.name.text)) {
        const s = ts.isIdentifier(n.expression.expression) ? this.checker.getSymbolAtLocation(n.expression.expression) : undefined;
        if (s && isValueSym(s)) written.add(s);
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
    // closures sharing a reassigned variable: names used inside a nested function but declared outside it
    // (a local or parameter of the body's function / an enclosing closure) — boxed so every closure sees the same variable
    const fnStack: TS.Node[] = [];
    const owner = this.fn.owner;
    const capture = (n: TS.Node) => {
      const isFn = n !== owner && (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n));
      if (isFn) fnStack.push(n);
      if (fnStack.length && ts.isIdentifier(n)) {
        const s = this.valueSymbol(n);
        if (s && written.has(s)) {
          const d = this.declOf(s);
          const inner = fnStack[fnStack.length - 1];
          if (d && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) && d.pos >= owner.pos && d.end <= owner.end && !(d.pos >= inner.pos && d.end <= inner.end))
            this.fn.boxed.add(s);
        }
      }
      ts.forEachChild(n, capture);
      if (isFn) fnStack.pop();
    };
    capture(body);
    this.inferInts(body);
  }

  /** Targets of a destructuring assignment with their source element when the right side is an array literal. */
  protected destructuredTargets(pat: TS.Expression, src: TS.Expression | null): { target: TS.Expression; rhs: TS.Expression | null }[] {
    const ts = this.ts;
    const out: { target: TS.Expression; rhs: TS.Expression | null }[] = [];
    while (ts.isParenthesizedExpression(pat)) pat = pat.expression;
    let lit = src;
    while (lit && ts.isParenthesizedExpression(lit)) lit = lit.expression;
    if (ts.isArrayLiteralExpression(pat)) {
      pat.elements.forEach((el, i) => {
        if (ts.isOmittedExpression(el) || ts.isSpreadElement(el)) return;
        const s = lit && ts.isArrayLiteralExpression(lit) ? lit.elements[i] : undefined;
        const rhs = s && !ts.isSpreadElement(s) && !ts.isOmittedExpression(s) ? s : null;
        if (ts.isArrayLiteralExpression(el) || ts.isObjectLiteralExpression(el)) out.push(...this.destructuredTargets(el, rhs));
        else out.push({ target: el, rhs });
      });
    } else if (ts.isObjectLiteralExpression(pat)) {
      for (const p of pat.properties) {
        if (ts.isShorthandPropertyAssignment(p)) out.push({ target: p.name, rhs: null });
        else if (ts.isPropertyAssignment(p)) {
          if (ts.isArrayLiteralExpression(p.initializer) || ts.isObjectLiteralExpression(p.initializer)) out.push(...this.destructuredTargets(p.initializer, null));
          else out.push({ target: p.initializer, rhs: null });
        }
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- integer inference

  protected inferInts(body: TS.Node): void {
    const ts = this.ts;
    const ints = this.fn.ints;
    const cands = new Map<TS.Symbol, TS.VariableDeclaration>();
    const assigns: { sym: TS.Symbol; rhs: TS.Expression | null; op: TS.SyntaxKind }[] = [];
    const visit = (n: TS.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const s = this.checker.getSymbolAtLocation(n.name);
        const t = this.checker.getTypeAtLocation(n.name);
        const annotatedNumber = !n.type || n.type.kind === ts.SyntaxKind.NumberKeyword;
        if (s && annotatedNumber && t.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral) && !(n.parent.parent && ts.isForOfStatement(n.parent.parent))) cands.set(s, n);
      } else if (ts.isBinaryExpression(n) && ts.isIdentifier(n.left) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const s = this.checker.getSymbolAtLocation(n.left);
        if (s) assigns.push({ sym: s, rhs: n.right, op: n.operatorToken.kind });
      } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && (ts.isArrayLiteralExpression(n.left) || ts.isObjectLiteralExpression(n.left))) {
        // `[a, b] = [b, a]`: element sources when known, else "not an integer"
        for (const x of this.destructuredTargets(n.left, n.right)) {
          const s = ts.isIdentifier(x.target) ? this.checker.getSymbolAtLocation(x.target) : undefined;
          if (s) assigns.push({ sym: s, rhs: x.rhs, op: x.rhs ? n.operatorToken.kind : ts.SyntaxKind.SlashEqualsToken });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
    for (const s of cands.keys()) ints.add(s);
    for (let changed = true; changed; ) {
      changed = false;
      for (const [s, d] of cands) {
        if (!ints.has(s)) continue;
        let ok = this.isIntExpr(d.initializer!);
        for (const a of assigns) {
          if (!ok || a.sym !== s) continue;
          const K = ts.SyntaxKind;
          if (a.op === K.SlashEqualsToken || a.op === K.AsteriskAsteriskEqualsToken || a.op === K.GreaterThanGreaterThanGreaterThanEqualsToken) ok = false;
          else if (a.op === K.BarEqualsToken || a.op === K.AmpersandEqualsToken || a.op === K.CaretEqualsToken || a.op === K.LessThanLessThanEqualsToken || a.op === K.GreaterThanGreaterThanEqualsToken) ok = true;
          else ok = this.isIntExpr(a.rhs!);
        }
        if (!ok) {
          ints.delete(s);
          changed = true;
        }
      }
    }
  }

  /** True when the expression is integral (int32) under the current integer locals. */
  private readonly bitwiseReturns = new Map<TS.Node, boolean>();

  /**
   * True when every `return` of the function (not of nested functions) gives a bitwise int32 result
   * (`| & ^ << >>`, `>>> k` with k = 1..31, `~`, integer literals, conditionals of those): such a
   * function returns int32_t.
   */
  protected returnsBitwiseInt(fn: TS.FunctionDeclaration): boolean {
    const cached = this.bitwiseReturns.get(fn);
    if (cached !== undefined) return cached;
    const ts = this.ts;
    const K = ts.SyntaxKind;
    const bitwise = (e: TS.Expression): boolean => {
      if (ts.isParenthesizedExpression(e)) return bitwise(e.expression);
      if (ts.isNumericLiteral(e)) return /^\d+$/.test(e.text) && isInt32(Number(e.text));
      if (ts.isPrefixUnaryExpression(e)) return e.operator === K.TildeToken || (e.operator === K.MinusToken && ts.isNumericLiteral(e.operand) && bitwise(e.operand));
      if (ts.isConditionalExpression(e)) return bitwise(e.whenTrue) && bitwise(e.whenFalse);
      if (!ts.isBinaryExpression(e)) return false;
      const op = e.operatorToken.kind;
      if (op === K.BarToken || op === K.AmpersandToken || op === K.CaretToken || op === K.LessThanLessThanToken || op === K.GreaterThanGreaterThanToken) return true;
      if (op === K.GreaterThanGreaterThanGreaterThanToken) {
        const k = ts.isNumericLiteral(e.right) ? Number(e.right.text) & 31 : 0;
        return k > 0;
      }
      return false;
    };
    let ok = !!fn.body, any = false;
    const visit = (n: TS.Node): void => {
      if (!ok || ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n)) {
        any = true;
        if (!n.expression || !bitwise(n.expression)) ok = false;
        return;
      }
      ts.forEachChild(n, visit);
    };
    if (fn.body) ts.forEachChild(fn.body, visit);
    this.bitwiseReturns.set(fn, ok && any);
    return ok && any;
  }

  isIntExpr(e: TS.Expression): boolean {
    const ts = this.ts;
    const K = ts.SyntaxKind;
    if (ts.isParenthesizedExpression(e)) return this.isIntExpr(e.expression);
    if (ts.isNumericLiteral(e)) return /^\d+$/.test(e.text) && isInt32(Number(e.text));
    if (ts.isPrefixUnaryExpression(e)) {
      if (e.operator === K.TildeToken) return true;
      if (e.operator === K.MinusToken || e.operator === K.PlusToken) return this.isIntExpr(e.operand);
      if (e.operator === K.PlusPlusToken || e.operator === K.MinusMinusToken) return this.isIntExpr(e.operand);
      return false;
    }
    if (ts.isPostfixUnaryExpression(e)) return this.isIntExpr(e.operand);
    if (ts.isIdentifier(e)) {
      const s = this.checker.getSymbolAtLocation(e);
      return !!s && this.fn.ints.has(s);
    }
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === K.BarToken || op === K.AmpersandToken || op === K.CaretToken || op === K.LessThanLessThanToken || op === K.GreaterThanGreaterThanToken) return true;
      if (op === K.PlusToken || op === K.MinusToken || op === K.AsteriskToken || op === K.PercentToken) return this.isIntExpr(e.left) && this.isIntExpr(e.right);
      if (op === K.EqualsToken) return this.isIntExpr(e.right);
      return false;
    }
    if (ts.isConditionalExpression(e)) return this.isIntExpr(e.whenTrue) && this.isIntExpr(e.whenFalse);
    if (ts.isPropertyAccessExpression(e)) {
      if (e.name.text === 'length' || e.name.text === 'size') {
        const t = this.checker.getTypeAtLocation(e.expression);
        return !!(t.flags & ts.TypeFlags.StringLike) || this.checker.isArrayType(t) || ['Map', 'Set'].includes(t.getSymbol()?.name ?? '');
      }
      const key = this.apiKey(this.resolveSymbol(e.name));
      return key === 'Time.frameCount' || key === 'Input.touchCount' || key === 'Transform.childCount';
    }
    if (ts.isCallExpression(e)) {
      const callee = e.expression;
      if (ts.isIdentifier(callee)) {
        const d = this.resolveSymbol(callee)?.valueDeclaration;
        return !!d && ts.isFunctionDeclaration(d) && !d.typeParameters?.length && !d.asteriskToken && !this.hasModifier(d, K.AsyncKeyword) && this.isProjectFile(d.getSourceFile()) && this.returnsBitwiseInt(d);
      }
      if (ts.isPropertyAccessExpression(callee)) {
        const key = this.apiKey(this.resolveSymbol(callee.name));
        if (!key) return false;
        return [
          'Math.floor', 'Math.ceil', 'Math.round', 'Math.trunc', 'Mathf.floorToInt', 'Mathf.ceilToInt', 'Mathf.roundToInt', 'Mathf.floor', 'Mathf.ceil', 'Mathf.round',
          'Random.rangeInt', 'Array.indexOf', 'Array.lastIndexOf', 'Array.findIndex', 'Array.push', 'Array.unshift', 'ReadonlyArray.indexOf', 'ReadonlyArray.findIndex',
          'String.indexOf', 'String.lastIndexOf', 'Transform.getSiblingIndex', 'Mathf.nextPowerOfTwo',
        ].includes(key) && (!key.startsWith('Math.') || e.arguments.length === 1) || key === 'Math.imul' || key === 'Math.clz32';
      }
    }
    return false;
  }

  // ---------------------------------------------------------------- locals

  tmp(): string {
    return `t${++this.tmpN}_`;
  }

  protected localName(name: string): string {
    let n = cppIdent(name);
    if (this.fn.hoisted) n = `L_${n}`;
    if (this.fn.names.has(n)) {
      let k = 2;
      while (this.fn.names.has(`${n}${k}`)) k++;
      n = `${n}${k}`;
    }
    this.fn.names.add(n);
    return n;
  }

  /** Declares a local; in generator / async frames it becomes a frame member and the line an assignment. */
  protected declare(o: Out, sym: TS.Symbol | undefined, name: string, t: CType, init: string | null, node: TS.Node, aliased = false): string {
    let cpp: string;
    if (sym && this.fn.boxed.has(sym)) {
      // shared with closures: every declaration (each loop iteration) makes a new box, like a JS binding
      const bt = `::std::shared_ptr<${cppType(t)}>`;
      const binit = `::std::make_shared<${cppType(t)}>(${init ?? zeroValue(t)})`;
      let box: string;
      if (this.fn.hoisted) {
        box = this.localName(name);
        this.fn.hoisted.push(`${bt} ${box}{};`);
        o.line(`${box} = ${binit};`);
      } else {
        box = this.localName(name);
        o.line(`${bt} ${box} = ${binit};`);
      }
      this.fn.locals.set(sym, { cpp: `(*${box})`, box, t, isParam: false, aliased, escapedAt: -1, fn: this.fn });
      return `(*${box})`;
    }
    if (this.fn.hoisted) {
      // same name + same type in another block reuses the member
      const n0 = `L_${cppIdent(name)}`;
      const existing = this.fn.hoisted.find((h) => h === `${cppType(t)} ${n0}{};`);
      cpp = existing ? n0 : this.localName(name);
      if (!existing) this.fn.hoisted.push(`${cppType(t)} ${cpp}{};`);
      o.line(`${cpp} = ${init ?? zeroValue(t)};`);
    } else {
      cpp = this.localName(name);
      o.line(`${cppType(t)} ${cpp} = ${init ?? zeroValue(t)};`);
    }
    if (sym) this.fn.locals.set(sym, { cpp, t, isParam: false, aliased, escapedAt: -1, fn: this.fn });
    void node;
    return cpp;
  }

  /** A temporary local (for-of arrays, switch values...). */
  protected declareTemp(o: Out, t: CType | 'auto', init: string): string {
    const n = this.tmp();
    if (this.fn.hoisted) {
      if (t === 'auto') throw new Error('internal: auto temp in a frame');
      this.fn.hoisted.push(`${cppType(t)} ${n}{};`);
      o.line(`${n} = ${init};`);
    } else o.line(`${t === 'auto' ? 'auto' : cppType(t)} ${n} = ${init};`);
    return n;
  }

  findLocal(sym: TS.Symbol): LocalInfo | null {
    for (let f: FnCtx | null = this.fn; f; f = f.outer) {
      const l = f.locals.get(sym);
      if (l) return l;
    }
    return null;
  }

  // ---------------------------------------------------------------- statements

  protected block(b: TS.Block | TS.Statement, o: Out, braces = true): void {
    const ts = this.ts;
    if (ts.isBlock(b)) {
      if (braces) o.open('{');
      // function declarations are hoisted: emit them first
      const fns = b.statements.filter(ts.isFunctionDeclaration);
      for (const f of fns) this.stmt(f, o);
      for (const s of b.statements) {
        if (ts.isFunctionDeclaration(s)) continue;
        this.stmt(s, o);
        // `if (Application.platform === …) return x;`: what follows is dead in this build (may use unavailable API)
        if (ts.isIfStatement(s) && this.foldedExit(s)) break;
      }
      if (braces) o.close();
    } else {
      if (braces) o.open('{');
      this.stmt(b, o);
      if (braces) o.close();
    }
  }

  /** An `if` on a build constant whose live branch always leaves (return / throw at its end). */
  protected foldedExit(s: TS.IfStatement): boolean {
    const ts = this.ts;
    const known = this.buildConstant(s.expression);
    if (known === undefined) return false;
    let live: TS.Statement | undefined = known ? s.thenStatement : s.elseStatement;
    while (live && ts.isBlock(live)) live = live.statements[live.statements.length - 1];
    return !!live && (ts.isReturnStatement(live) || ts.isThrowStatement(live));
  }

  stmt(s: TS.Statement, o: Out): void {
    const ts = this.ts;
    const K = ts.SyntaxKind;
    switch (s.kind) {
      case K.Block: return this.block(s as TS.Block, o);
      case K.EmptyStatement: return;
      case K.ExpressionStatement: return this.exprStatement((s as TS.ExpressionStatement).expression, o);
      case K.VariableStatement: {
        const list = (s as TS.VariableStatement).declarationList;
        for (const d of list.declarations) this.varDecl(d, o);
        return;
      }
      case K.IfStatement: {
        const st = s as TS.IfStatement;
        const known = this.buildConstant(st.expression);
        if (known !== undefined) {
          // if (EDITOR) / if (!DEVELOPMENT)...: only the live branch (the other may use editor-only API)
          const live = known ? st.thenStatement : st.elseStatement;
          if (live) {
            o.line('{');
            o.indent(1);
            this.block(live, o, false);
            o.indent(-1);
            o.line('}');
          }
          return;
        }
        o.line(`if (${this.cond(st.expression)}) {`);
        o.indent(1);
        this.block(st.thenStatement, o, false);
        o.indent(-1);
        let el = st.elseStatement;
        while (el && ts.isIfStatement(el)) {
          o.line(`} else if (${this.cond(el.expression)}) {`);
          o.indent(1);
          this.block(el.thenStatement, o, false);
          o.indent(-1);
          el = el.elseStatement;
        }
        if (el) {
          o.line('} else {');
          o.indent(1);
          this.block(el, o, false);
          o.indent(-1);
        }
        o.line('}');
        return;
      }
      case K.ReturnStatement: return this.returnStmt(s as TS.ReturnStatement, o);
      case K.ForStatement: return this.forStmt(s as TS.ForStatement, o, null);
      case K.ForOfStatement: return this.forOfStmt(s as TS.ForOfStatement, o, null);
      case K.WhileStatement: return this.whileStmt(s as TS.WhileStatement, o, null);
      case K.DoStatement: return this.doStmt(s as TS.DoStatement, o, null);
      case K.BreakStatement: case K.ContinueStatement: return this.jump(s as TS.BreakStatement | TS.ContinueStatement, o);
      case K.SwitchStatement: return this.switchStmt(s as TS.SwitchStatement, o, null);
      case K.LabeledStatement: {
        const l = s as TS.LabeledStatement;
        const st = l.statement;
        if (ts.isForStatement(st)) return this.forStmt(st, o, l.label.text);
        if (ts.isForOfStatement(st)) return this.forOfStmt(st, o, l.label.text);
        if (ts.isForInStatement(st)) return this.forInStmt(st, o, l.label.text);
        if (ts.isWhileStatement(st)) return this.whileStmt(st, o, l.label.text);
        if (ts.isDoStatement(st)) return this.doStmt(st, o, l.label.text);
        if (ts.isSwitchStatement(st)) return this.switchStmt(st, o, l.label.text);
        this.error(l, 'labels are supported on loops and switch statements only');
        return;
      }
      case K.FunctionDeclaration: return this.localFunction(s as TS.FunctionDeclaration, o);
      case K.ThrowStatement: return this.throwStmt(s as TS.ThrowStatement, o);
      case K.TryStatement: return this.tryStmt(s as TS.TryStatement, o);
      case K.ForInStatement: return this.forInStmt(s as TS.ForInStatement, o, null);
      case K.ClassDeclaration: this.error(s, 'classes declared inside functions are not supported'); return;
      case K.DebuggerStatement: return;
      default:
        this.error(s, `statement '${K[s.kind]}' is not supported`);
    }
  }

  /** throw x: Error objects (and project classes extending Error); a string becomes an Error */
  protected throwStmt(s: TS.ThrowStatement, o: Out): void {
    this.usesExceptions = true;
    const x = this.expr(s.expression);
    if (x.t.k === 'class' && (x.t.cls.cpp === `${NS}ErrorObject` || (x.t.cls.info as ClassInfo | null)?.isError)) {
      o.line(`throw ${NS}Exception{${x.c}};`);
      return;
    }
    if (isStringy(x.t)) {
      o.line(`throw ${NS}Exception{${NS}adoptNew(new ${NS}ErrorObject(${this.coerce(x, T.string, s.expression)}))};`);
      return;
    }
    if (x.t.k !== 'error') this.error(s.expression, `throw ${describe(x.t)}: throw an Error (new Error('...')) or an instance of a class extending Error`);
  }

  /**
   * try / catch / finally → C++ try / catch (<runtime>::Exception) + a scope guard for finally (it runs on
   * return, on an exception and at the end, like JS; the finally block itself must not jump).
   */
  protected tryStmt(s: TS.TryStatement, o: Out): void {
    const ts = this.ts;
    this.usesExceptions = true;
    if (this.fn.hoisted) {
      // generators / async frames resume with a computed goto: never into a try block
      let jumps = false;
      const v = (n: TS.Node) => {
        if (ts.isYieldExpression(n) || ts.isAwaitExpression(n)) jumps = true;
        if (!ts.isFunctionLike(n)) ts.forEachChild(n, v);
      };
      v(s);
      if (jumps) {
        this.error(s, 'yield / await inside try / catch / finally is not supported (C++ cannot resume inside a try block): move the try into a helper method');
        return;
      }
    }
    o.open('{');
    if (s.finallyBlock) {
      let bad: TS.Node | null = null;
      const v = (n: TS.Node) => {
        if (ts.isReturnStatement(n) || ts.isBreakStatement(n) || ts.isContinueStatement(n) || ts.isThrowStatement(n)) bad ??= n;
        if (!ts.isFunctionLike(n)) ts.forEachChild(n, v);
      };
      v(s.finallyBlock);
      if (bad) this.error(bad, 'return / break / continue / throw inside finally is not supported');
      const body = new Out();
      body.indent(1);
      const saved = this.fn.labels;
      this.fn.labels = [];
      this.block(s.finallyBlock, body, false);
      this.fn.labels = saved;
      o.line(`auto fin${++this.labelN}_ = ${NS}rt::finallyGuard([&]() {`);
      o.lines.push(...body.lines.map((l) => (l ? '    '.repeat(o.level) + l : '')));
      o.line('});');
    }
    if (!s.catchClause) {
      this.block(s.tryBlock, o, true);
      o.close();
      return;
    }
    o.line('try {');
    o.indent(1);
    this.block(s.tryBlock, o, false);
    o.indent(-1);
    const ex = `ex${++this.labelN}_`;
    o.line(`} catch (const ${NS}Exception& ${ex}) {`);
    o.indent(1);
    const decl = s.catchClause.variableDeclaration;
    if (decl) {
      if (!ts.isIdentifier(decl.name)) this.error(decl.name, 'destructuring in catch is not supported');
      else this.declare(o, this.checker.getSymbolAtLocation(decl.name), decl.name.text, this.errorT, `${ex}.error`, decl);
    }
    this.block(s.catchClause.block, o, false);
    o.indent(-1);
    o.line('}');
    o.close();
  }

  /** `recv.<name>` for a receiver already compiled (object destructuring): user members, interfaces, engine API. */
  protected memberByName(recv: Expr, recvNode: TS.Expression, nameNode: TS.Identifier, name: string): Expr {
    const ts = this.ts;
    const prop = this.checker.getPropertyOfType(this.checker.getTypeAtLocation(recvNode), name);
    const sym = prop && prop.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(prop) : prop;
    const d = this.declOf(sym);
    if (!sym || !d) {
      const entry = this.apiByType(recv.t, name);
      if (entry?.get) return entry.get(this.apiCtx(nameNode, recv, recvNode, []));
      return recv.t.k === 'error' ? recv : this.error(nameNode, `unknown member '${name}'`);
    }
    const vm = recv.t.k === 'value' ? this.profile.valueVectorMembers[recv.t.name]?.[name] : undefined;
    if (vm) return { c: `${recv.c}.${name}`, t: T.value(vm) };
    if (this.isProjectFile(d.getSourceFile())) {
      if ((ts.isPropertySignature(d) || ts.isMethodSignature(d)) && d.parent && ts.isInterfaceDeclaration(d.parent)) return this.ifaceMember(recv, nameNode, d);
      // memberOn reads only `.name` of the access node
      return this.memberOn(recv, { name: nameNode } as unknown as TS.PropertyAccessExpression, sym, d);
    }
    const key = this.apiKey(sym);
    const entry = this.apiEntry(key, sym, d);
    if (entry?.get) return entry.get(this.apiCtx(nameNode, recv, recvNode, []));
    return this.error(nameNode, `${key ?? name} is not available in the ${this.profile.tool} subset`);
  }

  /** `const [a, b] = …` / `const { x, y: py } = …`: a temporary + one local per element (nested patterns too). */
  protected destructureDecl(pattern: TS.BindingName, initNode: TS.Expression | undefined, value: Expr | null, o: Out): void {
    const ts = this.ts;
    if (ts.isIdentifier(pattern)) {
      const sym = this.checker.getSymbolAtLocation(pattern);
      const tsType = this.checker.getTypeAtLocation(pattern);
      let t = this.mapType(tsType, pattern, `'${pattern.text}'`);
      if (value && t.k === 'string' && value.t.k === 'asset') t = value.t;
      const init = value ? this.coerce(value, t, initNode ?? pattern) : null;
      this.declare(o, sym, pattern.text, t, init, pattern, t.k === 'value' && !!value && !value.fresh);
      return;
    }
    if (!initNode) {
      this.error(pattern, 'a destructuring declaration needs an initializer');
      return;
    }
    // arrays: `...rest` (last) and defaults (used past the end: a C++ array holds no undefined);
    // objects: neither (a record's omitted optional property is 0 / '' / null here, not undefined)
    const check = (el: TS.BindingElement, arrays = false): boolean => {
      if (el.dotDotDotToken && !arrays) return !this.error(el, 'rest elements (...) in object destructuring are not supported');
      if (el.initializer && !arrays) return !this.error(el.initializer, 'default values in object destructuring are not supported');
      return true;
    };
    let lit: TS.Expression = initNode;
    while (ts.isParenthesizedExpression(lit)) lit = lit.expression;
    const hasRest = ts.isArrayBindingPattern(pattern) && pattern.elements.some((el) => !ts.isOmittedExpression(el) && !!el.dotDotDotToken);
    if (ts.isArrayBindingPattern(pattern) && ts.isArrayLiteralExpression(lit) && value === null && !hasRest) {
      // `const [a, b] = [x, y]`: element by element (also tuples, which have no C++ array type)
      pattern.elements.forEach((el, i) => {
        if (ts.isOmittedExpression(el) || !check(el, true)) return;
        const src = lit.elements[i] ?? el.initializer;
        if (!src || ts.isSpreadElement(src) || ts.isOmittedExpression(src)) return void this.error(el, 'no matching element in the array literal');
        const expected = ts.isIdentifier(el.name) ? this.mapType(this.checker.getTypeAtLocation(el.name), el.name, 'element') : undefined;
        if (ts.isIdentifier(el.name)) this.destructureDecl(el.name, src, this.expr(src, expected), o);
        else this.destructureDecl(el.name, src, null, o);
      });
      return;
    }
    const v = value ?? this.expr(initNode);
    if (v.t.k === 'error') return;
    const tmp = this.declareTemp(o, v.t, v.c);
    const recv: Expr = { c: tmp, t: v.t };
    if (ts.isArrayBindingPattern(pattern)) {
      if (v.t.k !== 'array') return void this.error(initNode, `array destructuring of ${describe(v.t)} (arrays only)`);
      const elemT = v.t.elem;
      pattern.elements.forEach((el, i) => {
        if (ts.isOmittedExpression(el) || !check(el, true)) return;
        if (el.dotDotDotToken) {
          if (i !== pattern.elements.length - 1) return void this.error(el, 'a rest element must be last');
          this.destructureDecl(el.name, initNode, { c: `${tmp}.slice(${i})`, t: v.t, fresh: true }, o);
          return;
        }
        if (el.initializer) {
          const def = this.coerce(this.expr(el.initializer, elemT), elemT, el.initializer);
          this.destructureDecl(el.name, initNode, { c: `(${tmp}.length() > ${i} ? ${tmp}.get(${i}) : ${def})`, t: elemT }, o);
          return;
        }
        this.destructureDecl(el.name, initNode, { c: `${tmp}.get(${i})`, t: elemT }, o);
      });
      return;
    }
    for (const el of pattern.elements) {
      if (!check(el)) continue;
      const pn = el.propertyName ?? (ts.isIdentifier(el.name) ? el.name : null);
      if (!pn || !ts.isIdentifier(pn)) {
        this.error(el, 'computed property names in destructuring are not supported');
        continue;
      }
      this.destructureDecl(el.name, initNode, this.memberByName(recv, initNode, pn, pn.text), o);
    }
  }

  protected varDecl(d: TS.VariableDeclaration, o: Out): void {
    const ts = this.ts;
    if (!ts.isIdentifier(d.name)) {
      if (d.initializer && this.isYieldOrAwait(d.initializer)) return void this.error(d.initializer, '`const x = yield / await ...` is not supported: yield / await as a statement only');
      this.destructureDecl(d.name, d.initializer, null, o);
      return;
    }
    const sym = this.checker.getSymbolAtLocation(d.name);
    const name = d.name.text;
    let t: CType;
    let init: string | null = null;
    let aliased = false;
    if (d.initializer && this.isYieldOrAwait(d.initializer)) {
      let ex: TS.Expression = d.initializer;
      while (ts.isParenthesizedExpression(ex)) ex = ex.expression;
      // `const x = await f()`: f is an async method returning a value
      if (ts.isAwaitExpression(ex)) {
        const v = this.awaitValue(ex, o);
        if (!v) return;
        const vt = d.type ? this.typeOfNode(d.type, `'${name}'`) : v.t;
        this.declare(o, sym, name, vt, this.coerce(v, vt, d.initializer), d, false);
        return;
      }
      this.error(d.initializer, '`const x = yield ...` is not supported: yield as a statement only');
      return;
    }
    const tsType = this.checker.getTypeAtLocation(d.name);
    const isAny = !!(tsType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
    if (sym && this.fn.ints.has(sym)) {
      t = T.int;
      if (d.initializer) init = this.coerce(this.expr(d.initializer, T.int), T.int, d.initializer);
    } else if (isAny && d.initializer && !d.type) {
      // `const go = this.instantiate(...)` (any in the engine's typings): the C++ type of the initializer
      const e = this.expr(d.initializer);
      t = e.t;
      if (t.k === 'error' || t.k === 'null' || t.k === 'void') {
        this.error(d.name, `'${name}' has no static type (annotate it)`);
        t = T.error;
      }
      init = this.coerce(e, t, d.initializer);
    } else {
      t = d.type ? this.typeOfNode(d.type, `'${name}'`) : this.mapType(tsType, d.name, `'${name}'`);
      if (t.k === 'null') t = this.error(d.name, `'${name}' is only ever null: annotate its type`).t;
      if (d.initializer) {
        const e = this.expr(d.initializer, t);
        // `const s = this.frames[i]`: TS says string, natively a sprite reference
        if (t.k === 'string' && !d.type && e.t.k === 'asset') t = e.t;
        else if (t.k === 'array' && t.elem.k === 'string' && !d.type && e.t.k === 'array' && e.t.elem.k === 'asset') t = e.t;
        init = this.coerce(e, t, d.initializer);
        if (t.k === 'value' && !this.isFresh(d.initializer)) aliased = true;
        this.noteEscape(d.initializer);
      }
    }
    this.declare(o, sym, name, t, init, d, aliased);
  }

  protected isYieldOrAwait(e: TS.Expression): boolean {
    const ts = this.ts;
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    return ts.isYieldExpression(e) || ts.isAwaitExpression(e);
  }

  protected returnStmt(s: TS.ReturnStatement, o: Out): void {
    const k = this.fn.kind;
    if (k === 'gen') {
      if (s.expression) this.error(s.expression, 'generators cannot return a value');
      o.line('return false;');
      return;
    }
    if (k === 'async') {
      const r = this.fn.ret;
      if (s.expression && r.k === 'void') this.error(s.expression, 'this async method returns Promise<void>: no value to return');
      else if (s.expression) {
        let ex: TS.Expression = s.expression;
        while (this.ts.isParenthesizedExpression(ex)) ex = ex.expression;
        const v = this.ts.isAwaitExpression(ex) ? this.awaitValue(ex, o) : this.expr(s.expression, r);
        if (v) o.line(`result_ = ${this.coerce(v, r, s.expression)};`);
      }
      o.line('{ done_ = true; return; }');
      return;
    }
    if (!s.expression) {
      o.line('return;');
      return;
    }
    const r = this.fn.ret;
    if (r.k === 'void') {
      const e = this.expr(s.expression);
      o.line(`{ (void)(${e.c}); return; }`);
      return;
    }
    this.noteEscape(s.expression);
    o.line(`return ${this.coerce(this.expr(s.expression, r), r, s.expression)};`);
  }

  protected pushLoop(label: string | null): { brk: string; cont: string } {
    const n = ++this.labelN;
    const l = { name: label, brk: `brk${n}_`, cont: `cont${n}_`, loop: true, usedBrk: false, usedCont: false };
    this.fn.labels.push(l);
    return l;
  }

  protected loopEnd(o: Out, l: { brk: string | null; cont: string | null }, where: 'cont' | 'brk'): void {
    const top = this.fn.labels[this.fn.labels.length - 1] as unknown as { usedBrk?: boolean; usedCont?: boolean; brk: string; cont: string };
    if (where === 'cont' && top.usedCont) o.line(`${l.cont}:;`);
    if (where === 'brk' && top.usedBrk) o.line(`${l.brk}:;`);
  }

  protected jump(s: TS.BreakStatement | TS.ContinueStatement, o: Out): void {
    const ts = this.ts;
    const isBreak = ts.isBreakStatement(s);
    const labels = this.fn.labels as unknown as { name: string | null; brk: string; cont: string; loop: boolean; usedBrk?: boolean; usedCont?: boolean }[];
    if (!s.label) {
      // innermost loop (continue) / loop or switch (break)
      for (let i = labels.length - 1; i >= 0; i--) {
        const l = labels[i];
        if (!isBreak && !l.loop) continue;
        if (i === labels.length - 1 && !(isBreak && !l.loop && false)) {
          if (isBreak) {
            if (l.loop) o.line('break;');
            else o.line('break;');
          } else o.line('continue;');
          return;
        }
        // a continue crossing a switch: jump to the loop's continue label
        if (isBreak) { o.line('break;'); return; }
        l.usedCont = true;
        o.line(`goto ${l.cont};`);
        return;
      }
      this.error(s, `${isBreak ? 'break' : 'continue'} outside a loop`);
      return;
    }
    const name = s.label.text;
    const idx = labels.map((l) => l.name).lastIndexOf(name);
    if (idx < 0) {
      this.error(s, `unknown label '${name}'`);
      return;
    }
    const l = labels[idx];
    if (isBreak) {
      l.usedBrk = true;
      o.line(`goto ${l.brk};`);
    } else {
      l.usedCont = true;
      o.line(`goto ${l.cont};`);
    }
  }

  protected forStmt(s: TS.ForStatement, o: Out, label: string | null): void {
    const ts = this.ts;
    o.open('{');
    let init = '';
    if (s.initializer) {
      if (ts.isVariableDeclarationList(s.initializer)) for (const d of s.initializer.declarations) this.varDecl(d, o);
      else init = this.exprCode(s.initializer);
    }
    const cond = s.condition ? this.cond(s.condition) : '';
    let inc = s.incrementor ? this.exprCode(s.incrementor) : '';
    // a `let` of the loop header shared with closures: each iteration gets its own copy (JS per-iteration
    // bindings) — the incrementor runs on a fresh box holding the previous value
    if (s.initializer && ts.isVariableDeclarationList(s.initializer)) {
      const fresh: string[] = [];
      for (const d of s.initializer.declarations) {
        const sym = ts.isIdentifier(d.name) ? this.checker.getSymbolAtLocation(d.name) : undefined;
        const l = sym && this.fn.locals.get(sym);
        if (l?.box) fresh.push(`${l.box} = ::std::make_shared<${cppType(l.t)}>(*${l.box})`);
      }
      if (fresh.length) inc = inc ? `(${fresh.join(', ')}, ${inc})` : fresh.join(', ');
    }
    const l = this.pushLoop(label);
    o.line(`for (${init}; ${cond}; ${inc}) {`);
    o.indent(1);
    this.block(s.statement, o, false);
    this.loopEnd(o, l, 'cont');
    o.indent(-1);
    o.line('}');
    this.loopEnd(o, l, 'brk');
    this.fn.labels.pop();
    o.close();
  }

  protected whileStmt(s: TS.WhileStatement, o: Out, label: string | null): void {
    const l = this.pushLoop(label);
    o.line(`while (${this.cond(s.expression)}) {`);
    o.indent(1);
    this.block(s.statement, o, false);
    this.loopEnd(o, l, 'cont');
    o.indent(-1);
    o.line('}');
    this.loopEnd(o, l, 'brk');
    this.fn.labels.pop();
  }

  protected doStmt(s: TS.DoStatement, o: Out, label: string | null): void {
    const l = this.pushLoop(label);
    o.line('do {');
    o.indent(1);
    this.block(s.statement, o, false);
    this.loopEnd(o, l, 'cont');
    o.indent(-1);
    o.line(`} while (${this.cond(s.expression)});`);
    this.loopEnd(o, l, 'brk');
    this.fn.labels.pop();
  }

  protected forOfStmt(s: TS.ForOfStatement, o: Out, label: string | null): void {
    const ts = this.ts;
    if (s.awaitModifier) {
      this.error(s, 'for await is not supported');
      return;
    }
    const iter = this.matchAsArray(this.expr(s.expression));
    o.open('{');
    const init = s.initializer;
    let decl: TS.VariableDeclaration | null = null;
    if (ts.isVariableDeclarationList(init)) decl = init.declarations[0];
    else {
      this.error(init, 'for...of needs a variable declaration (`for (const x of list)`)');
      o.close();
      return;
    }
    const t = iter.t;
    if (t.k === 'array' || t.k === 'set' || t.k === 'map' || t.k === 'string') {
      const coll = this.declareTemp(o, t, iter.c);
      const idx = this.declareTemp(o, T.int, '0');
      const count = t.k === 'array' ? `${coll}.length()` : t.k === 'string' ? `${coll}.length()` : `${coll}.slotCount()`;
      const l = this.pushLoop(label);
      const next = t.k === 'string' ? `${idx} = ${coll}.nextCodePoint(${idx})` : `${idx}++`;
      o.line(`for (; ${idx} < ${count}; ${next}) {`);
      o.indent(1);
      if (t.k === 'set' || t.k === 'map') o.line(`if (!${coll}.slotLive(${idx})) continue;`);
      if (t.k === 'map') {
        if (!ts.isArrayBindingPattern(decl.name) || decl.name.elements.length !== 2) this.error(decl.name, 'iterate a Map with `for (const [key, value] of map)`');
        else {
          const [ke, ve] = decl.name.elements;
          if (ts.isBindingElement(ke) && ts.isIdentifier(ke.name)) this.declare(o, this.checker.getSymbolAtLocation(ke.name), ke.name.text, t.key, `${coll}.keyAt(${idx})`, ke);
          if (ts.isBindingElement(ve) && ts.isIdentifier(ve.name)) this.declare(o, this.checker.getSymbolAtLocation(ve.name), ve.name.text, t.val, `${coll}.valueAt(${idx})`, ve, t.val.k === 'value');
        }
      } else if (!ts.isIdentifier(decl.name)) this.error(decl.name, 'destructuring is not supported here');
      else {
        const el = t.k === 'array' ? t.elem : t.k === 'set' ? t.elem : T.string;
        const get = t.k === 'array' ? `${coll}.get(${idx})` : t.k === 'set' ? `${coll}.keyAt(${idx})` : `${coll}.substring(${idx}, ${coll}.nextCodePoint(${idx}))`;
        this.declare(o, this.checker.getSymbolAtLocation(decl.name), decl.name.text, el, get, decl, el.k === 'value');
      }
      this.block(s.statement, o, false);
      this.loopEnd(o, l, 'cont');
      o.indent(-1);
      o.line('}');
      this.loopEnd(o, l, 'brk');
      this.fn.labels.pop();
    } else if (t.k !== 'error') this.error(s.expression, `for...of over ${describe(t)} is not supported (arrays, Map, Set, string)`);
    o.close();
  }

  /**
   * for (const k in x): JS keys as strings — arrays: indices, Record (Map with string keys) / JSON objects:
   * their keys (Object.keys order), script class instances (not components): their fields (base class first).
   */
  protected forInStmt(s: TS.ForInStatement, o: Out, label: string | null): void {
    const ts = this.ts;
    const init = s.initializer;
    if (!ts.isVariableDeclarationList(init) || !ts.isIdentifier(init.declarations[0].name)) {
      this.error(init, 'for...in needs a variable declaration (`for (const key in obj)`)');
      return;
    }
    const decl = init.declarations[0];
    const name = decl.name as TS.Identifier;
    const en = this.enumObject(s.expression);
    const iter: Expr = en ? { c: '', t: T.array(T.string) } : this.expr(s.expression);
    const t = iter.t;
    let keys: string | null = null;
    let indices: string | null = null;
    const tsName = this.checker.getTypeAtLocation(s.expression).getSymbol()?.name;
    if (t.k === 'map' && (tsName === 'Map' || tsName === 'WeakMap')) {
      this.error(s.expression, 'for...in over a Map lists nothing in JavaScript (Map keys are not properties): use for (const [key, value] of map)');
      return;
    }
    if (en) keys = `${NS}Array<${NS}String>{${en.entries.map(([k]) => strLit(k)).join(', ')}}`;
    else if ((t.k === 'map' && t.key.k === 'string') || t.k === 'json') keys = `${NS}rt::objectKeys(${iter.c})`;
    else if (t.k === 'map' && isNumeric(t.key)) {
      // Record<number, V>: JS lists integer keys in ascending order
      keys = `({ auto m_ = ${iter.c}; std::vector<${cppType(t.key)}> v_; for (int32_t i_ = 0; i_ < m_.slotCount(); i_++) if (m_.slotLive(i_)) v_.push_back(m_.keyAt(i_)); std::sort(v_.begin(), v_.end()); ${NS}Array<${NS}String> k_ = ${NS}Array<${NS}String>::create(); for (auto& x_ : v_) k_.push(${NS}cat(x_)); k_; })`;
    }
    else if (t.k === 'array') indices = `${iter.c}.length()`;
    else if (t.k === 'class') {
      const ci = t.cls.info as ClassInfo;
      if (ci.isScript || ci.isBehaviour) {
        this.error(s.expression, `for...in over a component (${ci.name}) is not supported: its keys include the engine's internal fields`);
        return;
      }
      const names: string[] = [];
      const chain: ClassInfo[] = [];
      for (let c: ClassInfo | null = ci; c; c = c.base) chain.unshift(c);
      for (const c of chain) {
        // parameter properties are assigned before the class fields' initializers
        for (const fi of c.fields) if (!fi.isStatic && fi.paramProp) names.push(fi.name);
        for (const fi of c.fields) if (!fi.isStatic && !fi.paramProp) names.push(fi.name);
      }
      keys = `${NS}Array<${NS}String>{${names.map((n) => strLit(n)).join(', ')}}`;
    } else if (t.k !== 'error') {
      this.error(s.expression, `for...in over ${describe(t)} is not supported (arrays, Records, JSON objects, script class instances)`);
      return;
    } else return;
    o.open('{');
    const idx = this.declareTemp(o, T.int, '0');
    const l = this.pushLoop(label);
    if (indices) {
      const count = this.declareTemp(o, T.int, indices);
      o.line(`for (; ${idx} < ${count}; ${idx}++) {`);
      o.indent(1);
      this.declare(o, this.checker.getSymbolAtLocation(name), name.text, T.string, `${NS}cat(${idx})`, decl);
    } else {
      const coll = this.declareTemp(o, T.array(T.string), keys!);
      o.line(`for (; ${idx} < ${coll}.length(); ${idx}++) {`);
      o.indent(1);
      this.declare(o, this.checker.getSymbolAtLocation(name), name.text, T.string, `${coll}.get(${idx})`, decl);
    }
    this.block(s.statement, o, false);
    this.loopEnd(o, l, 'cont');
    o.indent(-1);
    o.line('}');
    this.loopEnd(o, l, 'brk');
    this.fn.labels.pop();
    o.close();
  }

  protected switchStmt(s: TS.SwitchStatement, o: Out, label: string | null): void {
    const ts = this.ts;
    const v = this.expr(s.expression);
    const clauses = s.caseBlock.clauses;
    const direct = (v.t.k === 'int' || v.t.k === 'enum') && clauses.every((c) => !ts.isCaseClause(c) || this.isConstCase(c.expression));
    o.open('{');
    const l = { name: label, brk: `brk${++this.labelN}_`, cont: null, loop: false, usedBrk: false };
    if (direct) {
      o.line(`switch (${v.c}) {`);
    } else {
      // general case: find the clause index first (strings, floats...), then a C++ switch on it
      const sv = this.declareTemp(o, v.t.k === 'stdstr' ? T.string : v.t, this.coerce(v, v.t.k === 'stdstr' ? T.string : v.t, s.expression));
      const m = this.declareTemp(o, T.int, '-1');
      let first = true;
      clauses.forEach((c, i) => {
        if (!ts.isCaseClause(c)) return;
        const ce = this.expr(c.expression, v.t);
        o.line(`${first ? '' : 'else '}if (${this.equality(sv, v.t, ce, c.expression)}) ${m} = ${i};`);
        first = false;
      });
      const def = clauses.findIndex((c) => ts.isDefaultClause(c));
      if (def >= 0) o.line(`${first ? '' : 'else '}${m} = ${def};`);
      o.line(`switch (${m}) {`);
    }
    this.fn.labels.push(l as never);
    clauses.forEach((c, i) => {
      if (ts.isDefaultClause(c)) o.line('default: {');
      else if (direct) o.line(`case ${this.coerce(this.expr(c.expression, v.t), v.t, c.expression)}: {`);
      else o.line(`case ${i}: {`);
      o.indent(1);
      for (const st of c.statements) this.stmt(st, o);
      o.indent(-1);
      o.line('}');
    });
    o.line('}');
    if (l.usedBrk) o.line(`${l.brk}:;`);
    this.fn.labels.pop();
    o.close();
  }

  protected isConstCase(e: TS.Expression): boolean {
    const ts = this.ts;
    if (ts.isNumericLiteral(e)) return Number.isInteger(Number(e.text));
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken) return this.isConstCase(e.operand);
    if (ts.isPropertyAccessExpression(e)) {
      const d = this.declOf(this.resolveSymbol(e.name));
      return !!d && ts.isEnumMember(d);
    }
    return false;
  }

  protected localFunction(f: TS.FunctionDeclaration, o: Out): void {
    if (!f.name || !f.body) return;
    const sym = this.checker.getSymbolAtLocation(f.name);
    const recursive = (() => {
      let rec = false;
      const v = (n: TS.Node) => {
        if (this.ts.isIdentifier(n) && n !== f.name && this.checker.getSymbolAtLocation(n) === sym) rec = true;
        this.ts.forEachChild(n, v);
      };
      v(f.body);
      return rec;
    })();
    if (recursive) {
      this.error(f.name, 'recursive local functions are not supported (make it a method or a module function)');
      return;
    }
    if (f.asteriskToken || this.hasModifier(f, this.ts.SyntaxKind.AsyncKeyword)) {
      this.error(f.name, 'local generator / async functions are not supported (use a method)');
      return;
    }
    const lam = this.lambda(f, undefined);
    const t = lam.t;
    this.declare(o, sym, f.name.text, t, lam.c, f);
  }

  /** Expression statements: assignments, calls, ++ / --, yield / await. */
  protected exprStatement(e: TS.Expression, o: Out): void {
    const ts = this.ts;
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (ts.isYieldExpression(e)) return this.yieldStmt(e, o);
    if (ts.isAwaitExpression(e)) return this.awaitStmt(e, o);
    if (ts.isCallExpression(e) && e.questionDotToken === undefined && ts.isPropertyAccessExpression(e.expression) && e.expression.questionDotToken) {
      // a?.b(): statement form
      const recv = this.expr(e.expression.expression);
      const t = this.tmp();
      o.line(`{ auto ${t} = ${recv.c}; if (${this.truthy({ c: t, t: recv.t }, e)}) { ${this.callOn({ c: t, t: recv.t }, e.expression, e).c}; } }`);
      return;
    }
    const code = this.exprCode(e);
    if (code) o.line(`${code};`);
  }

  /** Code of an expression used for its effect (no value). */
  exprCode(e: TS.Expression): string {
    const ts = this.ts;
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) return this.assign(e, true).c;
      if (op === ts.SyntaxKind.CommaToken) return `${this.exprCode(e.left)}, ${this.exprCode(e.right)}`;
    }
    if ((ts.isPrefixUnaryExpression(e) || ts.isPostfixUnaryExpression(e)) && (e.operator === ts.SyntaxKind.PlusPlusToken || e.operator === ts.SyntaxKind.MinusMinusToken))
      return this.increment(e, true).c;
    const x = this.expr(e);
    if (x.t.k === 'task' || x.t.k === 'coroutine' || x.t.k === 'generator') return `(void)${x.c}`;
    return x.c;
  }

  protected yieldStmt(y: TS.YieldExpression, o: Out): void {
    if (this.fn.kind !== 'gen') {
      this.error(y, 'yield outside a generator method');
      return;
    }
    const n = ++this.labelN;
    let wait = `${NS}waitFrame()`;
    if (y.expression) {
      const ts = this.ts;
      const e = y.expression;
      const isNull = e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === 'undefined');
      if (!isNull) {
        const x = this.expr(e);
        if (x.t.k === 'wait') wait = x.c;
        else if (x.t.k === 'generator') wait = `${NS}waitNested(${x.c})`;
        else if (x.t.k === 'coroutine') wait = `${NS}waitRoutine(${x.c})`;
        else if (x.t.k === 'asyncop') wait = `${NS}waitOperation(${x.c})`;
        else if (x.t.k === 'awaitop') wait = this.awaitToWait(x, e);
        else if (x.t.k !== 'error') this.error(e, `cannot yield ${describe(x.t)}: yield null, new WaitForSeconds(t), new WaitUntil(() => ...), a coroutine or another generator`);
      }
    }
    o.line(`out_ = ${wait}; resume_ = &&y${n}_; return true;`);
    o.indent(-1);
    o.line(`y${n}_:;`);
    o.indent(1);
  }

  protected awaitToWait(x: Expr, node: TS.Node): string {
    // `yield Awaitable.waitForSecondsAsync(t)` in a coroutine
    const m = new RegExp(`^${NS.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')}(nextFrameAsync|waitForSecondsAsync|waitForSecondsRealtimeAsync)\\((.*)\\)$`).exec(x.c);
    if (!m) {
      this.error(node, 'only Awaitable.nextFrameAsync / waitForSecondsAsync / waitForSecondsRealtimeAsync can be yielded from a coroutine');
      return `${NS}waitFrame()`;
    }
    const arg = m[2].replace(/, [^,]*$/, '');
    return m[1] === 'nextFrameAsync' ? `${NS}waitFrame()` : m[1] === 'waitForSecondsAsync' ? `${NS}waitForSeconds(${arg})` : `${NS}waitForSecondsRealtime(${arg})`;
  }

  /** `await f()` whose value is used (f: an async method returning Promise<T>): the task kept in a frame member, read after resuming. */
  protected awaitValue(a: TS.AwaitExpression, o: Out): Expr | null {
    if (this.fn.kind !== 'async') {
      this.error(a, 'await outside an async method');
      return null;
    }
    const x = this.expr(a.expression);
    if (x.t.k !== 'task' || !x.t.ret) {
      if (x.t.k !== 'error') this.error(a.expression, `await with a value needs an async method returning Promise<T> (not ${describe(x.t)})`);
      return null;
    }
    const n = ++this.labelN;
    const slot = `aw${n}_`;
    this.fn.hoisted!.push(`${cppType(x.t)} ${slot}{};`);
    o.line(`${slot} = ${x.c};`);
    o.line(`await_ = ${NS}awaitTask(${slot}); resume_ = &&a${n}_; return;`);
    o.indent(-1);
    o.line(`a${n}_:;`);
    o.indent(1);
    return { c: `${slot}->result_`, t: x.t.ret, fresh: true };
  }

  protected awaitStmt(a: TS.AwaitExpression, o: Out): void {
    if (this.fn.kind !== 'async') {
      this.error(a, 'await outside an async method');
      return;
    }
    const x = this.expr(a.expression);
    let op: string;
    if (x.t.k === 'awaitop') op = x.c;
    else if (x.t.k === 'task') op = `${NS}awaitTask(${x.c})`;
    else if (x.t.k === 'asyncop') op = `${NS}awaitOperation(${x.c})`;
    else {
      if (x.t.k !== 'error') this.error(a.expression, `cannot await ${describe(x.t)}: await Awaitable.nextFrameAsync() / waitForSecondsAsync(t) / waitForSecondsRealtimeAsync(t) or another async method`);
      return;
    }
    const n = ++this.labelN;
    o.line(`await_ = ${op}; resume_ = &&a${n}_; return;`);
    o.indent(-1);
    o.line(`a${n}_:;`);
    o.indent(1);
  }

  // ---------------------------------------------------------------- value-type aliasing checks

  /** A value-type expression is fresh when it is a new object (TS would not share it). */
  isFresh(e: TS.Expression): boolean {
    const ts = this.ts;
    while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) e = e.expression;
    if (ts.isNewExpression(e) || ts.isCallExpression(e) || ts.isBinaryExpression(e) || ts.isPrefixUnaryExpression(e)) return true;
    if (ts.isConditionalExpression(e)) return this.isFresh(e.whenTrue) && this.isFresh(e.whenFalse);
    if (ts.isPropertyAccessExpression(e)) {
      const s = this.resolveSymbol(e.name);
      const d = this.declOf(s);
      if (!d) return false;
      if (this.isProjectFile(d.getSourceFile())) return this.ts.isGetAccessorDeclaration(d) ? false : false;
      const key = this.apiKey(s);
      const entry = key ? this.profile.api[key] : undefined;
      return !!entry && !entry.live;
    }
    return false;
  }

  /** `e` (a value-type local used as a whole) may be stored by reference in TS from here on. */
  noteEscape(e: TS.Expression): void {
    const ts = this.ts;
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (!ts.isIdentifier(e)) return;
    const s = this.valueSymbol(e);
    const l = s && this.findLocal(s);
    if (l && l.t.k === 'value' && l.escapedAt < 0) l.escapedAt = e.getStart();
  }

  /** Called before mutating a value-type variable in place (`v.x = 1`, `v.normalize()`). */
  checkMutation(root: TS.Expression, node: TS.Node): void {
    const ts = this.ts;
    if (!ts.isIdentifier(root)) return;
    const s = this.checker.getSymbolAtLocation(root);
    const l = s && this.findLocal(s);
    if (!l || l.t.k !== 'value') return;
    if (l.isParam) {
      this.error(node, `mutating parameter '${root.text}' would change the caller's ${describe(l.t)} in TypeScript (objects are shared) but not in C++ (values): copy it first (\`const v = ${root.text}.clone()\`)`);
      return;
    }
    if (l.aliased) {
      this.error(node, `'${root.text}' was initialized from another variable / field: in TypeScript both share one ${describe(l.t)} and this change would affect both; in C++ math types are values. Use .clone() when you mean a copy, or modify the original`);
      return;
    }
    if (l.escapedAt >= 0 && l.escapedAt < node.getStart()) {
      this.error(node, `'${root.text}' was stored (or passed) earlier: in TypeScript that place shares this ${describe(l.t)} and would see this change; in C++ it got a copy. Mutate before storing, or store a .clone()`);
    }
  }

  // ---------------------------------------------------------------- expressions

  /** Condition (bool) of an expression with JS truthiness. */
  cond(e: TS.Expression): string {
    return this.truthy(this.expr(e, T.bool), e);
  }

  /**
   * True when only the truthiness of `n`'s value is used (a condition, `!x`, the left of `||`, `x === true`...):
   * there an optional chain's `undefined` and false / 0 / '' behave alike, so `a?.b` may give a non-nullable value.
   */
  protected truthOnly(n: TS.Node): boolean {
    const ts = this.ts;
    const K = ts.SyntaxKind;
    let c: TS.Node = n;
    let p = c.parent;
    while (p && ts.isParenthesizedExpression(p)) {
      c = p;
      p = p.parent;
    }
    if (!p) return false;
    if ((ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) && p.expression === c) return true;
    if (ts.isForStatement(p) && p.condition === c) return true;
    if (ts.isConditionalExpression(p) && p.condition === c) return true;
    if (ts.isPrefixUnaryExpression(p) && p.operator === K.ExclamationToken) return true;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      const other = p.left === c ? p.right : p.left;
      if ((op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken) && other.kind === K.TrueKeyword) return true;
      // a || b: a only decides (a falsy → b either way); a && b / b of either: the result is that value
      if (op === K.BarBarToken && p.left === c) return true;
      if (op === K.BarBarToken || op === K.AmpersandAmpersandToken) return this.truthOnly(p);
    }
    return false;
  }

  /** An optional chain giving a bool / number whose zero value may stand for `undefined` (see truthOnly). */
  protected falsyChain(t: CType, n: TS.Node): boolean {
    return (t.k === 'bool' || t.k === 'float' || t.k === 'int') && (this.truthOnly(n) || this.valueUnused(n));
  }

  /** The value of `n` is thrown away (`f?.();` as a statement, `void f?.()`). */
  protected valueUnused(n: TS.Node): boolean {
    const ts = this.ts;
    let p = n.parent;
    while (p && ts.isParenthesizedExpression(p)) p = p.parent;
    return !!p && (ts.isExpressionStatement(p) || ts.isVoidExpression(p));
  }

  truthy(x: Expr, node: TS.Node): string {
    switch (x.t.k) {
      case 'bool': return x.c;
      case 'float': return `${NS}rt::truthy(${x.c})`;
      case 'int': return `(${x.c} != 0)`;
      case 'enum': return x.t.e.isString ? `(bool)(${x.c})` : `(${x.c} != 0)`;
      case 'string': return `(bool)(${x.c})`;
      case 'stdstr': return `!(${x.c}).empty()`;
      case 'handle': case 'class': case 'array': case 'map': case 'set': case 'func': case 'generator': case 'coroutine': case 'asyncop': case 'task': case 'iface': case 'event': case 'numUnion':
        return `(bool)(${x.c})`;
      case 'tparam': return `${NS}rt::truthyAny(${x.c})`;
      case 'asset': case 'scene': return `(${x.c} != nullptr)`;
      case 'null': return 'false';
      case 'value': return 'true';
      case 'opt': return `${NS}rt::truthy(${x.c})`;
      case 'json': return `${NS}rt::truthy(${x.c})`;
      case 'error': return x.c;
      default:
        this.error(node, `${describe(x.t)} cannot be used as a condition`);
        return 'false';
    }
  }

  /** Converts an expression to a target type (numeric conversions, null, string literals). */
  coerce(x: Expr, to: CType, node: TS.Node): string {
    if (to.k === 'stdstr') to = T.string;
    const f = x.t;
    if (to.k === 'error' || f.k === 'error') return x.c;
    if (x.lit !== undefined && (to.k === 'float' || to.k === 'int')) {
      if (to.k === 'int' && Number.isInteger(x.lit)) return intLit(x.lit);
      if (to.k === 'float') return floatLit(x.lit);
    }
    if (sameType(f, to)) return x.cat ? `${NS}cat(${x.cat.join(', ')})` : x.c;
    if (to.k === 'handle' && this.isStringHandle(to.name) && isStringy(f)) return `${NS}${to.name}(${this.coerce(x, T.string, node)})`;
    if (to.k === 'string' && f.k === 'handle' && this.isStringHandle(f.name)) return `${NS}String((${x.c}).reference())`;
    if (to.k === 'numUnion') {
      if (f.k === 'null') return zeroValue(to);
      if (isNumeric(f)) return `${cppType(to)}(${this.coerce(x, T.float, node)})`;
      if (f.k === to.object.k) return `${cppType(to)}(${this.coerce(x, to.object, node)})`;
    }
    if (f.k === 'numUnion') {
      if (isNumeric(to)) return this.coerce({ c: `(${x.c}).number()`, t: T.float }, to, node);
      if (to.k === f.object.k) return this.coerce({ c: `(${x.c}).object()`, t: f.object }, to, node);
    }
    if (to.k === 'float') {
      if (f.k === 'int') return `(float)(${x.c})`;
      if (f.k === 'enum' && !f.e.isString) return `(float)(${x.c})`;
      if (f.k === 'bool') return `(${x.c} ? 1.0f : 0.0f)`;
    }
    if (to.k === 'int') {
      if (f.k === 'float') return `${NS}rt::toInt32(${x.c})`;
      if (f.k === 'enum' && !f.e.isString) return `(int32_t)(${x.c})`;
      if (f.k === 'bool') return `(${x.c} ? 1 : 0)`;
    }
    if (to.k === 'enum' && !to.e.isString) {
      if (f.k === 'int' || f.k === 'float') return `(${to.e.cpp})(${f.k === 'float' ? `${NS}rt::toInt32(${x.c})` : x.c})`;
    }
    if (to.k === 'bool' && f.k !== 'void') return this.truthy(x, node);
    if (to.k === 'string') {
      if (f.k === 'stdstr') return `${NS}String(${x.c})`;
      if (x.cat) return `${NS}cat(${x.cat.join(', ')})`;
      if (f.k === 'enum' && f.e.isString) return x.c;
    }
    // JSON values: stored (toJson) / read as a type (fromJson)
    if (to.k === 'json') {
      if (f.k === 'null') return `${NS}Json(nullptr)`;
      if (f.k === 'handle' && this.isStringHandle(f.name)) return `${NS}rt::toJson((${x.c}).reference())`;
      if (!this.jsonConvertible(f)) {
        this.error(node, `${describe(f)} cannot be stored in an unknown / JSON value (numbers, strings, booleans, arrays, Records and classes can)`);
        return `${NS}Json()`;
      }
      if (f.k === 'class') this.needJson(f);
      const src = isStringy(f) || x.cat ? this.coerce(x, T.string, node) : x.lit !== undefined ? floatLit(x.lit) : f.k === 'enum' && !f.e.isString ? `(int32_t)(${x.c})` : x.c;
      return `${NS}rt::toJson(${src})`;
    }
    if (f.k === 'json' && to.k !== 'bool') {
      if (!this.jsonConvertible(to)) {
        this.error(node, `an unknown / JSON value cannot become ${describe(to)}`);
        return zeroValue(to);
      }
      if (to.k === 'enum') return to.e.isString ? `${NS}rt::fromJson<${NS}String>(${x.c})` : `(${to.e.cpp})${NS}rt::fromJson<int32_t>(${x.c})`;
      this.needJson(to);
      return `${NS}rt::fromJson<${cppType(to.k === 'stdstr' ? T.string : to)}>(${x.c})`;
    }
    // a new array of JSON values used as T[] (Object.values(Mode).filter((v) => typeof v === 'number')): converted copies
    if (to.k === 'array' && f.k === 'array' && f.elem.k === 'json' && x.fresh && this.jsonConvertible(to.elem))
      return `({ auto f_ = ${x.c}; auto o_ = ${cppType(to)}::create(); for (int32_t i_ = 0; i_ < f_.length(); i_++) o_.push(${this.coerce({ c: 'f_.get(i_)', t: T.json }, to.elem, node)}); o_; })`;
    if (to.k === 'opt' && f.k !== 'null' && f.k !== 'opt') return `${cppType(to)}(${this.coerce(x, to.inner, node)})`;
    if (f.k === 'opt' && to.k !== 'opt' && to.k !== 'bool') return this.coerce({ c: `(${x.c}).value()`, t: f.inner }, to, node);
    if (f.k === 'opt' && to.k === 'opt') return `${NS}rt::optCast<${cppType(to.inner)}>(${x.c})`;
    if (f.k === 'null') {
      if (isNullable(to)) return to.k === 'asset' || cppType(to).endsWith('*') ? 'nullptr' : `${cppType(to)}()`;
      this.error(node, `null where a ${describe(to)} is expected (${describe(to)} has no null in C++)`);
      return zeroValue(to);
    }
    if (to.k === 'class' && f.k === 'class') {
      // upcast (Ref<Derived> -> Ref<Base>) is implicit; a downcast is TS narrowing (`a instanceof Sub` then `f(a)`)
      const fi = f.cls.info as ClassInfo | null;
      const ti = to.cls.info as ClassInfo | null;
      let down = false;
      // (by declarations: the target class may not be analyzed yet)
      for (let b = ti ? this.baseClassDecl(ti.node) : null; b?.kind === 'user' && fi; b = this.baseClassDecl(b.decl)) if (b.decl === fi.node) down = true;
      if (down) return `${NS}Ref<${classCpp(to.cls.cpp, to.targs)}>(static_cast<${classCpp(to.cls.cpp, to.targs)}*>((${x.c}).get()))`;
      return x.c;
    }
    if (to.k === 'iface') {
      if (f.k === 'class') {
        const ci = f.cls.info as ClassInfo | null;
        if (ci && this.implementsIface(ci, to)) return `${cppType(to)}(${x.c})`;
        this.error(node, `${describe(f)} is used as ${describe(to)}: add \`implements ${describe(to)}\` to the class (C++ needs it declared)`);
        return x.c;
      }
      if (f.k === 'iface') {
        const fi = f.iface.info as IfaceInfo;
        const want = classCpp(to.iface.cpp, to.targs);
        const sub = (i: IfaceInfo, t: CType): boolean => classCpp((t as Extract<CType, { k: 'iface' }>).iface.cpp, (t as Extract<CType, { k: 'iface' }>).targs) === want || i.bases.some((b) => sub(b.info, b.t));
        if (fi && sub(fi, f)) return `${cppType(to)}(${x.c})`;
        this.error(node, `${describe(f)} is not known to extend ${describe(to)} (cast it with 'as')`);
        return x.c;
      }
    }
    if (to.k === 'func' && f.k === 'func') return x.c;
    {
      const e = this.coerceEngine(x, to, node);
      if (e !== undefined) return e;
    }
    if (to.k === 'handle' && to.members && f.k === 'handle' && !f.members && to.members.includes(f.name))
      return `${NS}AnyHandle::of(${x.c}, ${to.members.indexOf(f.name)})`;
    if (to.k === 'array' && f.k === 'array' && to.elem.k === 'handle' && to.elem.members && f.elem.k === 'handle' && !f.elem.members && to.elem.members.includes(f.elem.name))
      return `${NS}rt::anyHandles(${x.c}, ${to.elem.members.indexOf(f.elem.name)})`;
    if (to.k === 'array' && f.k === 'array' && x.c.endsWith('::create()')) return `${cppType(to)}::create()`;
    if (to.k === 'void') return x.c;
    if ((to.k === 'map' || to.k === 'set') && f.k === to.k) return x.c;
    this.error(node, `cannot convert ${describe(f)} to ${describe(to)}`);
    return x.c;
  }

  /** Code + type of an expression (`expected` guides literals, [] and lambdas). */
  expr(e: TS.Expression, expected?: CType): Expr {
    const pre = this.engineExpr(e, expected);
    if (pre) return pre;
    const x = this.exprRaw(e, expected);
    if (x.t.k === 'numUnion') {
      const narrowed = this.quietMapType(this.checker.getTypeAtLocation(e), e);
      if (narrowed && isNumeric(narrowed)) return { c: `(${x.c}).number()`, t: T.float };
      if (narrowed && narrowed.k === x.t.object.k)
        return { c: `(${x.c}).object()`, t: x.t.object };
    }
    if (x.t.k === 'json') {
      // TypeScript knows more here (typeof / Array.isArray narrowing, JsonAsset<T>): the typed value
      const jt = this.checker.getTypeAtLocation(e);
      if (jt.flags & (this.ts.TypeFlags.Any | this.ts.TypeFlags.Unknown)) return x;
      const to = this.quietMapType(jt, e);
      if (!to || to.k === 'json' || to.k === 'error' || to.k === 'void' || to.k === 'null' || !this.jsonConvertible(to)) return x;
      return { c: this.coerce(x, to, e), t: to };
    }
    if (x.t.k !== 'opt') return x;
    // TypeScript narrowed it here (checked / `!`): the value itself
    const tt = this.checker.getTypeAtLocation(e);
    const F = this.ts.TypeFlags;
    const maybeNull = (t: TS.Type) => !!(t.flags & (F.Null | F.Undefined | F.Void | F.Any | F.Unknown));
    if (maybeNull(tt) || (tt.isUnion() && tt.types.some(maybeNull))) return x;
    return { c: `(${x.c}).value()`, t: x.t.inner };
  }

  protected exprRaw(e: TS.Expression, expected?: CType): Expr {
    const ts = this.ts;
    const K = ts.SyntaxKind;
    switch (e.kind) {
      case K.ParenthesizedExpression: {
        const x = this.expr((e as TS.ParenthesizedExpression).expression, expected);
        return { ...x, c: x.lit !== undefined || x.cat ? x.c : `(${x.c})` };
      }
      case K.NumericLiteral: {
        const v = Number((e as TS.NumericLiteral).text);
        const intText = /^\d+$/.test((e as TS.NumericLiteral).text) && isInt32(v);
        return { c: floatLit(v), t: intText && expected?.k === 'int' ? T.int : T.float, lit: v, fresh: true };
      }
      case K.BigIntLiteral: return this.error(e, 'bigint is not supported');
      case K.StringLiteral: case K.NoSubstitutionTemplateLiteral: {
        const s = (e as TS.StringLiteral).text;
        return { c: strLit(s), t: T.string, str: s, fresh: true };
      }
      case K.TemplateExpression: {
        const te = e as TS.TemplateExpression;
        const parts: string[] = [];
        if (te.head.text) parts.push(strLit(te.head.text));
        for (const sp of te.templateSpans) {
          parts.push(this.catPiece(this.expr(sp.expression), sp.expression));
          if (sp.literal.text) parts.push(strLit(sp.literal.text));
        }
        return { c: `${NS}cat(${parts.join(', ')})`, t: T.string, cat: parts, fresh: true };
      }
      case K.TrueKeyword: return { c: 'true', t: T.bool };
      case K.FalseKeyword: return { c: 'false', t: T.bool };
      case K.NullKeyword: return { c: 'nullptr', t: T.null };
      case K.ThisKeyword: return this.thisExpr(e);
      case K.SuperKeyword: return this.error(e, "'super' is only supported as super.method(...) and super(...)");
      case K.Identifier: return this.identifier(e as TS.Identifier, expected);
      case K.PropertyAccessExpression: return this.propertyAccess(e as TS.PropertyAccessExpression);
      case K.ElementAccessExpression: return this.elementAccess(e as TS.ElementAccessExpression);
      case K.CallExpression: return this.call(e as TS.CallExpression, expected);
      case K.NewExpression: return this.newExpr(e as TS.NewExpression, expected);
      case K.BinaryExpression: return this.binary(e as TS.BinaryExpression, expected);
      case K.PrefixUnaryExpression: return this.prefix(e as TS.PrefixUnaryExpression, expected);
      case K.PostfixUnaryExpression: return this.increment(e as TS.PostfixUnaryExpression, false);
      case K.ConditionalExpression: {
        const c = e as TS.ConditionalExpression;
        // EDITOR ? a : b, Application.platform === … ? a : b: only the live branch (the other may use unavailable API)
        const known = this.buildConstant(c.condition);
        if (known !== undefined) return this.expr(known ? c.whenTrue : c.whenFalse, expected);
        const a = this.expr(c.whenTrue, expected);
        const b = this.expr(c.whenFalse, expected ?? a.t);
        const t = this.unify(a, b, expected, c);
        return { c: `(${this.cond(c.condition)} ? ${this.coerce(a, t, c.whenTrue)} : ${this.coerce(b, t, c.whenFalse)})`, t, fresh: this.isFresh(c) };
      }
      case K.NonNullExpression: return this.expr((e as TS.NonNullExpression).expression, expected);
      case K.AsExpression: case K.TypeAssertionExpression: case K.SatisfiesExpression: return this.asExpr(e as TS.AsExpression, expected);
      case K.ArrowFunction: case K.FunctionExpression: return this.lambda(e as TS.ArrowFunction, expected);
      case K.ArrayLiteralExpression: return this.arrayLiteral(e as TS.ArrayLiteralExpression, expected);
      case K.ObjectLiteralExpression: {
        const ct = this.checker.getContextualType(e as TS.ObjectLiteralExpression);
        const rt = ct && this.recordArgs(ct) ? this.mapType(ct, e, 'record') : expected?.k === 'map' ? expected : null;
        if (rt) return rt.k === 'map' ? this.recordLiteral(e as TS.ObjectLiteralExpression, rt) : rt.k === 'error' ? { c: '0', t: T.error } : this.error(e, 'object literals are not supported (declare a class)');
        return this.error(e, (e as TS.ObjectLiteralExpression).properties.some((p) => this.ts.isMethodDeclaration(p)) ? 'this object literal with methods is not supported: spreads, quoted / computed names, async / generator methods, local functions or variables reassigned after the object is made (declare a class)' : 'object literals are not supported (declare a class)');
      }
      case K.TypeOfExpression: {
        // types are static: the answer is known at compile time (a function value may be null → 'object' / 'undefined')
        const opnd = (e as TS.TypeOfExpression).expression;
        const x = this.expr(opnd);
        const k = x.t.k;
        if (k === 'json') return { c: `(${x.c}).typeOf()`, t: T.string, fresh: true };
        if (k === 'numUnion') return { c: `((${x.c}).isNumber() ? ${strLit('number')} : ${strLit('object')})`, t: T.string };
        const name = k === 'float' || k === 'int' || (k === 'enum' && !x.t.e.isString) ? 'number' : k === 'string' || k === 'stdstr' || (k === 'enum' && x.t.e.isString) ? 'string' : k === 'bool' ? 'boolean' : k === 'func' ? 'function' : k === 'error' ? '' : 'object';
        if (k === 'error') return x;
        if (k === 'func') {
          const ot = this.checker.getTypeAtLocation(opnd);
          const undef = ot.isUnion() && ot.types.some((u) => u.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void));
          return { c: `((${x.c}) ? ${strLit('function')} : ${strLit(undef ? 'undefined' : 'object')})`, t: T.string, fresh: true };
        }
        const pure = ts.isIdentifier(opnd) || ts.isPropertyAccessExpression(opnd) || opnd.kind === K.ThisKeyword;
        return { c: pure ? strLit(name) : `((void)(${x.c}), ${strLit(name)})`, t: T.string, fresh: true };
      }
      case K.VoidExpression: return { c: `(void)(${this.expr((e as TS.VoidExpression).expression).c})`, t: T.void };
      case K.DeleteExpression: return this.error(e, 'delete is not supported (use Map.delete / array splice)');
      case K.YieldExpression: return this.error(e, 'yield is supported as a statement only (`yield x;`)');
      case K.AwaitExpression: return this.error(e, 'await is supported as a statement only (`await x;`)');
      case K.SpreadElement: return this.error(e, 'spread (...) is not supported');
      case K.TaggedTemplateExpression: return this.error(e, 'tagged templates are not supported');
      case K.ClassExpression: return this.error(e, 'class expressions are not supported');
      case K.RegularExpressionLiteral: {
        // one compiled program per literal (static), a new RegExp object (own lastIndex) per evaluation like JS
        const text = (e as TS.RegularExpressionLiteral).text;
        const cut = text.lastIndexOf('/');
        this.usesRegExp = true;
        if (/\\[pP]\{/.test(text)) this.usesRegExpProperties = true;
        return { c: `({ static auto p_ = ${NS}RegExp::compile(${strLit(text.slice(1, cut))}, ${strLit(text.slice(cut + 1))}); ${NS}RegExp r_(p_); r_; })`, t: T.handle('RegExp'), fresh: true };
      }
      default:
        return this.error(e, `expression '${K[e.kind]}' is not supported`);
    }
  }

  protected catPiece(x: Expr, node: TS.Node): string {
    switch (x.t.k) {
      case 'string': case 'stdstr': case 'float': case 'int': case 'bool': case 'value': case 'handle': case 'class': case 'null': case 'array': case 'enum': case 'iface': case 'tparam':
        return x.lit !== undefined ? floatLit(x.lit) : x.cat ? x.cat.join(', ') : x.c;
      case 'error': return x.c;
      case 'json': return `(${x.c}).toString()`;
      default: {
        const e = this.engineCatPiece(x);
        if (e !== undefined) return e;
        this.error(node, `${describe(x.t)} cannot be converted to a string`);
        return x.c;
      }
    }
  }

  /** An engine value in a string concatenation / template (Pia: a Sprite as its reference string); undefined = refused. */
  protected engineCatPiece(_x: Expr): string | undefined {
    return undefined;
  }

  protected unify(a: Expr, b: Expr, expected: CType | undefined, node: TS.Node): CType {
    if (expected && expected.k !== 'void' && expected.k !== 'bool') return expected;
    if (a.t.k === 'null') return b.t;
    if (b.t.k === 'null') return a.t;
    if (isNumeric(a.t) && isNumeric(b.t)) return a.t.k === 'int' && b.t.k === 'int' ? T.int : T.float;
    if (isStringy(a.t) && isStringy(b.t)) return T.string;
    if (sameType(a.t, b.t)) return a.t;
    if (a.t.k === 'class' && b.t.k === 'class') return this.typeOfNode(node);
    if (expected) return expected;
    return this.typeOfNode(node);
  }

  protected thisExpr(e: TS.Node): Expr {
    const f = this.fn;
    if (!f.cls || f.isStatic) {
      if (f.cls && f.isStatic) return { c: f.cls.cpp, t: { k: 'typeref', target: { k: 'class', cls: f.cls.ref } } };
      return this.error(e, "'this' outside a class method");
    }
    if (f.kind === 'init') return this.error(e, "'this' in a default parameter value is not supported");
    const targs = f.cls.tparams.length ? f.cls.tparams.map((n): CType => ({ k: 'tparam', name: n })) : undefined;
    return { c: f.self, t: targs ? { k: 'class', cls: f.cls.ref, targs } : { k: 'class', cls: f.cls.ref } };
  }

  /** Engine-specific conditions known at compile time (Pia: `Application.platform === RuntimePlatform.X`); undefined = not one. */
  protected engineConstant(_e: TS.Expression): boolean | undefined {
    return undefined;
  }

  /** engine build constants (EngineProfile.buildConstants: EDITOR / DEVELOPMENT...) and !, &&, || of them: their value in this build, else undefined. */
  buildConstant(e: TS.Expression): boolean | undefined {
    const ts = this.ts;
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (ts.isIdentifier(e) && Object.hasOwn(this.profile.buildConstants, e.text)) {
      const d = this.declOf(this.resolveSymbol(e));
      if (!d || !this.isEngineFile(d.getSourceFile())) return undefined;
      return this.profile.buildConstants[e.text];
    }
    {
      const v = this.engineConstant(e);
      if (v !== undefined) return v;
    }
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
      const v = this.buildConstant(e.operand);
      return v === undefined ? undefined : !v;
    }
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      const and = e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
      const l = this.buildConstant(e.left), r = this.buildConstant(e.right);
      if (l !== undefined && r !== undefined) return and ? l && r : l || r;
      // EDITOR && x = false, DEVELOPMENT || x = true (x is still compiled when it decides)
      if (l === !and) return l;
      return undefined;
    }
    return undefined;
  }

  protected identifier(id: TS.Identifier, expected?: CType): Expr {
    const ts = this.ts;
    if (id.text === 'undefined') return { c: 'nullptr', t: T.null };
    if ((id.text === 'window' || id.text === 'document' || id.text === 'globalThis' || id.text === 'self') && !this.findLocal(this.resolveSymbol(id)!)) {
      const d = this.declOf(this.resolveSymbol(id));
      if (!d || d.getSourceFile().isDeclarationFile) return { c: `${NS}Json()`, t: T.json, fresh: true };
    }
    if (Object.hasOwn(this.profile.buildConstants, id.text)) {
      const v = this.buildConstant(id);
      if (v !== undefined) return { c: v ? 'true' : 'false', t: T.bool, fresh: true };
    }
    if (id.text === 'NaN') return { c: '__builtin_nanf("")', t: T.float };
    if (id.text === 'Infinity') return { c: '__builtin_huge_valf()', t: T.float };
    const raw = this.valueSymbol(id);
    const sym = this.resolveSymbol(id, raw);
    if (!sym) return this.error(id, `unknown name '${id.text}'`);
    const local = (raw && this.findLocal(raw)) || this.findLocal(sym);
    if (local) {
      if (local.fn !== this.fn) {
        // the closure directly inside the variable's function captures it (by value, except predicates
        // of WaitUntil / WaitWhile inside coroutines, which read the live frame)
        let lam: FnCtx | null = null;
        for (let f: FnCtx | null = this.fn; f && f !== local.fn; f = f.outer) if (f.kind === 'lambda' && f.outer === local.fn) lam = f;
        if (lam) {
          const byRef = !!local.fn.hoisted && !!lam.frameByRef;
          if (local.fn.hoisted && !byRef) lam.frameCaptures?.add(local.box ?? local.cpp);
          if (!byRef && !local.box && this.fn.written.has(raw ?? sym))
            this.error(id, `closure captures '${id.text}', which is reassigned: ${this.profile.tool} closures capture by value — copy it into a const first`);
        }
      }
      return { c: local.cpp, t: local.t };
    }
    const d = this.declOf(sym);
    if (!d) return this.error(id, `unknown name '${id.text}'`);
    const sf = d.getSourceFile();
    if (this.isProjectFile(sf)) {
      const info = this.require(d);
      if (!info) {
        if (ts.isParameter(d) || ts.isVariableDeclaration(d) || ts.isBindingElement(d)) return this.error(id, `'${id.text}' is not available here (captured from an unsupported scope)`);
        return this.error(id, `'${id.text}' (${ts.SyntaxKind[d.kind]}) is not supported`);
      }
      if (info.kind === 'class') return { c: info.cpp, t: { k: 'typeref', target: { k: 'class', cls: info.ref } } };
      if (info.kind === 'enum') return { c: info.struct, t: { k: 'typeref', target: info.ref.isString ? T.string : { k: 'enum', e: info.ref } } };
      if (info.kind === 'var') {
        const t = this.typeOfNode((d as TS.VariableDeclaration).name ?? d, `'${id.text}'`);
        return { c: info.cpp, t: this.fn.ints.has(sym) ? T.int : t };
      }
      if (info.kind === 'func') {
        const m = info.m ?? this.methodInfo(info.node, info.name, null)!;
        return { c: info.cpp, t: { k: 'func', params: m.params.map((p) => p.t), ret: m.ret } };
      }
    }
    // engine / lib names used as values: classes (typeref) and constants
    const key = this.apiKey(sym);
    const valueEntry = this.apiEntry(key, sym, this.declOf(sym));
    if (valueEntry?.get) return valueEntry.get(this.apiCtx(id, null, null, []));
    const tref = this.engineTypeRef(sym, id);
    if (tref) return tref;
    void expected;
    return this.error(id, `'${id.text}' (${key ?? 'unknown'}) is not available in the ${this.profile.tool} subset`);
  }

  protected isInsideFn(id: TS.Node, fnNode: TS.Node, sym: TS.Symbol): boolean {
    // the symbol is declared inside the current lambda: not a capture
    const d = this.declOf(sym);
    return !!d && d.pos >= fnNode.pos && d.end <= fnNode.end;
  }

  /** An engine class used as a value (`SpriteRenderer` in getComponent(SpriteRenderer), `Vector3` for statics). */
  engineTypeRef(sym: TS.Symbol, node: TS.Node): Expr | null {
    const d = this.declOf(sym);
    if (!d || !this.isEngineFile(d.getSourceFile())) {
      // lib globals used as namespaces (Math, Number, console, JSON)
      if (d && ['Math', 'Number', 'console', 'JSON', 'Object', 'Array', 'String', 'Date', 'performance', 'Float32Array', 'Float64Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Uint16Array', 'Uint32Array', 'Uint8ClampedArray'].includes(sym.name)) return { c: sym.name, t: { k: 'typeref', target: T.void } };
      return null;
    }
    const n = sym.name;
    const v = this.valueTypes.get(n);
    if (v && !v.noTypeRef) return { c: `${NS}${n}`, t: { k: 'typeref', target: T.value(n) } };
    const e = this.engineTypeRefExpr(n, d.getSourceFile());
    if (e) return e;
    // static-only classes / objects (Pia: Time, Input, Mathf, Debug, Random, SceneManager, Awaitable, KeyCode...)
    return { c: `${NS}${n}`, t: { k: 'typeref', target: T.void } };
  }

  /** The API entry of an engine member: hand-written (EngineProfile.api), else made from a native member function of the same name. */
  apiEntry(key: string | null, sym: TS.Symbol | undefined, d: TS.Declaration | undefined): ApiEntry | undefined {
    if (!key) return undefined;
    return this.profile.api[key] ?? (sym && d ? this.autoEntry(key, sym, d) : undefined);
  }

  protected autoEntries = new Map<string, ApiEntry | null>();
  /**
   * Automatic mapping of an engine member to the native runtime (native.ts index of the headers): the C++ class named like
   * the member's TypeScript class (or a native handle / value it maps to), `name()` / `setName(v)` for
   * properties, `name(args)` for methods (an overload taking that many arguments), `Class::name` for statics.
   * Arguments and results use the TypeScript signature's types.
   */
  protected autoEntry(key: string, sym: TS.Symbol, d: TS.Declaration): ApiEntry | undefined {
    const known = this.autoEntries.get(key);
    if (known !== undefined) return known ?? undefined;
    const ts = this.ts;
    const dot = key.indexOf('.');
    const owner = key.slice(0, dot), member = key.slice(dot + 1);
    const index = this.profile.nativeInclude ? nativeIndex(this.profile.nativeInclude, this.profile.nativeTop) : new Map<string, never>();
    const cls = owner && index.has(owner) ? owner : null;
    let entry: ApiEntry | null = null;
    // editor-only drawing (Pia: Gizmos / Handles; Unity: no-ops in players): nothing on 3DS
    if (this.profile.noopClasses.includes(owner) && this.isEngineFile(d.getSourceFile())) {
      const typeOf = (c: ApiCtx) => this.mapType(this.checker.getTypeOfSymbolAtLocation(sym, c.node), c.node, key);
      entry = { call: () => ({ c: '((void)0)', t: T.void }), get: (c) => ({ c: zeroValue(typeOf(c)), t: typeOf(c), fresh: true }), set: () => '((void)0)' };
      this.autoEntries.set(key, entry);
      return entry;
    }
    if (cls && !member.startsWith('_') && /^[A-Za-z_]\w*$/.test(member)) {
      const isStatic = !!ts.getCombinedModifierFlags(d) && (ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Static) !== 0;
      const head = (c: ApiCtx) => (isStatic || !c.recv || c.recv.t.k === 'typeref' ? `${NS}${cls}::` : c.recv.t.k === 'value' ? `${c.recv.c}.` : `${c.recv.c}->`);
      const methods = (name: string, n: number) => nativeMethods(index, cls, name).filter((m) => m.isStatic === isStatic && n >= m.min && n <= m.params.length);
      if (ts.isMethodDeclaration(d) || ts.isMethodSignature(d)) {
        if (nativeMethods(index, cls, member).length) {
          entry = {
            call: (c) => {
              const call = c.node as TS.CallExpression;
              const sig = this.checker.getResolvedSignature(call);
              const params = sig?.getParameters() ?? [];
              if (sig && params.some((p) => (p.valueDeclaration as TS.ParameterDeclaration | undefined)?.dotDotDotToken)) return this.error(c.node, `${key}(): rest parameters have no native mapping (add an api.ts entry)`);
              const nm = methods(member, c.args.length)[0];
              if (!nm) return this.error(c.node, `${key}() is not available in the ${this.profile.tool} subset (${this.profile.nativeName} has no ${cls}::${member} taking ${c.args.length} argument(s))`);
              const args = c.args.map((a, i) => {
                const pt = params[i] ? this.mapType(this.checker.getTypeOfSymbolAtLocation(params[i], call), a, `argument ${i + 1} of ${key}`) : T.error;
                return this.nativeArg(a, pt, nm.params[i]);
              });
              const ret = sig ? this.mapType(sig.getReturnType(), c.node, `result of ${key}`) : T.void;
              return { c: `${head(c)}${member}(${args.join(', ')})`, t: this.nativeResult(ret, nm), fresh: true };
            },
          };
        }
      } else if (ts.isPropertyDeclaration(d) || ts.isPropertySignature(d) || ts.isGetAccessorDeclaration(d) || ts.isSetAccessorDeclaration(d) || ts.isParameter(d)) {
        const setter = 'set' + member[0].toUpperCase() + member.slice(1);
        const getM = methods(member, 0)[0];
        const setM = methods(setter, 1)[0];
        if (getM || setM) {
          const propType = (c: ApiCtx) => this.mapType(this.checker.getTypeOfSymbolAtLocation(sym, c.node), c.node, key);
          // (a getter returning `T&` = the member itself: `follow.followOffset.y = 2` changes it, like TS)
          const live = !!getM && /&\s*$/.test(getM.ret) && !/\bconst\b/.test(getM.ret);
          entry = {
            live: live || undefined,
            get: getM ? (c) => ({ c: `${head(c)}${member}()`, t: this.nativeResult(propType(c), getM), fresh: !live }) : undefined,
            set: setM ? (c, v) => `${head(c)}${setter}(${this.nativeValue(v, propType(c), setM.params[0], c.node)})` : undefined,
          };
          // compound assignments (+=) need both
          if (!entry.get && entry.set) entry.get = (c) => this.error(c.node, `${key} cannot be read on 3DS (${this.profile.nativeName} has ${cls}::${setter} only)`);
        } else if (!isStatic && nativeField(index, cls, member) !== undefined) {
          // a public data member of the same name: read / written in place (`move.RotationRate.Yaw = 5` changes it, like TS)
          const propType = (c: ApiCtx) => this.mapType(this.checker.getTypeOfSymbolAtLocation(sym, c.node), c.node, key);
          entry = {
            live: true,
            get: (c) => ({ c: `${head(c)}${member}`, t: propType(c) }),
            set: (c, v) => `${head(c)}${member} = ${this.coerce(v, propType(c), c.node)}`,
          };
        }
      }
    }
    this.autoEntries.set(key, entry);
    return entry ?? undefined;
  }

  /** a native result: std::string where TypeScript has a string (converted to <ns>String on demand) */
  protected nativeResult(t: CType, m: NativeMethod): CType {
    return t.k === 'string' && /std::string/.test(m.ret) ? T.stdstr : t;
  }

  /** An argument for a native parameter of type `native` (`const char*` takes the string's characters; enums are cast). */
  protected nativeArg(a: TS.Expression, t: CType, native: string | undefined): string {
    return this.nativeValue(this.expr(a, t), t, native, a);
  }
  protected nativeValue(x: Expr, t: CType, native: string | undefined, node: TS.Node): string {
    const n = (native ?? '').replace(/\s+/g, ' ').trim();
    if (/^const char ?\*$/.test(n)) {
      if (x.str !== undefined) return cString(x.str);
      return `(${this.coerce(x, T.string, node)}).c_str()`;
    }
    if (/^(const )?std::string ?&?$/.test(n)) return `std::string((${this.coerce(x, T.string, node)}).c_str())`;
    const v = this.coerce(x, t, node);
    // a C++ enum parameter given a number / engine enum
    if (n && /^[A-Z]\w*$/.test(n) && (isNumeric(t) || t.k === 'enum') && !(this.valueTypes.has(n) && !this.valueTypes.get(n)!.noFields)) return `static_cast<${NS}${n}>(${isNumeric(t) ? this.coerce(x, T.int, node) : v})`;
    return v;
  }

  apiCtx(node: TS.Node, recv: Expr | null, recvNode: TS.Expression | null, args: readonly TS.Expression[]): ApiCtx {
    return { e: this, node, recv: recv ? this.matchAsArray(recv) : recv, recvNode, args };
  }
  /** a RegExp match result (RegExpMatch derives Array<String>) seen as string[] (array members, indexing, for...of) */
  matchAsArray(x: Expr): Expr {
    return x.t.k === 'handle' && x.t.name === 'RegExpMatch' ? { ...x, t: T.array(T.string) } : x;
  }

  // ---------------------------------------------------------------- member access

  /** Resolves `recv.name`: user members, enum members, engine API. */
  /** the receiver when it is a union of component handles (AnyHandle), else null (nothing evaluated) */
  protected unionReceiver(recv0: Expr | null, e: TS.Expression): Expr | null {
    if (recv0) return recv0.t.k === 'handle' && recv0.t.members ? recv0 : null;
    const tt = this.checker.getTypeAtLocation(e);
    const parts = tt.isUnion() ? tt.types.filter((x) => !(x.flags & (this.ts.TypeFlags.Null | this.ts.TypeFlags.Undefined))) : [];
    if (parts.length < 2) return null;
    const m = this.quietMapType(tt, e);
    if (!(m && m.k === 'handle' && m.members)) return null;
    const recv = this.expr(e);
    return recv.t.k === 'handle' && recv.t.members ? recv : null;
  }
  /** a member of a union of component handles: compiled once per member type (on `H::of(entity)`), chosen by tag */
  protected unionDispatch(u: Expr, member: string, node: TS.Node, use: (entry: ApiEntry, rx: Expr) => Expr | null): Expr {
    const members = (u.t as Extract<CType, { k: 'handle' }>).members!;
    const t = this.tmp();
    const branches: Expr[] = [];
    for (const m of members) {
      const ht = T.handle(m);
      const entry = this.apiByType(ht, member);
      const x = entry ? use(entry, { c: `${NS}${m}::of(${t}.entity)`, t: ht }) : null;
      if (!x) return this.error(node, `${m}.${member} is not available on 3DS (member of a ${describe(u.t)} union)`);
      if (x.t.k === 'error') return x;
      branches.push(x);
    }
    const rt = branches[0].t;
    if (!branches.every((b) => sameType(b.t, rt))) return this.error(node, `'${member}' has different types on ${describe(u.t)}: ${branches.map((b) => describe(b.t)).join(', ')}`);
    let code = `(${branches[branches.length - 1].c})`;
    for (let i = branches.length - 2; i >= 0; i--) code = `${t}.tag == ${i} ? (${branches[i].c}) : ${code}`;
    return { c: `({ auto ${t} = ${u.c}; ${code}; })`, t: rt, fresh: true };
  }

  protected propertyAccess(p: TS.PropertyAccessExpression): Expr {
    const ts = this.ts;
    if (p.questionDotToken) return this.optionalAccess(p);
    {
      const u = this.unionReceiver(null, p.expression);
      if (u) return this.unionDispatch(u, p.name.text, p, (entry, rx) => (entry.get ? entry.get(this.apiCtx(p, rx, p.expression, [])) : null));
    }
    if (p.expression.kind === ts.SyntaxKind.SuperKeyword) return this.error(p, 'super.property is only supported for method calls');
    if (this.recordArgs(this.checker.getTypeAtLocation(p.expression))) {
      const rec = this.expr(p.expression);
      if (rec.t.k !== 'map') return rec;
      const key = this.recordKey(rec.t, p.name.text, p.name);
      // Partial<Record<K, V>>: a key that may be absent
      const rt = this.checker.getTypeAtLocation(p);
      if (!isNullable(rec.t.val) && rt.isUnion() && rt.types.some((x) => x.flags & ts.TypeFlags.Undefined)) return { c: `${NS}rt::getOpt(${rec.c}, ${key})`, t: T.opt(rec.t.val) };
      return { c: `${rec.c}.get(${key})`, t: rec.t.val };
    }
    const sym = this.resolveSymbol(p.name);
    const d = this.declOf(sym);
    if (!sym || !d) {
      // a receiver typed 'any' in the engine's typings (instantiate's result): use its C++ type
      const recv = this.expr(p.expression);
      // a tuple's length (synthesized by TS, no declaration): the array's
      if (recv.t.k === 'array' && p.name.text === 'length') return { c: `${recv.c}.length()`, t: T.int };
      if (recv.t.k === 'json') return { c: `${recv.c}.at(${strLit(p.name.text)})`, t: T.json };
      const entry = this.apiByType(recv.t, p.name.text);
      if (entry?.get) return entry.get(this.apiCtx(p, recv, p.expression, []));
      return recv.t.k === 'error' ? recv : this.error(p.name, `unknown member '${p.name.text}'`);
    }
    if (ts.isEnumMember(d) && this.isProjectFile(d.getSourceFile())) {
      const e = this.require(d.parent) as EnumInfo | null;
      if (!e) return this.error(p, 'enum not supported');
      if (e.ref.isString) return { c: `${e.struct}::${cppIdent(d.name.getText())}`, t: T.string };
      return { c: `${e.struct}::${cppIdent(d.name.getText())}`, t: { k: 'enum', e: e.ref }, lit: undefined };
    }
    if (this.isProjectFile(d.getSourceFile()) && (ts.isPropertySignature(d) || ts.isMethodSignature(d)) && d.parent && ts.isInterfaceDeclaration(d.parent)) {
      const recv = this.expr(p.expression);
      return this.ifaceMember(recv, p.name, d);
    }
    if (this.isProjectFile(d.getSourceFile())) return this.userMember(p, sym, d);
    // members of engine enums without a native enum (Pia: TileFlags.LockColor): their values
    if (ts.isEnumMember(d) && this.isEngineFile(d.getSourceFile()) && !this.profile.enums[d.parent.name.text]) {
      const v = this.checker.getConstantValue(d);
      if (typeof v === 'number') return { c: String(v | 0), t: T.int, lit: v | 0, fresh: true };
      if (typeof v === 'string') return { c: strLit(v), t: T.string, str: v, fresh: true };
    }
    // constants of engine / package `as const` objects (Ease.OutQuad, LoopType.Yoyo, AxisConstraint.X): their literal
    if (this.isEngineFile(d.getSourceFile()) && ts.isPropertyAssignment(d)) {
      const init = d.initializer;
      if (ts.isStringLiteral(init)) return { c: strLit(init.text), t: T.string, str: init.text, fresh: true };
      if (ts.isNumericLiteral(init)) return { c: floatLit(Number(init.text)), t: T.float, lit: Number(init.text), fresh: true };
    }
    const recv = this.expr(p.expression);
    const vm = recv.t.k === 'value' ? this.profile.valueVectorMembers[recv.t.name]?.[p.name.text] : undefined;
    if (vm) return { c: `${recv.c}.${p.name.text}`, t: T.value(vm) };
    const key = this.apiKey(sym);
    const entry = this.apiEntry(key, sym, d);
    if (entry?.get) return entry.get(this.apiCtx(p, recv, p.expression, []));
    if (recv.t.k === 'error') return recv;
    return this.error(p.name, `${key ?? p.name.text} is not available in the ${this.profile.tool} subset${entry?.call ? ' as a property' : ''}`);
  }

  protected optionalAccess(p: TS.PropertyAccessExpression): Expr {
    const ts = this.ts;
    const recv = this.expr(p.expression);
    const t = this.tmp();
    const inner = this.withReceiver({ c: t, t: recv.t }, () => {
      const sym = this.resolveSymbol(p.name);
      const d = this.declOf(sym)!;
      // a?.x of a project interface (its virtual getter), like propertyAccess
      if (this.isProjectFile(d.getSourceFile()) && (ts.isPropertySignature(d) || ts.isMethodSignature(d)) && d.parent && ts.isInterfaceDeclaration(d.parent))
        return this.ifaceMember({ c: t, t: recv.t }, p.name, d);
      if (this.isProjectFile(d.getSourceFile())) return this.memberOn({ c: t, t: recv.t }, p, sym!, d);
      const key = this.apiKey(sym);
      const entry = this.apiEntry(key, sym, d);
      if (entry?.get) return entry.get(this.apiCtx(p, { c: t, t: recv.t }, p.expression, []));
      return this.error(p.name, `${key ?? p.name.text} is not available`);
    });
    if (inner.t.k === 'stdstr') return { c: `({ auto ${t} = ${recv.c}; ${this.truthy({ c: t, t: recv.t }, p)} ? ${NS}String(${inner.c}) : ${NS}String(); })`, t: T.string };
    if (inner.t.k === 'error') return inner;
    // value structs are never null natively (getAnimatorTransitionInfo()?.x)
    if (recv.t.k === 'value') return { c: `({ auto ${t} = ${recv.c}; ${inner.c}; })`, t: inner.t };
    if (!isNullable(inner.t) && !this.falsyChain(inner.t, p)) return this.error(p, `?. giving ${describe(inner.t)} (no null in C++): use an explicit check, or \`?? default\``);
    return { c: `({ auto ${t} = ${recv.c}; ${this.truthy({ c: t, t: recv.t }, p)} ? ${inner.c} : ${zeroValue(inner.t)}; })`, t: inner.t };
  }

  protected withReceiver<R>(_recv: Expr, f: () => R): R {
    return f();
  }

  /** The interface member a property / method signature declares, with the receiver's type arguments applied. */
  protected ifaceMemberOf(recv: Expr, d: TS.Node, name: string): { m: IfaceMember; map: Map<string, CType> } | null {
    const decl = d.parent as TS.InterfaceDeclaration;
    const ii = this.require(decl) as IfaceInfo;
    this.analyzeIface(ii);
    const m = ii.members.find((x) => x.name === name);
    if (!m) return null;
    const targs = recv.t.k === 'iface' && recv.t.iface.cpp === ii.cpp ? recv.t.targs : undefined;
    return { m, map: this.tparamMap(ii.tparams, targs) };
  }

  /** `recv.prop` of an interface (its virtual getter) */
  protected ifaceMember(recv: Expr, nameNode: TS.Identifier | TS.PrivateIdentifier, d: TS.Node): Expr {
    const r = this.ifaceMemberOf(recv, d, nameNode.text);
    if (!r) return this.error(nameNode, `interface member '${nameNode.text}' not found`);
    if (r.m.kind === 'method') return this.error(nameNode, 'interface methods as values are not supported: wrap the call in an arrow function');
    return { c: `${recv.c}->${r.m.cpp}_get_()`, t: this.subst(r.m.ret, r.map), fresh: true };
  }

  /** A user class member through `p.expression`. */
  protected userMember(p: TS.PropertyAccessExpression, sym: TS.Symbol, d: TS.Declaration): Expr {
    const recv = this.expr(p.expression);
    return this.memberOn(recv, p, sym, d);
  }

  protected memberOn(recv: Expr, p: TS.PropertyAccessExpression, sym: TS.Symbol, d: TS.Declaration): Expr {
    const ts = this.ts;
    const cls = this.declaringClass(d);
    if (!cls) return this.error(p.name, `member '${p.name.text}' is not supported`);
    const name = p.name.text;
    const isStatic = this.hasModifier(d, ts.SyntaxKind.StaticKeyword);
    const acc = isStatic ? `${cls.cpp}::` : `${this.recvAs(recv, cls)}->`;
    if (cls.native && !(ts.isMethodDeclaration(d) || ts.isPropertyDeclaration(d))) return this.error(p.name, `'${name}' of natively implemented '${cls.name}': only fields and methods can be used from generated code`);
    if (ts.isPropertyDeclaration(d) || ts.isParameter(d)) {
      const f = (isStatic ? cls.statics : cls.fields).find((x) => x.name === name) ?? this.inheritedField(cls, name);
      if (!f) return this.error(p.name, `field '${name}' not found`);
      return { c: `${isStatic && cls.tparams.length ? `${classCpp(cls.cpp, this.recvTargs(recv, cls))}::` : acc}${f.cpp}`, t: this.subst(f.t, this.recvMap(recv, cls)) };
    }
    if (ts.isGetAccessorDeclaration(d) || ts.isSetAccessorDeclaration(d)) {
      const a = this.findAccessor(cls, name, isStatic);
      if (!a?.getter) return this.error(p.name, `'${name}' has no getter`);
      return { c: `${acc}${a.cpp}()`, t: this.subst(a.t, this.recvMap(recv, cls)), fresh: true };
    }
    if (ts.isMethodDeclaration(d)) {
      // a method used as a value: bound closure
      const m = this.findMethod(cls, name, isStatic);
      if (!m) return this.error(p.name, `method '${name}' not found`);
      const params = m.params.map((x, i) => `${cppParamType(x.t)} a${i}`).join(', ');
      const call = `${isStatic ? `${cls.cpp}::` : 'r_->'}${m.cpp}(${m.params.map((_, i) => `a${i}`).join(', ')})`;
      const cap = isStatic ? '' : `r_ = ${recv.c}`;
      const ft: CType = { k: 'func', params: m.params.map((x) => x.t), ret: m.ret };
      const lam = `[${cap}](${params}) { return ${call}; }`;
      if (isStatic) return { c: lam, t: ft };
      // bound methods compare equal to every binding of the same method on the same object (removeListener)
      const recvPtr = recv.c === 'this' || recv.c === 'self' ? `(const void*)${recv.c === 'self' ? 'self.get()' : 'this'}` : `(const void*)(${recv.c}).get()`;
      return { c: `${cppType(ft)}::bound(${recvPtr}, ${stringHash(`${cls.name}.${name}`)}u, ${lam})`, t: ft };
    }
    return this.error(p.name, `member '${name}' is not supported`);
  }

  /**
   * The receiver as an object of `cls` (the class declaring the member): itself when its C++ type is
   * that class or a subclass, else cast — TS narrowed it (instanceof on a catch variable / an
   * interface / a base class).
   */
  recvAs(recv: Expr, cls: ClassInfo): string {
    if (recv.t.k === 'class') {
      const rc = recv.t.cls.info as ClassInfo | null;
      for (let b = rc; b; b = b.base) if (b === cls) return recv.c;
      if (recv.c === 'this') return `static_cast<${classCpp(cls.cpp)}*>(this)`;
      return `static_cast<${classCpp(cls.cpp)}*>((${recv.c}).get())`;
    }
    if (recv.t.k === 'iface') return `${NS}rt::castRef<${classCpp(cls.cpp)}>(${recv.c}, ${cls.id})`;
    return recv.c;
  }

  /** type arguments of a receiver of a generic class (its own type parameters inside the class) */
  recvTargs(recv: Expr | null, cls: ClassInfo): CType[] | undefined {
    if (!cls.tparams.length) return undefined;
    if (recv && recv.t.k === 'class' && recv.t.cls.cpp === cls.cpp && recv.t.targs) return recv.t.targs;
    // a subclass receiver: the base's arguments come from the heritage clause (rare); default to the parameters
    return cls.tparams.map((n): CType => ({ k: 'tparam', name: n }));
  }
  recvMap(recv: Expr | null, cls: ClassInfo): Map<string, CType> {
    return this.tparamMap(cls.tparams, this.recvTargs(recv, cls));
  }

  /** The project class declaring a member (parameter properties: the constructor's class). */
  protected declaringClass(d: TS.Node): ClassInfo | null {
    const ts = this.ts;
    let p = d.parent;
    if (p && ts.isConstructorDeclaration(p)) p = p.parent;
    return p && ts.isClassDeclaration(p) ? this.classInfo(p) : null;
  }

  protected inheritedField(cls: ClassInfo, name: string): FieldInfo | undefined {
    for (let b = cls.base; b; b = b.base) {
      const f = b.fields.find((x) => x.name === name);
      if (f) return f;
    }
    return undefined;
  }
  protected findAccessor(cls: ClassInfo, name: string, isStatic: boolean): AccessorInfo | undefined {
    for (let b: ClassInfo | null = cls; b; b = b.base) {
      this.analyzeClass(b);
      const a = b.accessors.find((x) => x.name === name && x.isStatic === isStatic);
      if (a) return a;
    }
    return undefined;
  }
  findMethod(cls: ClassInfo, name: string, isStatic: boolean): MethodInfo | undefined {
    for (let b: ClassInfo | null = cls; b; b = b.base) {
      this.analyzeClass(b);
      const m = b.methods.find((x) => x.name === name && x.isStatic === isStatic);
      if (m) return m;
    }
    return undefined;
  }

  /** `v[k]` on a math value: `.x` for a literal key, else the runtime component (index or name) */
  protected componentKey(o: Expr, keyNode: TS.Expression): { field?: string; key?: string } | null {
    const ts = this.ts;
    if (o.t.k !== 'value' || !this.valueTypes.get(o.t.name)?.components) return null;
    const names = this.valueTypes.get(o.t.name)!.components!;
    let k: TS.Expression = keyNode;
    while (ts.isParenthesizedExpression(k)) k = k.expression;
    if (ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k)) return names.includes(k.text) ? { field: k.text } : null;
    if (ts.isNumericLiteral(k)) return names[Number(k.text)] ? { field: names[Number(k.text)] } : null;
    const x = this.expr(keyNode);
    if (isNumeric(x.t)) return { key: this.coerce(x, T.int, keyNode) };
    if (isStringy(x.t)) return { key: this.coerce(x, T.string, keyNode) };
    return null;
  }

  /**
   * An enum used as an object (`Mode[value]`, `Object.keys(Mode)`, `for (const k in Mode)`): the properties of the
   * object TypeScript emits for it, in JavaScript's order (integer keys first, ascending; numeric members add their
   * reverse mapping, the last member of a value wins). null = `node` isn't an enum.
   */
  enumObject(node: TS.Node): { entries: [string, string | number][]; isString: boolean; t: CType } | null {
    const ts = this.ts;
    let e = node;
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
    if (!ts.isIdentifier(e) && !ts.isPropertyAccessExpression(e)) return null;
    const sym = this.resolveSymbol(ts.isIdentifier(e) ? e : (e.name as TS.Identifier));
    const d = sym && this.declOf(sym);
    if (!d || !ts.isEnumDeclaration(d)) return null;
    const order: string[] = [];
    const values = new Map<string, string | number>();
    const set = (k: string, v: string | number) => {
      if (!values.has(k)) order.push(k);
      values.set(k, v);
    };
    let isString = true;
    for (const part of sym.declarations ?? [d]) {
      if (!ts.isEnumDeclaration(part)) continue;
      for (const m of part.members) {
        const name = ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) ? m.name.text : m.name.getText();
        const v = this.checker.getConstantValue(m) ?? 0;
        set(name, v);
        if (typeof v === 'number') {
          isString = false;
          set(String(v), name);
        }
      }
    }
    const index = (k: string) => /^(0|[1-9]\d*)$/.test(k) && Number(k) < 4294967295;
    const keys = [...order.filter(index).sort((a, b) => Number(a) - Number(b)), ...order.filter((k) => !index(k))];
    return { entries: keys.map((k) => [k, values.get(k)!]), isString, t: this.mapType(this.checker.getDeclaredTypeOfSymbol(sym), node, 'the enum') };
  }

  /** `Mode[x]`: the member's name for a number, its value for a name (a missing key: null / 0, like Records) */
  protected enumAccess(en: { entries: [string, string | number][]; t: CType }, e: TS.ElementAccessExpression): Expr {
    const x = this.expr(e.argumentExpression);
    if (x.t.k === 'error') return x;
    if (isNumeric(x.t) || (x.t.k === 'enum' && !x.t.e.isString)) {
      const rows = en.entries.filter(([k, v]) => typeof v === 'string' && /^-?\d+$/.test(k)).map(([k, v]) => `case ${intLit(Number(k))}: return ${strLit(v as string)};`);
      return { c: `([](int32_t k_) -> ${NS}String { switch (k_) { ${rows.join(' ')} default: return ${NS}String(); } })(${this.coerce(x, T.int, e.argumentExpression)})`, t: T.string, fresh: true };
    }
    if (!isStringy(x.t)) return this.error(e, `indexing an enum with ${describe(x.t)} is not supported (a number or a member name)`);
    // a computed name: TypeScript types it as the enum (keyof typeof Mode) or as string
    const rt = this.checker.getTypeAtLocation(e);
    const out = rt.flags & (this.ts.TypeFlags.StringLike | this.ts.TypeFlags.EnumLike | this.ts.TypeFlags.NumberLike | this.ts.TypeFlags.Union) ? this.mapType(rt, e, 'the enum member') : en.t;
    const name = isStringy(out) && !en.entries.every(([, v]) => typeof v === 'string');
    const rows = en.entries
      .filter(([k, v]) => (name ? typeof v === 'string' : !(typeof v === 'string' && /^-?\d+$/.test(k))))
      .map(([k, v]) => `if (k_ == ${strLit(k)}) return ${typeof v === 'string' ? strLit(v) : `(${cppType(out)})${intLit(v)}`};`);
    return { c: `([](const ${NS}String& k_) -> ${cppType(out)} { ${rows.join(' ')} return ${zeroValue(out)}; })(${this.coerce(x, T.string, e.argumentExpression)})`, t: out, fresh: true };
  }

  protected elementAccess(e: TS.ElementAccessExpression): Expr {
    const en = this.enumObject(e.expression);
    if (en) return this.enumAccess(en, e);
    const o = this.matchAsArray(this.expr(e.expression));
    if (o.t.k === 'json') {
      const k = this.expr(e.argumentExpression);
      return { c: `${o.c}.at(${isNumeric(k.t) ? this.coerce(k, T.int, e.argumentExpression) : this.coerce(k, T.string, e.argumentExpression)})`, t: T.json };
    }
    if (o.t.k === 'handle' && o.t.name === 'Uint8Array') return { c: `${o.c}.get(${this.coerce(this.expr(e.argumentExpression, T.int), T.int, e.argumentExpression)})`, t: T.float };
    const comp = this.componentKey(o, e.argumentExpression);
    if (comp) return comp.field ? { c: `${o.c}.${comp.field}`, t: T.float } : { c: `${NS}rt::component(${o.c}, ${comp.key})`, t: T.float, fresh: true };
    if (o.t.k === 'map') {
      // Record<K, V>: a missing key reads V's zero value; Partial<Record<K, V>> (V | undefined): maybe absent
      const k = this.coerce(this.expr(e.argumentExpression, o.t.key), o.t.key, e.argumentExpression);
      const rt = this.checker.getTypeAtLocation(e);
      if (!isNullable(o.t.val) && rt.isUnion() && rt.types.some((x) => x.flags & this.ts.TypeFlags.Undefined)) return { c: `${NS}rt::getOpt(${o.c}, ${k})`, t: T.opt(o.t.val) };
      return { c: `${o.c}.get(${k})`, t: o.t.val };
    }
    const idx = this.expr(e.argumentExpression, T.int);
    if (o.t.k === 'array') return { c: `${o.c}.get(${this.coerce(idx, T.int, e.argumentExpression)})`, t: o.t.elem };
    if (o.t.k === 'string') return { c: `${o.c}.jsCharAt(${this.coerce(idx, T.int, e.argumentExpression)}, false)`, t: T.string, fresh: true };
    if (o.t.k === 'error') return o;
    return this.error(e, `indexing ${describe(o.t)} is not supported (arrays and strings)`);
  }

  // ---------------------------------------------------------------- calls

  protected call(c: TS.CallExpression, expected?: CType): Expr {
    const ts = this.ts;
    const callee = c.expression;
    if (c.questionDotToken) {
      // f?.(args): a function value that may be null
      const fv = this.expr(callee);
      if (fv.t.k !== 'func') return fv.t.k === 'error' ? fv : this.error(c, `?.() on ${describe(fv.t)}`);
      const ft = fv.t;
      const t = this.tmp();
      const args = c.arguments.map((a, i) => this.coerce(this.expr(a, ft.params[i]), ft.params[i] ?? T.error, a)).join(', ');
      if (ft.ret.k === 'void') return { c: `({ auto ${t} = ${fv.c}; if (${t}) ${t}(${args}); })`, t: T.void };
      if (!isNullable(ft.ret) && !this.falsyChain(ft.ret, c)) return this.error(c, `?.() giving ${describe(ft.ret)} (no null in C++)`);
      return { c: `({ auto ${t} = ${fv.c}; ${t} ? ${t}(${args}) : ${zeroValue(ft.ret)}; })`, t: ft.ret };
    }
    const spread = c.arguments.find((a) => ts.isSpreadElement(a));
    // spreads into a project method's rest parameter: packed by args()
    const restDecl = spread ? this.checker.getResolvedSignature(c)?.declaration : undefined;
    const intoRest =
      !!restDecl && !ts.isJSDocSignature(restDecl) && this.isProjectFile(restDecl.getSourceFile()) && restDecl.parameters.length > 0 &&
      !!restDecl.parameters[restDecl.parameters.length - 1].dotDotDotToken &&
      c.arguments.every((a, i) => !ts.isSpreadElement(a) || i >= restDecl.parameters.length - 1);
    if (spread && !intoRest) {
      // Math.max / Math.min(...list) and list.push(...more): through a temporary array
      const key = ts.isPropertyAccessExpression(callee) ? this.apiKey(this.resolveSymbol(callee.name)) : undefined;
      if (key === 'Math.max' || key === 'Math.min') {
        const arr = this.spreadArray(c.arguments, T.array(T.float) as CType & { k: 'array' });
        return { c: `${NS}rt::${key === 'Math.max' ? 'jsMaxOf' : 'jsMinOf'}(${arr.c})`, t: T.float, fresh: true };
      }
      if ((key === 'Array.push' || key === 'Array.unshift') && ts.isPropertyAccessExpression(callee)) {
        const recv = this.expr(callee.expression);
        if (recv.t.k !== 'array') return recv.t.k === 'error' ? recv : this.error(callee, `push on ${describe(recv.t)}`);
        const arr = this.spreadArray(c.arguments, recv.t);
        const r = this.tmp(), a = this.tmp();
        return { c: `({ auto ${r} = ${recv.c}; auto ${a} = ${arr.c}; ${r}.vec().insert(${key === 'Array.push' ? `${r}.vec().end()` : `${r}.vec().begin()`}, ${a}.vec().begin(), ${a}.vec().end()); ${r}.length(); })`, t: T.int };
      }
      if (key === 'StringConstructor.fromCharCode' || key === 'StringConstructor.fromCodePoint') {
        const arr = this.spreadArray(c.arguments, T.array(T.float) as CType & { k: 'array' });
        return { c: `${NS}rt::${key === 'StringConstructor.fromCharCode' ? 'fromCharCodes' : 'fromCodePoints'}(${arr.c})`, t: T.string, fresh: true };
      }
      return this.error(spread, 'spread (...) arguments are supported for Math.max / Math.min, push / unshift and String.fromCharCode / fromCodePoint only');
    }
    if (callee.kind === ts.SyntaxKind.SuperKeyword) return this.error(c, 'super(...) must be the first statement of a constructor');
    if (ts.isPropertyAccessExpression(callee)) {
      if (callee.expression.kind === ts.SyntaxKind.SuperKeyword) return this.superCall(c, callee);
      if (callee.questionDotToken) {
        const recv = this.expr(callee.expression);
        const t = this.tmp();
        const inner = this.callOn({ c: t, t: recv.t }, callee, c);
        if (inner.t.k === 'void') return { c: `({ auto ${t} = ${recv.c}; if (${this.truthy({ c: t, t: recv.t }, c)}) ${inner.c}; })`, t: T.void };
        if (inner.t.k === 'error') return inner;
        if (!isNullable(inner.t) && !this.falsyChain(inner.t, c)) return this.error(c, `?. giving ${describe(inner.t)} (no null in C++): use an explicit check`);
        return { c: `({ auto ${t} = ${recv.c}; ${this.truthy({ c: t, t: recv.t }, c)} ? ${inner.c} : ${zeroValue(inner.t)}; })`, t: inner.t };
      }
      return this.callOn(null, callee, c, expected);
    }
    if (ts.isIdentifier(callee)) {
      const sym = this.resolveSymbol(callee);
      const d = this.declOf(sym);
      if (d && this.isProjectFile(d.getSourceFile()) && ts.isFunctionDeclaration(d) && !this.findLocal(sym!)) {
        const info = this.require(d) as FuncInfo;
        const m = info.m ?? this.methodInfo(d, info.name, null)!;
        info.m = m;
        if (m.tparams?.length) {
          const ta = this.callTypeArgs(d, c, m.tparams);
          if (!ta) return { c: '0', t: T.error };
          const map = this.tparamMap(m.tparams, ta);
          const params = m.params.map((p) => ({ ...p, t: this.subst(p.t, map) }));
          return { c: `${info.cpp}<${ta.map(cppType).join(', ')}>(${this.args(c.arguments, params, c)})`, t: this.subst(m.ret, map), fresh: true };
        }
        return { c: `${info.cpp}(${this.args(c.arguments, m.params, c)})`, t: m.ret, fresh: true };
      }
      const key = this.apiKey(sym);
      const fnEntry = key && !this.findLocal(sym!) ? this.apiEntry(key, sym, this.declOf(sym)) : undefined;
      if (fnEntry?.call) return fnEntry.call(this.apiCtx(c, null, null, c.arguments));
    }
    // calling a function value
    const f = this.expr(callee);
    if (f.t.k === 'func') {
      const ft = f.t;
      const args = c.arguments.map((a, i) => this.coerce(this.expr(a, ft.params[i]), ft.params[i] ?? T.error, a));
      // omitted trailing arguments of an arrow function with default values (`const num = (v, d = 0) => …; num(x)`)
      if (c.arguments.length < ft.params.length) {
        const ts = this.ts;
        const d = this.declOf(this.resolveSymbol(callee));
        let fn = d && ts.isVariableDeclaration(d) ? d.initializer : d && ts.isPropertyDeclaration(d) ? d.initializer : undefined;
        while (fn && ts.isParenthesizedExpression(fn)) fn = fn.expression;
        if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
          for (let i = c.arguments.length; i < ft.params.length; i++) {
            const p = fn.parameters[i];
            if (p?.initializer) args.push(this.coerce(this.expr(p.initializer, ft.params[i]), ft.params[i], p.initializer));
            else if (p?.questionToken && isNullable(ft.params[i])) args.push(zeroValue(ft.params[i]));
            else break;
          }
        }
      }
      if (args.length !== ft.params.length) return this.error(c, `expected ${ft.params.length} argument(s)`);
      return { c: `${f.c}(${args.join(', ')})`, t: ft.ret, fresh: true };
    }
    if (f.t.k === 'error') return f;
    if (f.t.k === 'typeref') return this.error(c, `${callee.getText()}() is not available in the ${this.profile.tool} subset`);
    return this.error(c, `${describe(f.t)} is not callable`);
  }

  /** Arguments coerced to parameters (missing optional ones use the C++ default arguments). */
  args(args: readonly TS.Expression[], params: ParamInfo[], node: TS.Node): string {
    const out: string[] = [];
    const last = params[params.length - 1];
    if (last?.rest && last.t.k === 'array') {
      // a rest parameter: the trailing arguments (and ...spreads of arrays) packed into a new array
      const fixed = params.length - 1;
      const head = this.args(args.slice(0, fixed), params.slice(0, fixed), node);
      const at = this.ts.isSpreadElement;
      const elem = last.t.elem;
      const arr = cppType(last.t);
      const parts: string[] = [];
      for (const a of args.slice(fixed)) {
        if (at(a)) {
          const x = this.expr(a.expression);
          if (x.t.k !== 'array') {
            if (x.t.k !== 'error') this.error(a, `spread of ${describe(x.t)} (arrays only)`);
            continue;
          }
          parts.push(`{ auto s_ = ${x.c}; for (int32_t i_ = 0; i_ < s_.length(); i_++) r_.push(${this.coerce({ c: 's_.get(i_)', t: x.t.elem }, elem, a)}); }`);
        } else {
          this.noteEscape(a);
          parts.push(`r_.push(${this.coerce(this.expr(a, elem), elem, a)});`);
        }
      }
      const packed = `({ ${arr} r_ = ${arr}::create(); ${parts.join(' ')} r_; })`;
      return head ? `${head}, ${packed}` : packed;
    }
    if (args.length > params.length) this.error(node, `too many arguments (${args.length} > ${params.length})`);
    for (let i = 0; i < args.length && i < params.length; i++) {
      const p = params[i];
      this.noteEscape(args[i]);
      const a = this.coerce(this.expr(args[i], p.t), p.t, args[i]);
      out.push(p.byRef ? `${NS}rt::tmpRef(${a})` : a);
    }
    for (let i = args.length; i < params.length; i++) {
      const p = params[i];
      if (!p.init && !p.node.questionToken) this.error(node, `missing argument '${p.name}'`);
      else if (!p.init && p.node.questionToken && !isNullable(p.t)) this.error(p.node, `optional parameter '${p.name}' (${describe(p.t)}) needs a default value (C++ has no undefined)`);
    }
    return out.join(', ');
  }

  /** `recv.method(args)` (recv given = already evaluated receiver, e.g. for ?. chains). */
  callOn(recv0: Expr | null, callee: TS.PropertyAccessExpression, c: TS.CallExpression, expected?: CType): Expr {
    const ts = this.ts;
    {
      const u = this.unionReceiver(recv0, callee.expression);
      if (u) return this.unionDispatch(u, callee.name.text, callee, (entry, rx) => (entry.call ? entry.call(this.apiCtx(c, rx, callee.expression, c.arguments)) : null));
    }
    const sym = this.resolveSymbol(callee.name);
    const d = this.declOf(sym);
    if (!sym || !d) {
      const recv = recv0 ?? this.expr(callee.expression);
      // a method of a JSON value (window.sdk.track(...) of web hosts): not a function on 3DS — logged, gives undefined
      if (recv.t.k === 'json') return { c: `((void)(${recv.c}), ${NS}Debug::logError("%s", ${cString(callee.getText() + '() is not a function on 3DS')}), ${NS}Json())`, t: T.json, fresh: true };
      const entry = this.apiByType(recv.t, callee.name.text);
      if (entry?.call) return entry.call(this.apiCtx(c, recv, callee.expression, c.arguments));
      return recv.t.k === 'error' ? recv : this.error(callee.name, `unknown method '${callee.name.text}'`);
    }
    if (this.isProjectFile(d.getSourceFile()) && d.parent && ts.isInterfaceDeclaration(d.parent) && (ts.isMethodSignature(d) || ts.isPropertySignature(d))) {
      // a call through an interface: its virtual method (or a function-typed property)
      const recv = recv0 ?? this.expr(callee.expression);
      const r = this.ifaceMemberOf(recv, d, callee.name.text);
      if (!r) return this.error(callee.name, `interface member '${callee.name.text}' not found`);
      if (r.m.kind === 'prop') {
        const ft = this.subst(r.m.ret, r.map);
        if (ft.k !== 'func') return this.error(callee, `'${callee.name.text}' is not a method`);
        return { c: `${recv.c}->${r.m.cpp}_get_()(${c.arguments.map((a, i) => this.coerce(this.expr(a, ft.params[i]), ft.params[i] ?? T.error, a)).join(', ')})`, t: ft.ret, fresh: true };
      }
      const params = r.m.params.map((p) => ({ ...p, t: this.subst(p.t, r.map) }));
      return { c: `${recv.c}->${r.m.cpp}(${this.args(c.arguments, params, c)})`, t: this.subst(r.m.ret, r.map), fresh: true };
    }
    if (this.isProjectFile(d.getSourceFile())) {
      const cls = this.declaringClass(d);
      if (!cls) {
        return this.error(callee, `call of '${callee.name.text}' is not supported`);
      }
      const name = callee.name.text;
      const isStatic = this.hasModifier(d, ts.SyntaxKind.StaticKeyword);
      const recv = recv0 ?? (isStatic ? null : this.expr(callee.expression));
      if (ts.isMethodDeclaration(d)) {
        const m = this.findMethod(cls, name, isStatic);
        if (!m) return this.error(callee.name, `method '${name}' not found`);
        const map = recv ? this.recvMap(recv, cls) : new Map<string, CType>();
        let targsCode = '';
        if (m.tparams?.length) {
          const ta = this.callTypeArgs(m.node, c, m.tparams);
          if (!ta) return { c: '0', t: T.error };
          m.tparams.forEach((n, i) => map.set(n, ta[i]));
          targsCode = `${recv && !isStatic && cls.tparams.length ? 'template ' : ''}${m.cpp}<${ta.map(cppType).join(', ')}>`;
        }
        // a static of a generic class (TypeScript: statics never use the class's parameters) from outside it: any instantiation
        const owner = isStatic && cls.tparams.length ? classCpp(cls.cpp, !recv && this.fn.cls !== cls ? cls.tparams.map(() => T.int) : this.recvTargs(recv, cls)) : cls.cpp;
        const acc = isStatic ? `${owner}::` : `${this.recvAs(recv!, cls)}->`;
        const callName = targsCode || (m.lifecycle && m.kind === 'async' ? `${m.cpp}_async_` : m.cpp);
        const params = map.size ? m.params.map((p) => ({ ...p, t: this.subst(p.t, map) })) : m.params;
        return { c: `${acc}${callName}(${this.args(c.arguments, params, c)})`, t: m.lifecycle ? (m.kind === 'async' ? T.task : T.void) : this.subst(m.ret, map), fresh: true };
      }
      // a field holding a function
      const f = this.memberOn(recv ?? { c: cls.cpp, t: T.void }, callee, sym, d);
      if (f.t.k === 'func') {
        const ft = f.t;
        return { c: `${f.c}(${c.arguments.map((a, i) => this.coerce(this.expr(a, ft.params[i]), ft.params[i] ?? T.error, a)).join(', ')})`, t: ft.ret, fresh: true };
      }
      return this.error(callee, `'${name}' is not a method`);
    }
    const key = this.apiKey(sym);
    const entry: ApiEntry | undefined = this.apiEntry(key, sym, d);
    if (!entry?.call) {
      if (key?.startsWith('?')) return this.error(callee, `calls into ${key.slice(1)} are not supported (only @pia/core and project scripts are compiled)`);
      return this.error(callee.name, `${key ?? callee.name.text}() is not available in the ${this.profile.tool} subset`);
    }
    const isStaticApi = this.isStaticRef(callee.expression);
    const recv = recv0 ?? (isStaticApi ? this.expr(callee.expression) : this.expr(callee.expression));
    void expected;
    return entry.call(this.apiCtx(c, recv, callee.expression, c.arguments));
  }

  /** API entry of a member by the receiver's C++ type (receivers typed 'any' in TS). */
  protected apiByType(t: CType, member: string): ApiEntry | undefined {
    const owners = this.profile.apiOwners(t);
    for (const o of owners) if (this.profile.api[`${o}.${member}`]) return this.profile.api[`${o}.${member}`];
    return undefined;
  }

  protected isStaticRef(e: TS.Expression): boolean {
    const t = this.checker.getTypeAtLocation(e);
    return !!t.getSymbol() && !!(t.getSymbol()!.flags & this.ts.SymbolFlags.Class) && !!this.ts.isIdentifier(e);
  }

  protected superCall(c: TS.CallExpression, callee: TS.PropertyAccessExpression): Expr {
    const cls = this.fn.cls;
    if (!cls) return this.error(c, 'super outside a class');
    const name = callee.name.text;
    // super.x() reaching the engine's script base: nothing to call, or its implementation (lifecycleSuperCalls)
    const engineSuper = (): Expr => {
      const calls = this.profile.lifecycleSuperCalls;
      const base = calls ? this.engineBaseOf(cls.node) : null;
      const b = base && (Array.isArray(calls) ? calls.includes(name) : calls![base]?.includes(name)) ? base : null;
      if (!b) return { c: '(void)0', t: T.void };
      const args = c.arguments.map((a) => this.expr(a).c).join(', ');
      return { c: `${this.fn.hoisted ? 'self->' : ''}${NS}${b}::${cppIdent(name)}(${args})`, t: T.void };
    };
    if (!cls.base) {
      if (cls.isScript && this.isLifecycle(name, cls)) return engineSuper();
      return this.error(callee, `super.${name}(): the base class is not a project class`);
    }
    const m = this.findMethod(cls.base, name, false);
    if (!m) {
      if (cls.isScript && this.isLifecycle(name, cls)) return engineSuper();
      return this.error(callee.name, `super.${name} not found`);
    }
    const owner = this.ownerClassOf(cls.base, m);
    if (this.fn.hoisted) return { c: `self->${owner.cpp}::${m.cpp}(${this.args(c.arguments, m.params, c)})`, t: m.ret };
    return { c: `${owner.cpp}::${m.cpp}(${this.args(c.arguments, m.params, c)})`, t: m.lifecycle ? T.void : m.ret };
  }

  protected ownerClassOf(start: ClassInfo, m: MethodInfo): ClassInfo {
    for (let b: ClassInfo | null = start; b; b = b.base) if (b.methods.includes(m)) return b;
    return start;
  }

  protected newExpr(n: TS.NewExpression, expected?: CType): Expr {
    const ts = this.ts;
    const sym = this.resolveSymbol(n.expression);
    const d = this.declOf(sym);
    const args = n.arguments ?? [];
    if (d && this.isProjectFile(d.getSourceFile()) && ts.isClassDeclaration(d)) {
      const ci = this.classInfo(d);
      if (ci.isScript) return this.error(n, this.profile.newScriptMessage(ci.name));
      const params = this.ctorParamsOf(ci);
      if (ci.tparams.length) {
        const t = expected?.k === 'class' && expected.cls.cpp === ci.cpp && expected.targs ? expected : this.typeOfNode(n, `new ${ci.name}`);
        if (t.k !== 'class' || !t.targs) return t.k === 'error' ? { c: '0', t } : this.error(n, `new ${ci.name}: type arguments unknown`);
        const map = this.tparamMap(ci.tparams, t.targs);
        const ps = params.map((p) => ({ ...p, t: this.subst(p.t, map) }));
        return { c: `${NS}adoptNew(new ${classCpp(ci.cpp, t.targs)}(${this.args(args, ps, n)}))`, t, fresh: true };
      }
      return { c: `${NS}adoptNew(new ${ci.cpp}(${this.args(args, params, n)}))`, t: { k: 'class', cls: ci.ref }, fresh: true };
    }
    const key = sym ? this.apiKey(sym) : null;
    const name = sym?.name ?? '';
    const ctorKey = key ? `new ${name}` : '';
    const entry = this.profile.api[ctorKey];
    if (entry?.call) return entry.call(this.apiCtx(n, null, null, args), expected);
    if (name === 'Array' || name === 'Map' || name === 'Set') {
      const t = expected && (expected.k === 'array' || expected.k === 'map' || expected.k === 'set') ? expected : this.typeOfNode(n);
      if (t.k === 'array') {
        if (args.length === 0) return { c: `${cppType(t)}::create()`, t, fresh: true };
        if (args.length === 1) return { c: `${cppType(t)}::withLength(${this.coerce(this.expr(args[0], T.int), T.int, args[0])})`, t, fresh: true };
      }
      if ((t.k === 'map' || t.k === 'set') && args.length === 0) return { c: `${cppType(t)}::create()`, t, fresh: true };
      if (t.k === 'set' && args.length === 1) {
        // new Set(array): created empty, then filled (GCC statement expression)
        const src = this.expr(args[0], { k: 'array', elem: t.elem });
        if (src.t.k === 'error') return { c: '0', t };
        if (src.t.k === 'array') {
          const s = this.tmp();
          const a = this.tmp();
          const i = this.tmp();
          const el = this.coerce({ c: `${a}.get(${i})`, t: src.t.elem }, t.elem, args[0]);
          return { c: `({ auto ${s} = ${cppType(t)}::create(); auto ${a} = ${src.c}; if (!${a}.isNull()) for (int32_t ${i} = 0; ${i} < ${a}.length(); ${i}++) ${s}.add(${el}); ${s}; })`, t, fresh: true };
        }
      }
      if (t.k === 'map' && args.length === 1 && ts.isArrayLiteralExpression(args[0])
        && args[0].elements.every((e) => ts.isArrayLiteralExpression(e) && e.elements.length === 2 && !e.elements.some(ts.isSpreadElement))) {
        // new Map([[k, v], ...]) with literal entries: created empty, then set one by one
        const m = this.tmp();
        const sets = args[0].elements.map((e) => {
          const [k, v] = (e as TS.ArrayLiteralExpression).elements;
          this.noteEscape(v);
          return `${m}.set(${this.coerce(this.expr(k, t.key), t.key, k)}, ${this.coerce(this.expr(v, t.val), t.val, v)}); `;
        });
        return { c: `({ auto ${m} = ${cppType(t)}::create(); ${sets.join('')}${m}; })`, t, fresh: true };
      }
      if (t.k !== 'error') return this.error(n, `new ${name}(...) with arguments is not supported (create it empty, then fill it; new Map takes a literal list of [key, value] pairs)`);
      return { c: '0', t };
    }
    return this.error(n, `new ${name || n.expression.getText()}() is not supported`);
  }

  // ---------------------------------------------------------------- operators

  protected binary(b: TS.BinaryExpression, expected?: CType): Expr {
    const ts = this.ts;
    const K = ts.SyntaxKind;
    const op = b.operatorToken.kind;
    if (op >= K.FirstAssignment && op <= K.LastAssignment) return this.assign(b, false);
    switch (op) {
      case K.AmpersandAmpersandToken: case K.BarBarToken: {
        const l = this.expr(b.left, expected?.k === 'bool' ? T.bool : undefined);
        const r = this.expr(b.right, expected?.k === 'bool' ? T.bool : l.t);
        const both = l.t.k === 'bool' && r.t.k === 'bool';
        if (both || expected?.k === 'bool') return { c: `(${this.truthy(l, b.left)} ${op === K.AmpersandAmpersandToken ? '&&' : '||'} ${this.truthy(r, b.right)})`, t: T.bool };
        // value-returning || / && (`this.x || fallback`)
        const t = this.unify(l, r, expected, b);
        const tmp = this.tmp();
        const lv = this.coerce(l, t, b.left);
        return op === K.BarBarToken
          ? { c: `({ auto ${tmp} = ${lv}; ${this.truthy({ c: tmp, t }, b)} ? ${tmp} : ${this.coerce(r, t, b.right)}; })`, t }
          : { c: `({ auto ${tmp} = ${lv}; !${this.truthy({ c: tmp, t }, b)} ? ${tmp} : ${this.coerce(r, t, b.right)}; })`, t };
      }
      case K.QuestionQuestionToken: {
        // record[key] ?? def (Record<K, V> = Map): the default for a missing key
        if (ts.isElementAccessExpression(b.left) && this.recordArgs(this.checker.getTypeAtLocation(b.left.expression))) {
          const m = this.expr(b.left.expression);
          if (m.t.k === 'map') {
            const mt = m.t;
            return { c: `${m.c}.getOr(${this.coerce(this.expr(b.left.argumentExpression, mt.key), mt.key, b.left.argumentExpression)}, ${this.coerce(this.expr(b.right, mt.val), mt.val, b.right)})`, t: mt.val };
          }
        }
        if (ts.isCallExpression(b.left) && ts.isPropertyAccessExpression(b.left.expression) && b.left.expression.name.text === 'get') {
          const key = this.apiKey(this.resolveSymbol(b.left.expression.name));
          if (key === 'Map.get' || key === 'ReadonlyMap.get') {
            const m = this.expr(b.left.expression.expression);
            if (m.t.k === 'map') {
              const mt = m.t;
              return { c: `${m.c}.getOr(${this.coerce(this.expr(b.left.arguments[0], mt.key), mt.key, b.left.arguments[0])}, ${this.coerce(this.expr(b.right, mt.val), mt.val, b.right)})`, t: mt.val };
            }
          }
        }
        if (ts.isPropertyAccessExpression(b.left) && b.left.questionDotToken) {
          // a?.n ?? def (numbers): evaluate the chain with the default
          const recv = this.expr(b.left.expression);
          const t = this.tmp();
          const sym = this.resolveSymbol(b.left.name)!;
          const d = this.declOf(sym)!;
          const inner = this.isProjectFile(d.getSourceFile())
            ? ((ts.isPropertySignature(d) || ts.isMethodSignature(d)) && d.parent && ts.isInterfaceDeclaration(d.parent) ? this.ifaceMember({ c: t, t: recv.t }, b.left.name, d) : this.memberOn({ c: t, t: recv.t }, b.left, sym, d))
            : (this.apiEntry(this.apiKey(sym) ?? null, sym, d)?.get?.(this.apiCtx(b.left, { c: t, t: recv.t }, b.left.expression, [])) ?? this.error(b.left, 'unsupported'));
          const def = this.expr(b.right, inner.t);
          return { c: `({ auto ${t} = ${recv.c}; ${this.truthy({ c: t, t: recv.t }, b)} ? ${inner.c} : ${this.coerce(def, inner.t, b.right)}; })`, t: inner.t };
        }
        const l = this.expr(b.left, expected);
        if (!isNullable(l.t)) {
          if (l.t.k === 'error') return l;
          // an optional property of a number / boolean / value type: omitted = 0 / false here (C++ has no undefined)
          const prop = ts.isPropertyAccessExpression(b.left) ? this.checker.getSymbolAtLocation(b.left.name) : undefined;
          if (prop && prop.flags & ts.SymbolFlags.Optional)
            return this.error(b.left, `optional property '${prop.name}' (${describe(l.t)}) holds 0 / false when omitted (C++ has no undefined): a default (?? or a destructuring default) needs a nullable type, e.g. '${prop.name}?: ${describe(l.t)} | null' set to null`);
          return this.error(b.left, `?? on ${describe(l.t)}: the value is never null in C++ (an optional number / boolean property holds 0 / false when omitted: for a default — ?? or a destructuring default — give it a nullable type, e.g. 'k?: number | null')`);
        }
        if (l.t.k === 'opt') {
          const r = this.expr(b.right, l.t.inner);
          // a value: the result is the value type; else (another maybe-absent value / null) still maybe absent
          if (r.t.k !== 'opt' && r.t.k !== 'null') return { c: `(${l.c}).valueOr(${this.coerce(r, l.t.inner, b.right)})`, t: l.t.inner };
          const tmp = this.tmp();
          return { c: `({ auto ${tmp} = ${l.c}; ${tmp}.hasValue() ? ${tmp} : ${this.coerce(r, l.t, b.right)}; })`, t: l.t };
        }
        const r = this.expr(b.right, l.t);
        const tmp = this.tmp();
        return { c: `({ auto ${tmp} = ${l.c}; ${tmp} != nullptr ? ${tmp} : ${this.coerce(r, l.t, b.right)}; })`, t: l.t };
      }
      case K.EqualsEqualsEqualsToken: case K.EqualsEqualsToken: case K.ExclamationEqualsEqualsToken: case K.ExclamationEqualsToken: {
        const l = this.expr(b.left);
        const r = this.expr(b.right, l.t);
        const eq = this.equality(l.c, l.t, r, b.right, l, b.left);
        return { c: op === K.EqualsEqualsEqualsToken || op === K.EqualsEqualsToken ? eq : `!${eq}`, t: T.bool };
      }
      case K.LessThanToken: case K.LessThanEqualsToken: case K.GreaterThanToken: case K.GreaterThanEqualsToken: {
        const l = this.expr(b.left);
        const r = this.expr(b.right, l.t);
        const ops = { [K.LessThanToken]: '<', [K.LessThanEqualsToken]: '<=', [K.GreaterThanToken]: '>', [K.GreaterThanEqualsToken]: '>=' } as Record<number, string>;
        if (isNumeric(l.t) || l.t.k === 'enum') {
          if (!isNumeric(r.t) && r.t.k !== 'enum' && r.t.k !== 'error') return this.error(b, `comparing ${describe(l.t)} with ${describe(r.t)}`);
          const nt = l.t.k === 'int' && (r.t.k === 'int' || r.lit !== undefined && Number.isInteger(r.lit)) ? T.int : T.float;
          const lc = l.t.k === 'enum' ? l.c : this.coerce(l, l.t.k === 'int' ? l.t : nt, b.left);
          const rc = r.t.k === 'enum' ? r.c : this.coerce(r, r.t.k === 'int' && nt.k === 'float' ? T.int : nt, b.right);
          return { c: `(${lc} ${ops[op]} ${rc})`, t: T.bool };
        }
        if (isStringy(l.t) && isStringy(r.t)) return { c: `(${this.coerce(l, T.string, b.left)} ${ops[op]} ${this.coerce(r, T.string, b.right)})`, t: T.bool };
        if (l.t.k === 'error' || r.t.k === 'error') return { c: '0', t: T.error };
        return this.error(b, `cannot compare ${describe(l.t)} values with ${b.operatorToken.getText()}`);
      }
      case K.PlusToken: {
        const l = this.expr(b.left);
        const r = this.expr(b.right);
        if (isStringy(l.t) || isStringy(r.t) || (l.t.k === 'enum' && l.t.e.isString)) {
          const parts = [...(l.cat ?? [this.catPiece(l, b.left)]), ...(r.cat ?? [this.catPiece(r, b.right)])];
          return { c: `${NS}cat(${parts.join(', ')})`, t: T.string, cat: parts, fresh: true };
        }
        return this.arith('+', l, r, b, expected);
      }
      case K.MinusToken: return this.arith('-', this.expr(b.left), this.expr(b.right), b, expected);
      case K.AsteriskToken: return this.arith('*', this.expr(b.left), this.expr(b.right), b, expected);
      case K.SlashToken: {
        const l = this.expr(b.left), r = this.expr(b.right);
        if (!this.numCheck(l, b.left) || !this.numCheck(r, b.right)) return { c: '0', t: T.error };
        return { c: `(${this.coerce(l, T.float, b.left)} / ${this.coerce(r, T.float, b.right)})`, t: T.float };
      }
      case K.PercentToken: {
        const l = this.expr(b.left), r = this.expr(b.right);
        if (!this.numCheck(l, b.left) || !this.numCheck(r, b.right)) return { c: '0', t: T.error };
        const li = l.t.k === 'int' || (l.lit !== undefined && Number.isInteger(l.lit) && r.t.k === 'int');
        const ri = r.t.k === 'int' || (r.lit !== undefined && Number.isInteger(r.lit));
        if (li && ri && (l.t.k === 'int' || r.t.k === 'int')) {
          const rc = this.coerce(r, T.int, b.right);
          if (r.lit !== undefined && r.lit !== 0 && r.lit !== -1) return { c: `(${this.coerce(l, T.int, b.left)} % ${rc})`, t: T.int };
          return { c: `${NS}rt::imod(${this.coerce(l, T.int, b.left)}, ${rc})`, t: T.int };
        }
        return { c: `::std::fmod(${this.coerce(l, T.float, b.left)}, ${this.coerce(r, T.float, b.right)})`, t: T.float };
      }
      case K.AsteriskAsteriskToken: {
        const l = this.expr(b.left), r = this.expr(b.right);
        return { c: `::std::pow(${this.coerce(l, T.float, b.left)}, ${this.coerce(r, T.float, b.right)})`, t: T.float };
      }
      case K.BarToken: case K.AmpersandToken: case K.CaretToken: case K.LessThanLessThanToken: case K.GreaterThanGreaterThanToken: {
        const l = this.expr(b.left, T.int), r = this.expr(b.right, T.int);
        const ops = { [K.BarToken]: '|', [K.AmpersandToken]: '&', [K.CaretToken]: '^', [K.LessThanLessThanToken]: '<<', [K.GreaterThanGreaterThanToken]: '>>' } as Record<number, string>;
        const shift = op === K.LessThanLessThanToken || op === K.GreaterThanGreaterThanToken;
        const lc = this.coerce(l, T.int, b.left), rc = this.coerce(r, T.int, b.right);
        if (op === K.LessThanLessThanToken) return { c: `(int32_t)((uint32_t)${lc} << (${rc} & 31))`, t: T.int };
        return { c: `(${lc} ${ops[op]} ${shift ? `(${rc} & 31)` : rc})`, t: T.int };
      }
      case K.GreaterThanGreaterThanGreaterThanToken: {
        // ToUint32: a constant shift of 1..31 fits an int; otherwise (`h >>> 0`) the unsigned value as a float
        // (exact below 2^24 like every number natively)
        const l = this.expr(b.left, T.int), r = this.expr(b.right, T.int);
        const lc = this.coerce(l, T.int, b.left), rc = this.coerce(r, T.int, b.right);
        const k = ts.isNumericLiteral(b.right) ? Number(b.right.text) & 31 : -1;
        if (k > 0) return { c: `(int32_t)((uint32_t)${lc} >> ${k})`, t: T.int };
        return { c: `(float)((uint32_t)${lc} >> (${rc} & 31))`, t: T.float };
      }
      case K.InstanceOfKeyword: {
        let l = this.expr(b.left);
        const union = l.t.k === 'numUnion' ? l : null;
        if (l.t.k === 'numUnion') {
          const object = l.t.object;
          if (object.k === 'value' && this.resolveSymbol(b.right)?.name === object.name)
            return { c: `(${l.c}).isObject()`, t: T.bool };
          l = { c: 'union_.object()', t: object };
        }
        const guard = (code: string) => union ? `({ auto union_ = ${union.c}; union_.isObject() && (${code}); })` : code;
        const rsym = this.resolveSymbol(b.right);
        if (rsym && ERROR_TYPES.has(rsym.name) && !this.isProjectFile(this.declOf(rsym)?.getSourceFile() ?? b.getSourceFile())) {
          // every thrown value is an Error natively
          if (l.t.k === 'class' && (l.t.cls.cpp === `${NS}ErrorObject` || (l.t.cls.info as ClassInfo | null)?.isError)) return { c: `(bool)(${l.c})`, t: T.bool };
        }
        const r = this.expr(b.right);
        if (r.t.k === 'typeref' && r.t.target.k === 'class' && r.t.target.cls.isScript && l.t.k === 'class' && l.t.cls.isScript)
          return { c: guard(`({ auto t_ = ${l.c}; t_ && ${NS}TypeRegistry::isA(t_->typeId(), ${r.t.target.cls.cpp}::staticTypeId()); })`), t: T.bool };
        if (r.t.k === 'typeref' && r.t.target.k === 'class' && (l.t.k === 'class' || l.t.k === 'iface')) {
          const tci = r.t.target.cls.info as ClassInfo | null;
          if (tci && !tci.native) return { c: guard(`${NS}rt::isInstance(${l.c}, ${tci.id})`), t: T.bool };
        }
        if (l.t.k === 'error' || r.t.k === 'error') return { c: 'false', t: T.bool };
        return this.error(b, 'instanceof: the right side must be a project class (or Error), the left side an object');
      }
      case K.InKeyword: {
        // `name in Mode` / `key in record`
        const en = this.enumObject(b.right);
        if (en) {
          const k = this.coerce(this.expr(b.left), T.string, b.left);
          return { c: `([](const ${NS}String& k_) { return ${en.entries.map(([n]) => `k_ == ${strLit(n)}`).join(' || ') || 'false'}; })(${k})`, t: T.bool, fresh: true };
        }
        const o = this.expr(b.right);
        const name = this.checker.getTypeAtLocation(b.right).getSymbol()?.name;
        if (o.t.k === 'map' && name !== 'Map' && name !== 'WeakMap') return { c: `${o.c}.has(${this.coerce(this.expr(b.left, o.t.key), o.t.key, b.left)})`, t: T.bool, fresh: true };
        return o.t.k === 'error' ? o : this.error(b, "'in' is supported for enums and Record<K, V> objects only");
      }
      case K.CommaToken: return this.error(b, 'the comma operator is not supported here');
      default:
        return this.error(b, `operator ${b.operatorToken.getText()} is not supported`);
    }
  }

  protected numCheck(x: Expr, node: TS.Node): boolean {
    if (isNumeric(x.t) || (x.t.k === 'enum' && !x.t.e.isString)) return true;
    if (x.t.k === 'error') return false;
    this.error(node, `${describe(x.t)} used in arithmetic (TS would convert it; ${this.profile.tool} needs numbers)`);
    return false;
  }

  protected arith(op: string, l: Expr, r: Expr, b: TS.BinaryExpression, expected?: CType): Expr {
    if (!this.numCheck(l, b.left) || !this.numCheck(r, b.right)) return { c: '0', t: T.error };
    const isInt = (x: Expr) => x.t.k === 'int' || x.t.k === 'enum' || (x.lit !== undefined && Number.isInteger(x.lit) && isInt32(x.lit));
    const bothInt = isInt(l) && isInt(r) && (l.t.k !== 'float' || l.lit !== undefined) && (r.t.k !== 'float' || r.lit !== undefined) && (l.t.k === 'int' || r.t.k === 'int' || l.t.k === 'enum' || r.t.k === 'enum' || expected?.k === 'int');
    if (bothInt && expected?.k !== 'float') return { c: `(${this.coerce(l, T.int, b.left)} ${op} ${this.coerce(r, T.int, b.right)})`, t: T.int };
    if (l.lit !== undefined && r.lit !== undefined) {
      const v = op === '+' ? l.lit + r.lit : op === '-' ? l.lit - r.lit : l.lit * r.lit;
      return { c: floatLit(v), t: T.float, lit: v };
    }
    return { c: `(${this.coerce(l, T.float, b.left)} ${op} ${this.coerce(r, T.float, b.right)})`, t: T.float };
  }

  /** `l === r` as C++ (null checks, identity of objects, values of primitives). */
  equality(lc: string, lt: CType, r: Expr, rNode: TS.Node, l?: Expr, lNode?: TS.Node): string {
    if (r.t.k === 'null' || lt.k === 'null') {
      const other = r.t.k === 'null' ? lt : r.t;
      const oc = r.t.k === 'null' ? lc : r.c;
      if (other.k === 'null') return 'true';
      if (other.k === 'asset' || other.k === 'scene') return `(${oc} == nullptr)`;
      if (isNullable(other)) return `(${oc} == nullptr)`;
      if (other.k === 'error') return 'false';
      this.error(rNode, `comparing ${describe(other)} with null/undefined: it is never null in C++ (use a sentinel value)`);
      return 'false';
    }
    if (lt.k === 'json' || r.t.k === 'json') {
      // === on JSON values: primitives by value, arrays / objects by identity (<runtime>::Json ==)
      const lx = lt.k === 'json' ? lc : `${NS}rt::toJson(${l && lNode ? (isStringy(lt) ? this.coerce(l, T.string, lNode) : l.c) : lc})`;
      const rx = r.t.k === 'json' ? r.c : `${NS}rt::toJson(${isStringy(r.t) ? this.coerce(r, T.string, rNode) : r.lit !== undefined ? floatLit(r.lit) : r.c})`;
      return `(${lx} == ${rx})`;
    }
    if (lt.k === 'numUnion' || r.t.k === 'numUnion') {
      if ((lt.k === 'numUnion' && lt.object.k === 'value' && !isNumeric(r.t)) ||
          (r.t.k === 'numUnion' && r.t.object.k === 'value' && !isNumeric(lt))) {
        this.error(rNode, 'Compare vector values with .equals() after narrowing the union');
        return 'false';
      }
      return lt.k === 'numUnion' ? `(${lc} == ${r.c})` : `(${r.c} == ${lc})`;
    }
    if (lt.k === 'opt' || r.t.k === 'opt') {
      const ot = (lt.k === 'opt' ? lt : r.t) as Extract<CType, { k: 'opt' }>;
      if (ot.inner.k === 'value') {
        this.error(rNode, `=== on ${describe(ot)} compares object identity in TypeScript: check null, then use .equals(...)`);
        return 'false';
      }
      const lx = lt.k === 'opt' ? lc : `${cppType(ot)}(${l && lNode ? this.coerce(l, ot.inner, lNode) : lc})`;
      const rx = r.t.k === 'opt' ? r.c : `${cppType(ot)}(${this.coerce(r, ot.inner, rNode)})`;
      return `(${lx} == ${rx})`;
    }
    if (lt.k === 'value' || r.t.k === 'value') {
      this.error(rNode, `=== on ${describe(lt.k === 'value' ? lt : r.t)} compares object identity in TypeScript: use .equals(...)`);
      return 'false';
    }
    if (isNumeric(lt) || isNumeric(r.t) || lt.k === 'enum' || r.t.k === 'enum') {
      if (lt.k === 'enum' && r.t.k === 'enum') return `(${lc} == ${r.c})`;
      if (lt.k === 'enum' && lt.e.isString) return `(${lc} == ${this.coerce(r, T.string, rNode)})`;
      if (lt.k === 'enum') return `(${lc} == ${this.coerce(r, T.int, rNode)})`;
      if (r.t.k === 'enum') return `(${l && lNode ? this.coerce(l, T.int, lNode) : lc} == ${r.c})`;
      const rc = r.lit !== undefined ? (lt.k === 'int' && Number.isInteger(r.lit) ? intLit(r.lit) : floatLit(r.lit)) : r.c;
      if (!isNumeric(r.t) && r.t.k !== 'error') this.error(rNode, `comparing a number with ${describe(r.t)}`);
      return `(${lc} == ${rc})`;
    }
    if (isStringy(lt) || isStringy(r.t)) {
      if (lt.k === 'stdstr' && r.str !== undefined) return `(${lc} == ${cString(r.str)})`;
      if (lt.k === 'stdstr') return `(${lc} == ${this.coerce(r, T.string, rNode)}.c_str())`;
      if (r.t.k === 'stdstr') return `(${r.c} == ${lc}.c_str())`;
      if (r.str !== undefined) return `(${lc} == ${cString(r.str)})`;
      return `(${lc} == ${this.coerce(r, T.string, rNode)})`;
    }
    if (lt.k === 'tparam' || r.t.k === 'tparam') return `(${lc} == ${r.c})`;
    if (lt.k === 'iface' || r.t.k === 'iface') return `(${NS}rt::identityOf(${lc}) == ${NS}rt::identityOf(${r.c}))`;
    if (lt.k === 'bool' || lt.k === 'handle' || lt.k === 'class' || lt.k === 'array' || lt.k === 'map' || lt.k === 'set' || lt.k === 'asset' || lt.k === 'coroutine' || lt.k === 'event' || lt.k === 'scene')
      return `(${lc} == ${r.c})`;
    if (lt.k === 'error' || r.t.k === 'error') return 'false';
    this.error(rNode, `=== between ${describe(lt)} values is not supported`);
    return 'false';
  }

  protected prefix(p: TS.PrefixUnaryExpression, expected?: CType): Expr {
    const ts = this.ts;
    const K = ts.SyntaxKind;
    switch (p.operator) {
      case K.ExclamationToken: return { c: `!${this.cond(p.operand)}`, t: T.bool };
      case K.MinusToken: {
        const x = this.expr(p.operand, expected);
        if (x.lit !== undefined) return { c: floatLit(-x.lit), t: x.t, lit: -x.lit };
        if (!this.numCheck(x, p.operand)) return x;
        return { c: `(-${x.c})`, t: x.t.k === 'int' ? T.int : T.float, fresh: true };
      }
      case K.PlusToken: {
        const x = this.expr(p.operand, expected);
        if (isStringy(x.t)) return { c: `${NS}rt::toNumber(${this.coerce(x, T.string, p.operand)})`, t: T.float };
        if (x.t.k === 'bool') return { c: `(${x.c} ? 1.0f : 0.0f)`, t: T.float };
        return x;
      }
      case K.TildeToken: {
        const x = this.expr(p.operand, T.int);
        return { c: `(~${this.coerce(x, T.int, p.operand)})`, t: T.int };
      }
      case K.PlusPlusToken: case K.MinusMinusToken: return this.increment(p, false);
    }
    return this.error(p, 'unsupported unary operator');
  }

  protected asExpr(a: TS.AsExpression, expected?: CType): Expr {
    const ts = this.ts;
    const inner = this.expr(a.expression, expected);
    if (ts.isTypeReferenceNode(a.type) && a.type.typeName.getText() === 'const') return inner;
    const to = this.typeOfNode(a.type, 'cast');
    if (sameType(inner.t, to)) return inner;
    if (inner.t.k === 'json' || to.k === 'json' || inner.t.k === 'numUnion' || to.k === 'numUnion') return { c: this.coerce(inner, to, a), t: to };
    if (inner.t.k === 'class' && to.k === 'class') return { c: `${NS}Ref<${classCpp(to.cls.cpp, to.targs)}>(static_cast<${classCpp(to.cls.cpp, to.targs)}*>(${inner.c}.get()))`, t: to };
    if (to.k === 'iface' && (inner.t.k === 'class' || inner.t.k === 'iface')) {
      if (inner.t.k === 'class' && this.implementsIface(inner.t.cls.info as ClassInfo, to)) return { c: `${cppType(to)}(${inner.c})`, t: to };
      return { c: `${NS}rt::castIRef<${classCpp(to.iface.cpp, to.targs)}>(${inner.c}, ${(to.iface.info as IfaceInfo).id})`, t: to };
    }
    if (to.k === 'class' && inner.t.k === 'iface') {
      const tci = to.cls.info as ClassInfo | null;
      if (!tci || tci.native) return this.error(a, `cast from ${describe(inner.t)} to ${describe(to)} is not supported`);
      return { c: `${NS}rt::castRef<${classCpp(to.cls.cpp, to.targs)}>(${inner.c}, ${tci.id})`, t: to };
    }
    if (isNumeric(inner.t) && to.k === 'enum') return { c: this.coerce(inner, to, a), t: to };
    if (inner.t.k === 'null' && isNullable(to)) return { c: zeroValue(to), t: to };
    if (inner.t.k === 'error' || to.k === 'error') return { c: inner.c, t: to };
    if (isNumeric(inner.t) && isNumeric(to)) return inner;
    return this.error(a, `cast from ${describe(inner.t)} to ${describe(to)} is not supported`);
  }

  protected arrayLiteral(a: TS.ArrayLiteralExpression, expected?: CType): Expr {
    const t = expected?.k === 'array' ? expected : this.typeOfNode(a, 'array');
    if (t.k !== 'array') return t.k === 'error' ? { c: '0', t } : this.error(a, 'array literal of an unknown element type');
    if (a.elements.length === 0) return { c: `${cppType(t)}::create()`, t, fresh: true };
    if (a.elements.some((el) => this.ts.isSpreadElement(el))) return this.spreadArray(a.elements, t);
    const els = a.elements.map((el) => this.coerce(this.expr(el, t.elem), t.elem, el));
    return { c: `${cppType(t)}{${els.join(', ')}}`, t, fresh: true };
  }

  /** `[a, ...list, b]` (also the arguments of `Math.max(...list)` / `push(...list)`): a new array, spread arrays appended in order. */
  spreadArray(elements: readonly TS.Expression[], t: CType & { k: 'array' }): Expr {
    const ts = this.ts;
    const arr = this.tmp();
    const parts: string[] = [`${cppType(t)} ${arr} = ${cppType(t)}::create();`];
    for (const el of elements) {
      if (ts.isSpreadElement(el)) {
        // the expected array type guides literals (`[...([] as number[])]`); a Set source keeps its own type
        const srcSym = this.checker.getTypeAtLocation(el.expression).getSymbol()?.name;
        const s = srcSym === 'Set' || srcSym === 'ReadonlySet' ? this.expr(el.expression) : this.expr(el.expression, t);
        if (s.t.k === 'error') continue;
        if (s.t.k !== 'array' && s.t.k !== 'set') {
          this.error(el, `spread of ${describe(s.t)}: arrays and sets only`);
          continue;
        }
        const elem = s.t.elem;
        const src = this.tmp();
        parts.push(`{ auto ${src} = ${s.c}${s.t.k === 'set' ? '.values()' : ''}; for (int32_t i_ = 0; i_ < ${src}.length(); i_++) ${arr}.push(${this.coerce({ c: `${src}.get(i_)`, t: elem }, t.elem, el)}); }`);
      } else parts.push(`${arr}.push(${this.coerce(this.expr(el, t.elem), t.elem, el)});`);
    }
    return { c: `({ ${parts.join(' ')} ${arr}; })`, t, fresh: true };
  }

  /** Arrow functions / function expressions / local functions → C++ lambdas capturing by value. */
  lambda(f: TS.ArrowFunction | TS.FunctionExpression | TS.FunctionDeclaration, expected?: CType): Expr {
    const ts = this.ts;
    if (f.asteriskToken || this.hasModifier(f, ts.SyntaxKind.AsyncKeyword)) return this.error(f, 'generator / async closures are not supported (use a method)');
    if (ts.isFunctionExpression(f) || ts.isFunctionDeclaration(f)) {
      let usesThis = false;
      const v = (n: TS.Node) => {
        if (n.kind === ts.SyntaxKind.ThisKeyword) usesThis = true;
        if (!ts.isFunctionLike(n) || n === f) ts.forEachChild(n, v);
      };
      ts.forEachChild(f, v);
      if (usesThis) return this.error(f, "function expressions using 'this' are not supported: use an arrow function");
    }
    const sig = this.checker.getSignatureFromDeclaration(f);
    const params = f.parameters.map((p) => this.paramInfo(p));
    // a predicate (filter / some / find...) may return any truthy value (`x && cand(x)`): its result is a boolean
    let ret = expected?.k === 'func' && (expected.ret.k === 'void' || expected.ret.k === 'bool') ? expected.ret : sig ? this.mapType(sig.getReturnType(), f, 'return type of the closure') : T.void;
    const outer = this.fn;
    const ctx = this.newFn('lambda', outer.cls, outer.isStatic, ret, f, outer);
    if (outer.hoisted) {
      ctx.frameCaptures = new Set();
      const p = f.parent;
      const callee = p && ts.isNewExpression(p) ? this.resolveSymbol(p.expression)?.name : undefined;
      ctx.frameByRef = !!callee && this.profile.liveFramePredicates.includes(callee);
    }
    this.fn = ctx;
    for (const p of params) this.addParam(p);
    const boxes = this.boxParams(params).join(' ');
    let bodyCode: string;
    if (ts.isBlock(f.body!)) {
      const inner = new Out();
      inner.indent(1);
      if (boxes) inner.line(boxes);
      this.block(f.body, inner, false);
      bodyCode = `{\n${inner.lines.join('\n')}\n}`;
    } else {
      const x = this.expr(f.body as TS.Expression, ret);
      bodyCode = ret.k === 'void' ? `{ ${boxes}${boxes ? ' ' : ''}${this.exprCodeFrom(x)}; }` : `{ ${boxes}${boxes ? ' ' : ''}return ${this.coerce(x, ret, f.body!)}; }`;
    }
    this.fn = outer;
    // fewer parameters than the callee passes (`sort(() => rnd() - 0.5)`): unnamed extra C++ parameters
    const extra = expected?.k === 'func' && expected.params.length > params.length ? expected.params.slice(params.length) : [];
    const t: CType = { k: 'func', params: [...params.map((p) => p.t), ...extra], ret };
    // inside a generator / async frame: the frame may be gone when the closure runs — copy `self`
    // (raw, like `this` in methods) and the frame locals it uses
    // (a closure of a module variable / default value: namespace scope, nothing to capture)
    let cap = outer.kind === 'init' && !outer.cls ? '' : '=';
    if (outer.hoisted && !ctx.frameByRef) {
      const parts = ['='];
      if (outer.cls && !outer.isStatic) parts.push('self = self.get()');
      for (const n of ctx.frameCaptures ?? []) parts.push(`${n} = ${n}`);
      cap = parts.join(', ');
    }
    return { c: `[${cap}](${[...params.map((p) => `${cppParamType(p.t)} ${p.cpp}`), ...extra.map((x) => cppParamType(x))].join(', ')}) mutable -> ${cppType(ret)} ${bodyCode}`, t };
  }

  protected exprCodeFrom(x: Expr): string {
    return x.c;
  }

  // ---------------------------------------------------------------- assignment

  /** `target op= value` — locals, fields, array elements, engine / user properties. */
  assign(b: TS.BinaryExpression, asStatement: boolean): Expr {
    const ts = this.ts;
    const K = ts.SyntaxKind;
    const op = b.operatorToken.kind;
    const left = b.left;
    if (ts.isArrayLiteralExpression(left) || ts.isObjectLiteralExpression(left)) {
      if (op !== K.EqualsToken) return this.error(b.operatorToken, `${b.operatorToken.getText()} on a destructuring pattern`);
      return this.destructureAssign(left, b.right, asStatement);
    }
    const binOp: Record<number, string> = {
      [K.PlusEqualsToken]: '+', [K.MinusEqualsToken]: '-', [K.AsteriskEqualsToken]: '*', [K.SlashEqualsToken]: '/', [K.PercentEqualsToken]: '%',
      [K.BarEqualsToken]: '|', [K.AmpersandEqualsToken]: '&', [K.CaretEqualsToken]: '^', [K.LessThanLessThanEqualsToken]: '<<', [K.GreaterThanGreaterThanEqualsToken]: '>>',
      [K.AsteriskAsteriskEqualsToken]: '**', [K.BarBarEqualsToken]: '||', [K.AmpersandAmpersandEqualsToken]: '&&', [K.QuestionQuestionEqualsToken]: '??',
    };
    // value of `target op value` computed from the current value
    const combine = (cur: Expr, curNode: TS.Expression): string => {
      if (op === K.EqualsToken) {
        const v = this.expr(b.right, cur.t);
        if (cur.t.k === 'value' && !this.isFresh(b.right)) { /* copy: fine */ }
        this.noteEscape(b.right);
        return this.coerce(v, cur.t, b.right);
      }
      const o = binOp[op];
      if (o === '??') return this.coerce(this.expr(ts.factory.createBinaryExpression(curNode, K.QuestionQuestionToken, b.right) as never), cur.t, b);
      // build `cur o right` through the normal operator rules
      const r = this.expr(b.right, cur.t);
      let res: Expr;
      if (o === '+' && isStringy(cur.t)) res = { c: `${NS}cat(${cur.c}, ${this.catPiece(r, b.right)})`, t: T.string };
      else if (o === '+' || o === '-' || o === '*') res = this.arithExprs(o, cur, r, b);
      else if (o === '/') res = { c: `(${this.coerce(cur, T.float, b)} / ${this.coerce(r, T.float, b.right)})`, t: T.float };
      else if (o === '%') res = cur.t.k === 'int' && r.t.k === 'int' ? { c: `${NS}rt::imod(${cur.c}, ${r.c})`, t: T.int } : { c: `::std::fmod(${this.coerce(cur, T.float, b)}, ${this.coerce(r, T.float, b.right)})`, t: T.float };
      else if (o === '**') res = { c: `::std::pow(${this.coerce(cur, T.float, b)}, ${this.coerce(r, T.float, b.right)})`, t: T.float };
      else if (o === '||' || o === '&&') res = { c: o === '||' ? `(${this.truthy(cur, b)} ? ${cur.c} : ${this.coerce(r, cur.t, b.right)})` : `(!${this.truthy(cur, b)} ? ${cur.c} : ${this.coerce(r, cur.t, b.right)})`, t: cur.t };
      else res = { c: `(${this.coerce(cur, T.int, b)} ${o} ${this.coerce(r, T.int, b.right)})`, t: T.int };
      return this.coerce(res, cur.t, b);
    };
    return this.writeTo(left, combine, asStatement, b);
  }

  /** `[a, b] = [b, a]` / `({ x, y: this.py } = v)`: every source value is read before any target is written. */
  protected destructureAssign(left: TS.ArrayLiteralExpression | TS.ObjectLiteralExpression, right: TS.Expression, asStatement: boolean): Expr {
    const ts = this.ts;
    const reads: string[] = [];
    const writes: string[] = [];
    const targets: { target: TS.Expression; value: Expr }[] = [];
    const typeOf = (e: TS.Expression) => this.mapType(this.checker.getTypeAtLocation(e), e, 'destructuring target');
    const collect = (pat: TS.ArrayLiteralExpression | TS.ObjectLiteralExpression, src: TS.Expression, srcVal: Expr | null): void => {
      let lit: TS.Expression = src;
      while (ts.isParenthesizedExpression(lit)) lit = lit.expression;
      const add = (target: TS.Expression, valueNode: TS.Expression, value: Expr | null) => {
        let t: TS.Expression = target;
        while (ts.isParenthesizedExpression(t)) t = t.expression;
        if (ts.isArrayLiteralExpression(t) || ts.isObjectLiteralExpression(t)) return collect(t, valueNode, value);
        if (ts.isBinaryExpression(t) && t.operatorToken.kind === ts.SyntaxKind.EqualsToken) return void this.error(t, 'default values in destructuring are not supported');
        const v = value ?? this.expr(valueNode, typeOf(t));
        const tmp = this.tmp();
        reads.push(`${cppType(v.t)} ${tmp} = ${v.c};`);
        targets.push({ target: t, value: { c: tmp, t: v.t } });
      };
      if (ts.isArrayLiteralExpression(pat) && ts.isArrayLiteralExpression(lit) && !srcVal) {
        pat.elements.forEach((el, i) => {
          if (ts.isOmittedExpression(el)) return;
          if (ts.isSpreadElement(el)) return void this.error(el, 'rest elements (...) in destructuring are not supported');
          const s = lit.elements[i];
          if (!s || ts.isSpreadElement(s) || ts.isOmittedExpression(s)) return void this.error(el, 'no matching element in the array literal');
          add(el, s, null);
        });
        return;
      }
      const v = srcVal ?? this.expr(src);
      if (v.t.k === 'error') return;
      const tmp = this.tmp();
      reads.push(`${cppType(v.t)} ${tmp} = ${v.c};`);
      const recv: Expr = { c: tmp, t: v.t };
      if (ts.isArrayLiteralExpression(pat)) {
        if (v.t.k !== 'array') return void this.error(src, `array destructuring of ${describe(v.t)} (arrays only)`);
        const elemT = v.t.elem;
        pat.elements.forEach((el, i) => {
          if (ts.isOmittedExpression(el)) return;
          if (ts.isSpreadElement(el)) return void this.error(el, 'rest elements (...) in destructuring are not supported');
          add(el, src, { c: `${tmp}.get(${i})`, t: elemT });
        });
        return;
      }
      for (const p of pat.properties) {
        if (ts.isShorthandPropertyAssignment(p)) {
          if (p.objectAssignmentInitializer) this.error(p, 'default values in destructuring are not supported');
          else add(p.name, src, this.memberByName(recv, src, p.name, p.name.text));
        } else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) add(p.initializer, src, this.memberByName(recv, src, p.name, p.name.text));
        else this.error(p, 'only `name` and `name: target` are supported in object destructuring');
      }
    };
    collect(left, right, null);
    for (const { target, value } of targets) writes.push(`${this.exprCodeFrom(this.writeTo(target, (cur) => this.coerce(value, cur.t, target), true, target as never))};`);
    void asStatement;
    return { c: `({ ${reads.join(' ')} ${writes.join(' ')} })`, t: T.void };
  }

  protected arithExprs(o: string, l: Expr, r: Expr, node: TS.Node): Expr {
    if (!this.numCheck(l, node) || !this.numCheck(r, node)) return { c: '0', t: T.error };
    if (l.t.k === 'int' && (r.t.k === 'int' || (r.lit !== undefined && Number.isInteger(r.lit)))) return { c: `(${l.c} ${o} ${this.coerce(r, T.int, node)})`, t: T.int };
    return { c: `(${this.coerce(l, T.float, node)} ${o} ${this.coerce(r, T.float, node)})`, t: T.float };
  }

  /** ++ / -- (prefix / postfix). */
  increment(u: TS.PrefixUnaryExpression | TS.PostfixUnaryExpression, asStatement: boolean): Expr {
    const ts = this.ts;
    const inc = u.operator === ts.SyntaxKind.PlusPlusToken;
    const prefix = ts.isPrefixUnaryExpression(u);
    const target = u.operand;
    // simple lvalues: native ++
    const lv = this.lvalue(target);
    if (lv) {
      if (!isNumeric(lv.t)) return this.error(u, `++ / -- on ${describe(lv.t)}`);
      return { c: prefix ? `${inc ? '++' : '--'}${lv.c}` : `${lv.c}${inc ? '++' : '--'}`, t: lv.t };
    }
    let old = '';
    const r = this.writeTo(target, (cur) => {
      if (!isNumeric(cur.t)) {
        this.error(u, `++ / -- on ${describe(cur.t)}`);
        return cur.c;
      }
      old = cur.c;
      return `${cur.c} ${inc ? '+' : '-'} ${cur.t.k === 'int' ? '1' : '1.0f'}`;
    }, asStatement || prefix, u);
    void old;
    // postfix used as a value: the new value minus the step (exact for the integers typed arrays hold)
    if (!asStatement && !prefix && isNumeric(r.t)) return { c: `(${r.c} ${inc ? '-' : '+'} ${r.t.k === 'int' ? '1' : '1.0f'})`, t: r.t };
    return r;
  }

  /** Record entry write: the map and the key are evaluated once. */
  protected writeRecord(rec: Expr, key: string, target: TS.Expression, combine: (cur: Expr, curNode: TS.Expression) => string, asStatement: boolean): Expr {
    if (rec.t.k !== 'map') return rec;
    const m = this.tmp(), k = this.tmp(), v = this.tmp();
    const val = combine({ c: `${m}.get(${k})`, t: rec.t.val }, target);
    const head = `auto ${m} = ${rec.c}; auto ${k} = ${key}; `;
    return asStatement ? { c: `({ ${head}${m}.set(${k}, ${val}); })`, t: T.void } : { c: `({ ${head}auto ${v} = ${val}; ${m}.set(${k}, ${v}); ${v}; })`, t: rec.t.val };
  }

  /** The key of `record.name` (a string, or a number for numeric keys). */
  protected recordKey(t: CType, name: string, node: TS.Node): string {
    if (t.k !== 'map') return '0';
    if (t.key.k === 'string') return strLit(name);
    if (isNumeric(t.key) && /^\d+(\.\d+)?$/.test(name)) return t.key.k === 'int' ? name : floatLit(Number(name));
    this.error(node, `record key '${name}' does not fit the key type ${describe(t.key)}`);
    return '0';
  }

  /** `{ Left: 0, Right: 1 }` written for a Record<K, V>: a new Map. */
  protected recordLiteral(e: TS.ObjectLiteralExpression, t: CType): Expr {
    const ts = this.ts;
    if (t.k !== 'map') return this.error(e, 'not a record');
    const m = this.tmp();
    const sets: string[] = [];
    for (const p of e.properties) {
      let name: string | null = null;
      let value: Expr;
      if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name))) {
        name = p.name.text;
        value = this.expr(p.initializer, t.val);
        sets.push(`${m}.set(${this.recordKey(t, name, p.name)}, ${this.coerce(value, t.val, p.initializer)});`);
      } else if (ts.isShorthandPropertyAssignment(p)) {
        value = this.expr(p.name, t.val);
        sets.push(`${m}.set(${this.recordKey(t, p.name.text, p.name)}, ${this.coerce(value, t.val, p.name)});`);
      } else {
        return this.error(p, 'record literals take plain \'key: value\' properties (no spread, methods or computed keys)');
      }
    }
    return { c: `({ auto ${m} = ${cppType(t)}::create(); ${sets.join(' ')} ${m}; })`, t, fresh: true };
  }

  /** A plain C++ lvalue for locals, fields and value-type members of those (else null). */
  protected lvalue(e: TS.Expression): Expr | null {
    const ts = this.ts;
    while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
    if (ts.isIdentifier(e)) {
      const sym = this.valueSymbol(e);
      const l = sym && this.findLocal(sym);
      if (l) {
        if (l.fn !== this.fn && this.fn.kind === 'lambda' && !l.fn.hoisted && !l.box) {
          this.error(e, `closures cannot assign captured variables ('${e.text}'): ${this.profile.tool} closures capture by value`);
          return { c: l.cpp, t: l.t };
        }
        return { c: l.cpp, t: l.t };
      }
      const rs = this.resolveSymbol(e);
      const d = this.declOf(rs);
      if (d && this.isProjectFile(d.getSourceFile()) && ts.isVariableDeclaration(d)) {
        const info = this.require(d) as VarInfo;
        if (info.isConst) {
          this.error(e, `assignment to const '${e.text}'`);
          return null;
        }
        return { c: info.cpp, t: this.typeOfNode(d.name) };
      }
      return null;
    }
    if (ts.isPropertyAccessExpression(e)) {
      if (e.questionDotToken) return null;
      const sym = this.resolveSymbol(e.name);
      const d = this.declOf(sym);
      if (!d) return null;
      if (this.isProjectFile(d.getSourceFile()) && (ts.isPropertyDeclaration(d) || ts.isParameter(d))) {
        const x = this.expr(e);
        return x; // an error type was already reported at the field
      }
      // x / y / z / r / g / b / a / width / height of a value-type lvalue
      const owner = this.ownerOf(d);
      const structMember = this.profile.valueMembers[owner]?.[e.name.text];
      if ((this.isFieldValue(owner) || structMember) && this.isEngineFile(d.getSourceFile()) && ts.isPropertyDeclaration(d)) {
        const base = this.lvalue(e.expression);
        if (base) {
          let root = e.expression;
          while (ts.isPropertyAccessExpression(root)) root = root.expression;
          this.checkMutation(root, e);
          return { c: `${base.c}.${e.name.text}`, t: structMember === 'bool' ? T.bool : T.float };
        }
      }
      return null;
    }
    return null;
  }

  /**
   * Writes `combine(current)` to a target: plain lvalues directly, array elements with set(),
   * engine / user properties through their setters (value-type members: get, modify, set).
   */
  protected writeTo(target: TS.Expression, combine: (cur: Expr, curNode: TS.Expression) => string, asStatement: boolean, node: TS.Node): Expr {
    const ts = this.ts;
    while (ts.isParenthesizedExpression(target) || ts.isNonNullExpression(target)) target = target.expression;
    const lv = this.lvalue(target);
    if (lv) {
      const v = combine(lv, target);
      return { c: asStatement ? `${lv.c} = ${v}` : `(${lv.c} = ${v})`, t: lv.t };
    }
    if (ts.isElementAccessExpression(target)) {
      const arr = this.expr(target.expression);
      if (arr.t.k === 'json' || (arr.t.k === 'handle' && arr.t.name === 'Uint8Array')) {
        const isJson = arr.t.k === 'json';
        const k = this.expr(target.argumentExpression);
        const key = isJson && !isNumeric(k.t) ? this.coerce(k, T.string, target.argumentExpression) : this.coerce(k, T.int, target.argumentExpression);
        const a = this.tmp(), i = this.tmp();
        const cur: Expr = isJson ? { c: `${a}.at(${i})`, t: T.json } : { c: `${a}.get(${i})`, t: T.float };
        const v = combine(cur, target);
        const val = isJson ? `${NS}rt::toJson(${v})` : v;
        return { c: `({ auto ${a} = ${arr.c}; auto ${i} = ${key}; ${a}.set(${i}, ${val}); })`, t: isJson ? T.json : T.float };
      }
      if (arr.t.k === 'value') {
        // v[k] = …: a component of a math value held by a local / field
        const lv = this.lvalue(target.expression);
        const comp = lv && this.componentKey(lv, target.argumentExpression);
        if (!lv || !comp) return this.error(target, `assigning into ${describe(arr.t)} by index: only components of a local / field (v[0], v['x'], v[axis])`);
        let root: TS.Expression = target.expression;
        while (ts.isPropertyAccessExpression(root) || ts.isParenthesizedExpression(root) || ts.isNonNullExpression(root)) root = root.expression;
        this.checkMutation(root, target);
        const place = comp.field ? `${lv.c}.${comp.field}` : `${NS}rt::componentRef(${lv.c}, ${comp.key})`;
        const v = combine({ c: place, t: T.float }, target);
        return { c: asStatement ? `${place} = ${v}` : `(${place} = ${v})`, t: T.float };
      }
      if (arr.t.k === 'map') return this.writeRecord(arr, this.coerce(this.expr(target.argumentExpression, arr.t.key), arr.t.key, target.argumentExpression), target, combine, asStatement);
      if (arr.t.k !== 'array') return arr.t.k === 'error' ? arr : this.error(target, `assigning into ${describe(arr.t)} by index is not supported`);
      const idx = this.coerce(this.expr(target.argumentExpression, T.int), T.int, target.argumentExpression);
      const a = this.tmp(), i = this.tmp();
      const v = combine({ c: `${a}.get(${i})`, t: arr.t.elem }, target);
      return { c: `({ auto ${a} = ${arr.c}; int32_t ${i} = ${idx}; ${a}.set(${i}, ${v}); })`, t: arr.t.elem };
    }
    if (ts.isPropertyAccessExpression(target) && this.recordArgs(this.checker.getTypeAtLocation(target.expression))) {
      const rec = this.expr(target.expression);
      if (rec.t.k !== 'map') return rec;
      return this.writeRecord(rec, this.recordKey(rec.t, target.name.text, target.name), target, combine, asStatement);
    }
    if (ts.isPropertyAccessExpression(target)) {
      const sym = this.resolveSymbol(target.name);
      const d = this.declOf(sym);
      if (!sym || !d) return this.error(target, 'unknown property');
      // interface property: its virtual setter
      if (this.isProjectFile(d.getSourceFile()) && ts.isPropertySignature(d) && d.parent && ts.isInterfaceDeclaration(d.parent)) {
        const recv = this.expr(target.expression);
        const r = this.ifaceMemberOf(recv, d, target.name.text);
        if (!r) return this.error(target, 'interface member not found');
        if (r.m.readonly) return this.error(target, `'${target.name.text}' is readonly`);
        const t = this.subst(r.m.ret, r.map);
        const rt = this.tmp();
        const v = combine({ c: `${rt}->${r.m.cpp}_get_()`, t }, target);
        const vt = this.tmp();
        return asStatement ? { c: `({ auto ${rt} = ${recv.c}; ${rt}->${r.m.cpp}_set_(${v}); })`, t: T.void } : { c: `({ auto ${rt} = ${recv.c}; auto ${vt} = ${v}; ${rt}->${r.m.cpp}_set_(${vt}); ${vt}; })`, t };
      }
      // user accessor
      if (this.isProjectFile(d.getSourceFile()) && (ts.isSetAccessorDeclaration(d) || ts.isGetAccessorDeclaration(d))) {
        const cls = this.classInfo(d.parent as TS.ClassDeclaration);
        const isStatic = this.hasModifier(d, ts.SyntaxKind.StaticKeyword);
        const a = this.findAccessor(cls, target.name.text, isStatic);
        if (!a?.setter) return this.error(target, `'${target.name.text}' has no setter`);
        const r = isStatic ? null : this.expr(target.expression);
        const rt = this.tmp();
        const acc = isStatic ? `${cls.cpp}::` : `${rt}->`;
        const v = combine({ c: `${acc}${a.cpp}()`, t: a.t }, target);
        const vt = this.tmp();
        const pre = isStatic ? '' : `auto ${rt} = ${r!.c}; `;
        return asStatement ? { c: `({ ${pre}${acc}${a.setCpp}(${v}); })`, t: T.void } : { c: `({ ${pre}auto ${vt} = ${v}; ${acc}${a.setCpp}(${vt}); ${vt}; })`, t: a.t };
      }
      // engine property
      const key = this.apiKey(sym);
      const entry = this.apiEntry(key, sym, d);
      if (entry?.set && entry.get) {
        const recvNode = target.expression;
        const recv = this.isStaticRef(recvNode) ? this.expr(recvNode) : this.expr(recvNode);
        // the receiver is evaluated once: plain `=` uses it once; compound ops need a temp unless it is a pure member chain
        const plainSet = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        const simple = plainSet || /^(this|self|[A-Za-z_][A-Za-z0-9_]*)((->|\.)[A-Za-z_][A-Za-z0-9_]*(\(\))?)*$/.test(recv.c) || recv.t.k === 'typeref';
        const rt = simple ? recv.c : this.tmp();
        const rx: Expr = { c: rt, t: recv.t };
        const cur = entry.get(this.apiCtx(target, rx, recvNode, []));
        const v = combine(cur, target);
        if (entry.storesRef && ts.isBinaryExpression(node)) this.noteEscape(node.right);
        const set = entry.set(this.apiCtx(target, rx, recvNode, []), { c: v, t: cur.t });
        const pre = simple ? '' : `auto ${rt} = ${recv.c}; `;
        if (asStatement) return { c: simple ? set : `({ ${pre}${set}; })`, t: T.void };
        const vt = this.tmp();
        const set2 = entry.set(this.apiCtx(target, rx, recvNode, []), { c: vt, t: cur.t });
        return { c: `({ ${pre}auto ${vt} = ${v}; ${set2}; ${vt}; })`, t: cur.t };
      }
      // value-type member of an engine property: `sr.color.a = 0.5` (live) / `transform.position.x = 1` (copy: no effect in TS)
      const owner = this.ownerOf(d);
      const memberType = this.profile.valueMembers[owner]?.[target.name.text] === 'bool' ? T.bool : T.float;
      if ((this.isFieldValue(owner) || this.profile.valueMembers[owner]?.[target.name.text]) && ts.isPropertyAccessExpression(target.expression)) {
        const inner = target.expression;
        const isym = this.resolveSymbol(inner.name);
        const ikey = this.apiKey(isym);
        const idecl = this.declOf(isym);
        const ientry = ikey ? this.apiEntry(ikey, isym, idecl) : undefined;
        if (idecl && this.isProjectFile(idecl.getSourceFile()) && (ts.isGetAccessorDeclaration(idecl) || ts.isSetAccessorDeclaration(idecl)))
          return this.error(target, `modifying a member of '${inner.name.text}' (a getter): in TypeScript this changes the object the getter returned; assign the whole value through the setter instead`);
        if (ientry?.get && ientry.set) {
          if (!ientry.live) return this.error(target, `${ikey} returns a copy: changing its .${target.name.text} has no effect in TypeScript either. Read it into a local, modify, and assign it back`);
          const recv = this.expr(inner.expression);
          const rt = this.tmp(), vt = this.tmp();
          const rx: Expr = { c: rt, t: recv.t };
          const cur = ientry.get(this.apiCtx(inner, rx, inner.expression, []));
          const mem = `${vt}.${target.name.text}`;
          const v = combine({ c: mem, t: memberType }, target);
          const set = ientry.set(this.apiCtx(inner, rx, inner.expression, []), { c: vt, t: cur.t });
          // a value not reading the member (`=`) is evaluated first: in `a._ls.x = a._ls.y = s` the inner assignment
          // changes the object before the outer one reads it (TypeScript: one object)
          const hoist = !v.includes(mem);
          const hv = hoist ? this.tmp() : '';
          const pre = `auto ${rt} = ${recv.c}; ${hoist ? `auto ${hv} = ${v}; ` : ''}auto ${vt} = ${cur.c}; ${mem} = ${hoist ? hv : v}; ${set};`;
          // (an expression: `a._ls.x = a._ls.y = s` yields the member's new value)
          if (asStatement) return { c: `({ ${pre} })`, t: T.void };
          return { c: `({ ${pre} ${mem}; })`, t: memberType };
        }
        if (ientry?.get && !ientry.set) return this.error(target, `${ikey} is read-only`);
      }
      if (entry?.get && !entry.set) return this.error(target, `${key} is read-only (or not settable on 3DS)`);
      return this.error(target, `cannot assign to ${key ?? target.getText()}`);
    }
    return this.error(target, 'unsupported assignment target');
  }
}

// ------------------------------------------------------------------ output assembly

function assemble(self: TsCppCompiler, headerName: string): { header: string; source: string } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const me = self as any;
  const profile = self.profile;
  const h: string[] = [];
  h.push(profile.banner);
  h.push('#pragma once');
  for (const inc of profile.includes) h.push(inc);
  const natives = [...me.nativeUsed as Set<string>].map((n) => me.natives.get(n)).filter(Boolean) as string[];
  for (const n of natives) h.push(`#include ${cString(path.basename(n))}`);
  h.push('');
  const classes = [...(me.classDefs as Map<ClassInfo, string>).keys()];
  const modules = new Map<string, { enums: string[]; fwd: string[]; protos: string[]; early: string[] }>();
  const mod = (ns: string) => {
    let m = modules.get(ns);
    if (!m) modules.set(ns, (m = { enums: [], fwd: [], protos: [], early: [] }));
    return m;
  };
  for (const e of me.enumDefs as { e: EnumInfo; text: string }[]) mod(e.e.module.nsName).enums.push(e.text);
  for (const c of classes) if (!c.isScript) mod(c.module.nsName).fwd.push(`${c.tparams?.length ? `template <${c.tparams.map((p) => `class ${p}`).join(', ')}> ` : ''}class ${cppIdent(c.name)};`);
  for (const i of (me.ifaceDefs as Map<IfaceInfo, string>).keys()) mod(i.module.nsName).fwd.push(`${i.tparams.length ? `template <${i.tparams.map((p) => `class ${p}`).join(', ')}> ` : ''}class ${cppIdent(i.name)};`);
  // module variables of primitive types are declared before the classes (default arguments of methods name them)
  for (const p of me.protos as { m: ModuleInfo; text: string; early?: boolean }[]) (p.early ? mod(p.m.nsName).early : mod(p.m.nsName).protos).push(p.text);
  h.push('namespace game {');
  for (const c of classes) if (c.isScript) h.push(`class ${cppIdent(c.name)};`);
  for (const [ns, m] of modules) {
    if (!m.enums.length && !m.fwd.length && !m.early.length) continue;
    h.push(`namespace ${ns} {`);
    h.push(...m.fwd, ...m.enums, ...m.early);
    h.push('}');
  }
  // interfaces (bases first), then class definitions (bases first)
  const ifaceDone = new Set<IfaceInfo>();
  const ifaceVisit = (i: IfaceInfo) => {
    if (ifaceDone.has(i)) return;
    ifaceDone.add(i);
    for (const b of i.bases) ifaceVisit(b.info);
    const def = (me.ifaceDefs as Map<IfaceInfo, string>).get(i);
    if (def) h.push(`namespace ${i.module.nsName} {\n${def}\n}`);
  };
  for (const i of (me.ifaceDefs as Map<IfaceInfo, string>).keys()) ifaceVisit(i);
  const done = new Set<ClassInfo>();
  const order: ClassInfo[] = [];
  const visit = (c: ClassInfo) => {
    if (done.has(c)) return;
    done.add(c);
    if (c.base && !c.base.native) visit(c.base);
    if (me.classDefs.has(c)) order.push(c);
  };
  classes.forEach(visit);
  for (const c of order) {
    const def = (me.classDefs.get(c) as () => string)();
    h.push(c.isScript ? def : `namespace ${c.module.nsName} {\n${def}\n}`);
  }
  // module variables first (every module's): a function's default argument may name one of another module
  for (const vars of [true, false])
    for (const [ns, m] of modules) {
      const ps = m.protos.filter((p) => p.startsWith('extern ') === vars);
      if (!ps.length) continue;
      h.push(`namespace ${ns} {`);
      h.push(...ps);
      h.push('}');
    }
  for (const t of me.templateDefs as string[]) h.push(t.replace(/^(template <[^>]*>\n)+/, (m) => m) + '\n');
  h.push(...self.headerTail());
  h.push('}  // namespace game');
  h.push('');

  const s: string[] = [];
  s.push(profile.banner);
  s.push('#include <cmath>');
  s.push(`#include ${cString(headerName)}`);
  s.push('#pragma GCC diagnostic ignored "-Wunused-label"');
  s.push('#pragma GCC diagnostic ignored "-Wunused-variable"');
  s.push('#pragma GCC diagnostic ignored "-Wunused-but-set-variable"');
  s.push('');
  s.push(...(me.varDefs as string[]));
  s.push(...(me.staticDefs as string[]));
  s.push('');
  s.push(...(me.frameDefs as string[]).map((x) => x + '\n'));
  s.push(...(me.methodDefs as string[]).map((x) => x + '\n'));
  s.push(...self.sourceTail());
  s.push(...(me.registers as string[]));
  if (me.dump) {
    s.push('');
    s.push(`struct ${profile.dumpNames.entry} { const char* name; void (*fn)(${NS}${profile.scriptRoot}*, ${NS}rt::Dump&); };`);
    s.push(`extern const ${profile.dumpNames.entry} ${profile.dumpNames.table}[] = {${[...(me.dumpers as string[]), '{nullptr, nullptr}'].join(', ')}};`);
  }
  s.push('');
  return { header: h.join('\n'), source: s.join('\n') };
}
