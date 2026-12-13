/**
 * Object literals of "record" types: an interface / type alias that only declares
 * properties (no methods, index signatures, generics, extends) and that some object literal is
 * written against becomes a class with the same name before compilation —
 *
 *   interface Wave { count: number; delay?: number; enemy: Enemy | null }
 *   const w: Wave = { count: 3, enemy: null };
 * →
 *   class Wave { count!: number; delay!: number; enemy!: Enemy | null; static __dskNew(...): Wave {...} }
 *   const w: Wave = Wave.__dskNew(3, 0, null);   (prefix: lower.ts LOWERING)
 *
 * so records are reference objects like in JS (shared, null-able) and go through the class path of
 * the compiler. Omitted optional properties get the type's zero value (0, false; null for strings and
 * references, so `x.name ?? 'none'` and destructuring defaults work): code that tests `x.delay === undefined`
 * is not supported. The rewrite keeps every line where it was
 * (diagnostics point at the original source).
 */
import type * as TS from 'typescript';
import { LOWERING } from './lower';

interface RecordType {
  name: string;
  /** type parameters (generic records: plain names, no constraints / defaults) */
  tparams: string[];
  decl: TS.InterfaceDeclaration | TS.TypeAliasDeclaration;
  members: { name: string; optional: boolean; typeText: string; kind: 'number' | 'string' | 'boolean' | 'array' | 'ref' }[];
}

/** `import` specifier of `to` from the file `from` (both absolute, '/' or '\\' separators). */
function relativeModule(from: string, to: string): string {
  const a = from.replace(/\\/g, '/').split('/').slice(0, -1);
  const b = to.replace(/\\/g, '/').replace(/\.(d\.)?[cm]?[jt]sx?$/, '').split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i].toLowerCase() === b[i].toLowerCase()) i++;
  const up = a.length - i;
  const rest = b.slice(i).join('/');
  return up ? '../'.repeat(up) + rest : './' + rest;
}

/** Transformed texts of the files that use record literals (file name → text), empty when none. */
export function transformRecords(ts: typeof TS, program: TS.Program, files: Set<string>): Map<string, string> {
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().filter((sf) => files.has(sf.fileName));
  const candidates = new Map<TS.Declaration, RecordType>();
  const implemented = new Set<TS.Symbol>();

  const memberKind = (t: TS.Type): RecordType['members'][number]['kind'] => {
    const nn = checker.getNonNullableType(t);
    if (nn.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral | ts.TypeFlags.Enum | ts.TypeFlags.EnumLiteral)) return 'number';
    if (nn.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral)) return 'string';
    if (nn.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) return 'boolean';
    if (checker.isArrayType(nn)) return 'array';
    return 'ref';
  };
  const typeMembers = (members: TS.NodeArray<TS.TypeElement>): RecordType['members'] | null => {
    const out: RecordType['members'] = [];
    for (const m of members) {
      if (!ts.isPropertySignature(m) || !m.type || !ts.isIdentifier(m.name) || m.modifiers?.length) return null;
      out.push({ name: m.name.text, optional: !!m.questionToken, typeText: m.type.getText(), kind: memberKind(checker.getTypeFromTypeNode(m.type)) });
    }
    return out.length ? out : null;
  };

  for (const sf of sources) {
    const visit = (n: TS.Node): void => {
      const simpleParams = (ps?: TS.NodeArray<TS.TypeParameterDeclaration>) => !ps || ps.every((p) => !p.constraint && !p.default);
      if (ts.isInterfaceDeclaration(n) && simpleParams(n.typeParameters) && !n.heritageClauses) {
        const members = typeMembers(n.members);
        if (members) candidates.set(n, { name: n.name.text, decl: n, members, tparams: (n.typeParameters ?? []).map((p) => p.name.text) });
      } else if (ts.isTypeAliasDeclaration(n) && !n.typeParameters && ts.isTypeLiteralNode(n.type)) {
        const members = typeMembers(n.type.members);
        if (members) candidates.set(n, { name: n.name.text, decl: n, members, tparams: [] });
      } else if (ts.isClassDeclaration(n)) {
        for (const h of n.heritageClauses ?? [])
          if (h.token === ts.SyntaxKind.ImplementsKeyword)
            for (const t of h.types) {
              const s = checker.getSymbolAtLocation(t.expression);
              if (s) implemented.add(s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
            }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  if (!candidates.size) return new Map();

  // the record type an object literal is written against (null: not a record literal)
  const recordOf = (lit: TS.ObjectLiteralExpression): RecordType | null => {
    const ct = checker.getContextualType(lit);
    if (!ct) return null;
    const parts = ct.isUnion() ? ct.types.filter((x) => !(x.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))) : [ct];
    if (parts.length !== 1) return null;
    const sym = parts[0].aliasSymbol ?? parts[0].getSymbol();
    for (const d of sym?.declarations ?? []) {
      const r = candidates.get(d);
      if (r && !implemented.has(sym!)) return r;
    }
    return null;
  };
  // literal properties a record call can take (else the literal is left for the compiler to report)
  // `{ ...base, x: 1 }`: a spread of a plain expression (name / member chain) gives each member it has as `base.m`
  const simple = (e: TS.Expression): boolean => ts.isIdentifier(e) || e.kind === ts.SyntaxKind.ThisKeyword || (ts.isPropertyAccessExpression(e) && !e.questionDotToken && simple(e.expression)) || (ts.isNonNullExpression(e) && simple(e.expression));
  const plainProps = (lit: TS.ObjectLiteralExpression, r?: RecordType | null): Map<string, TS.Expression | TS.Identifier | { spread: TS.Expression }> | null => {
    const m = new Map<string, TS.Expression | TS.Identifier | { spread: TS.Expression }>();
    for (const p of lit.properties) {
      if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) m.set(p.name.text, p.initializer);
      else if (ts.isShorthandPropertyAssignment(p)) m.set(p.name.text, p.name);
      else if (ts.isSpreadAssignment(p) && r && simple(p.expression)) {
        const st = checker.getTypeAtLocation(p.expression);
        for (const mem of r.members) if (st.getProperty(mem.name)) m.set(mem.name, { spread: p.expression });
      } else return null;
    }
    return m;
  };

  const used = new Set<RecordType>();
  const literals = new Map<TS.ObjectLiteralExpression, RecordType>();
  for (const sf of sources) {
    const visit = (n: TS.Node): void => {
      if (ts.isObjectLiteralExpression(n)) {
        const r = recordOf(n);
        if (r && plainProps(n, r)) {
          literals.set(n, r);
          used.add(r);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  // record types JSON values are read as (`JsonAsset<Level>`, `JSON.parse(text) as Level`): classes too, with the
  // record types their members name (the compiler generates their fromJson_)
  const byName = new Map([...candidates.values()].map((r) => [r.name, r]));
  const markName = (name: string): void => {
    const r = byName.get(name);
    if (!r || used.has(r)) return;
    const s = checker.getSymbolAtLocation(r.decl.name);
    if (s && implemented.has(s)) return;
    used.add(r);
    for (const m of r.members) for (const id of m.typeText.match(/[A-Za-z_]\w*/g) ?? []) markName(id);
  };
  const markJsonType = (t: TS.TypeNode): void => {
    const walk = (n: TS.Node): void => {
      if (ts.isTypeReferenceNode(n)) markName(n.typeName.getText().split('.').pop()!);
      ts.forEachChild(n, walk);
    };
    walk(t);
  };
  for (const sf of sources) {
    const visit = (n: TS.Node): void => {
      if (ts.isTypeReferenceNode(n) && n.typeName.getText() === 'JsonAsset' && n.typeArguments?.length) markJsonType(n.typeArguments[0]);
      if (ts.isAsExpression(n) && checker.getTypeAtLocation(n.expression).flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) markJsonType(n.type);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  if (!used.size) return new Map();

  const zero = (k: RecordType['members'][number]['kind']) => (k === 'number' ? '0' : k === 'string' ? "''" : k === 'boolean' ? 'false' : k === 'array' ? '[]' : 'null');
  // (a function type gets parentheses: `() => void | null` would be a function returning void | null)
  // optional reference / string members: null when omitted, and they accept `T | undefined` values too
  const fieldType = (m: RecordType['members'][number]) => {
    // (`name: string | undefined` too: it may hold an omitted optional member of another record, null here)
    if (!(m.optional || /(^|\|)\s*undefined\s*(\||$)/.test(m.typeText)) || (m.kind !== 'ref' && m.kind !== 'string')) return m.typeText;
    const base = /=>/.test(m.typeText) ? `(${m.typeText})` : m.typeText;
    return `${base}${/\|\s*null\b/.test(m.typeText) ? '' : ' | null'}${/\|\s*undefined\b/.test(m.typeText) ? '' : ' | undefined'}`;
  };
  // same number of lines as `original`
  const keepLines = (original: string, text: string) => {
    const want = original.split('\n').length, have = text.split('\n').length;
    return have < want ? text + '\n'.repeat(want - have) : text;
  };

  // the text of `node` with every record literal inside replaced (outermost first, recursively)
  const rewrite = (node: TS.Node, sf: TS.SourceFile): string => {
    const start = node.getStart(sf), end = node.getEnd();
    if (ts.isObjectLiteralExpression(node) && literals.has(node)) return keepLines(sf.text.slice(start, end), renderLiteral(node, sf));
    const edits: { s: number; e: number; text: string }[] = [];
    const find = (n: TS.Node): void => {
      if (ts.isObjectLiteralExpression(n) && literals.has(n)) {
        edits.push({ s: n.getStart(sf), e: n.getEnd(), text: keepLines(sf.text.slice(n.getStart(sf), n.getEnd()), renderLiteral(n, sf)) });
        return;
      }
      ts.forEachChild(n, find);
    };
    ts.forEachChild(node, find);
    let text = sf.text.slice(start, end);
    edits.sort((a, b) => b.s - a.s);
    for (const ed of edits) text = text.slice(0, ed.s - start) + ed.text + text.slice(ed.e - start);
    return text;
  };
  const renderLiteral = (lit: TS.ObjectLiteralExpression, sf: TS.SourceFile): string => {
    const r = literals.get(lit)!;
    const props = plainProps(lit, r)!;
    const args = r.members.map((m) => {
      const v = props.get(m.name);
      if (v && 'spread' in v) return `${rewrite(v.spread, sf)}.${m.name}`;
      return v ? rewrite(v, sf) : m.optional && m.kind === 'string' ? 'null' : zero(m.kind);
    });
    return `${r.name}.${LOWERING.prefix}New(${args.join(', ')})`;
  };
  const renderClass = (r: RecordType, sf: TS.SourceFile): string => {
    const d = r.decl;
    const exported = d.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? 'export ' : '';
    const fields = r.members.map((m) => `${m.name}!: ${fieldType(m)};`).join(' ');
    // a generic record: <prefix>New has its own parameters (B_A0...), inferred from the literal's values
    const own = (text: string) => r.tparams.reduce((t, p) => t.replace(new RegExp(`\\b${p}\\b`, 'g'), `B_${p}`), text);
    const tp = r.tparams.length ? `<${r.tparams.join(', ')}>` : '';
    const ntp = r.tparams.length ? `<${r.tparams.map((p) => `B_${p}`).join(', ')}>` : '';
    // a member named like a JS reserved word (`if` in data) is fine as a property, not as a parameter
    const arg = (n: string) => (JS_RESERVED.has(n) ? `${n}_` : n);
    const params = r.members.map((m) => `${arg(m.name)}: ${own(fieldType(m))}`).join(', ');
    const sets = r.members.map((m) => `o.${m.name} = ${arg(m.name)};`).join(' ');
    const text = `${exported}class ${r.name}${tp} { ${fields} static ${LOWERING.prefix}New${ntp}(${params}): ${r.name}${ntp} { const o = new ${r.name}${ntp}(); ${sets} return o; } }`;
    return keepLines(sf.text.slice(d.getStart(sf), d.getEnd()), text);
  };

  const out = new Map<string, string>();
  for (const sf of sources) {
    const edits: { s: number; e: number; text: string }[] = [];
    for (const r of used) if (r.decl.getSourceFile() === sf) edits.push({ s: r.decl.getStart(sf), e: r.decl.getEnd(), text: renderClass(r, sf) });
    const find = (n: TS.Node): void => {
      if (ts.isObjectLiteralExpression(n) && literals.has(n)) {
        edits.push({ s: n.getStart(sf), e: n.getEnd(), text: rewrite(n, sf) });
        return;
      }
      ts.forEachChild(n, find);
    };
    ts.forEachChild(sf, find);
    if (!edits.length) continue;
    let text = sf.text;
    edits.sort((a, b) => b.s - a.s);
    for (const ed of edits) text = text.slice(0, ed.s) + ed.text + text.slice(ed.e);
    // record types imported with `import type` are values now
    if ([...used].some((r) => r.decl.getSourceFile() !== sf)) text = text.replace(/\bimport type\s*\{/g, 'import {');
    // a literal typed only by inference (`generateShape({ shape, size })`) names its record here: import it when the
    // file can't see it (appended after the last line: imports are hoisted, earlier lines stay)
    const visible = new Set(checker.getSymbolsInScope(sf, ts.SymbolFlags.Type | ts.SymbolFlags.Value | ts.SymbolFlags.Alias).map((s) => s.name));
    const missing = new Map<string, string[]>();
    for (const [lit, r] of literals) {
      const from = r.decl.getSourceFile();
      if (lit.getSourceFile() !== sf || from === sf || visible.has(r.name)) continue;
      if (!r.decl.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      const spec = relativeModule(sf.fileName, from.fileName);
      const names = missing.get(spec) ?? missing.set(spec, []).get(spec)!;
      if (!names.includes(r.name)) names.push(r.name);
    }
    if (missing.size) text += '\n' + [...missing].map(([spec, names]) => `import { ${names.join(', ')} } from '${spec}';`).join(' ') + '\n';
    out.set(sf.fileName, text);
  }
  return out;
}

/** Words JavaScript refuses as parameter names. */
const JS_RESERVED = new Set(['break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'implements', 'interface', 'package', 'private', 'protected', 'public', 'await']);
