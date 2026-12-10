/**
 * Source lowering of the compiler: TypeScript patterns outside the subset rewritten into ones inside it, before
 * compilation (like records.ts, which runs after these). Every pass keeps each line where it was, so
 * diagnostics point at the original source.
 *
 * 1. Module objects (`lowerModuleObjects`): a top-level `const X = { ... }` (optionally `as const`) used
 *    only as `X.member` becomes a class of static members —
 *
 *      export const V3 = { add(out: Vector3, a: Vector3, b: Vector3): Vector3 { ... }, ZERO: 0 };
 *      export const Events = { WIN: 'WIN', LOSE: 'LOSE' } as const;
 *    →
 *      export class V3 { static add(out: Vector3, a: Vector3, b: Vector3): Vector3 { ... } static ZERO = 0; }
 *      export class Events { static readonly WIN = 'WIN'; static readonly LOSE = 'LOSE'; }
 *
 *    (`this` inside its methods is the object: rewritten to its name).
 *
 * 2. Anonymous object types (`lowerShapes`): every object type literal written in a type position
 *    (`{ minX: number; maxX: number }`) and every object literal whose type is inferred (`return { minX, maxX }`,
 *    `const r = { a: 1 }`, `list.map((v) => ({ v, n: 0 }))`) gets a named interface — one per shape (property
 *    names, optionality and types), shared by the whole project in a generated module (SHAPES_FILE) — so
 *    records.ts turns them into classes like any record interface: reference objects, as in JavaScript.
 */
import path from 'node:path';
import type * as TS from 'typescript';

/**
 * Names of the generated declarations (configureLowering): identifiers of lowered helpers start with
 * `prefix` (`<prefix>Obj3(...)` factories here, `<prefix>New(...)` in records.ts) and the shape interfaces
 * live in the project-relative module `shapesFile`. They show up in generated C++ and diagnostics.
 */
export const LOWERING = { prefix: '__dsk', shapesFile: 'Assets/__dsk_shapes.ts', tool: 'DSKit compiler' };
export function configureLowering(o: Partial<typeof LOWERING>): void {
  Object.assign(LOWERING, o);
}

interface Edit {
  s: number;
  e: number;
  text: string;
}

const lines = (s: string) => s.split('\n').length - 1;
/** `text` padded with newlines to the line count of `original` (never more lines than the original) */
function keepLines(original: string, text: string): string {
  const want = lines(original), have = lines(text);
  return have < want ? text + '\n'.repeat(want - have) : text;
}

/** Applies non-overlapping edits (an edit inside another one's range is dropped: the outer one rewrote it). */
function applyEdits(text: string, edits: Edit[]): string {
  // by position; at one position insertions first, then the widest range
  const sorted = [...edits].sort((a, b) => a.s - b.s || (a.e === a.s ? -1 : 0) - (b.e === b.s ? -1 : 0) || b.e - a.e);
  const kept: Edit[] = [];
  let end = -1;
  for (const ed of sorted) {
    if (ed.s < end) continue;
    kept.push(ed);
    end = Math.max(end, ed.e);
  }
  for (let i = kept.length - 1; i >= 0; i--) text = text.slice(0, kept[i].s) + kept[i].text + text.slice(kept[i].e);
  return text;
}

/** Position of the first `,` in [from, to) outside comments, else -1. */
function commaIn(text: string, from: number, to: number): number {
  for (let i = from; i < to; i++) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      while (i < to && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < to && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else if (c === ',') return i;
  }
  return -1;
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// ======================================================================== 1. module objects

export function lowerModuleObjects(ts: typeof TS, program: TS.Program, files: Set<string>): Map<string, string> {
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().filter((sf) => files.has(sf.fileName));
  interface Candidate {
    stmt: TS.VariableStatement;
    decl: TS.VariableDeclaration;
    lit: TS.ObjectLiteralExpression;
    asConst: boolean;
    name: string;
    ok: boolean;
  }
  const cands = new Map<TS.Symbol, Candidate>();
  for (const sf of sources) {
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const) || st.declarationList.declarations.length !== 1) continue;
      if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword || m.kind === ts.SyntaxKind.DefaultKeyword)) continue;
      const decl = st.declarationList.declarations[0];
      if (!ts.isIdentifier(decl.name) || decl.type || !decl.initializer) continue;
      let init: TS.Expression = decl.initializer;
      let asConst = false;
      let typed = false;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) {
        if (ts.isAsExpression(init)) {
          if (ts.isTypeReferenceNode(init.type) && init.type.typeName.getText() === 'const') asConst = true;
          else typed = true;
        }
        init = init.expression;
      }
      if (typed || !ts.isObjectLiteralExpression(init) || !init.properties.length) continue;
      const plain = init.properties.every((p) =>
        (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || (ts.isStringLiteral(p.name) && IDENT.test(p.name.text)))) ||
        ts.isShorthandPropertyAssignment(p) ||
        ((ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && ts.isIdentifier(p.name)));
      if (!plain) continue;
      const sym = checker.getSymbolAtLocation(decl.name);
      if (sym) cands.set(sym, { stmt: st, decl, lit: init, asConst, name: decl.name.text, ok: true });
    }
  }
  if (!cands.size) return new Map();
  // used only as `X.member` (and imported / exported): anything else (passed around, X[k], typeof X) keeps it an object
  for (const sf of sources) {
    const visit = (n: TS.Node): void => {
      if (ts.isIdentifier(n)) {
        let s = checker.getSymbolAtLocation(n);
        if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
        const c = s && cands.get(s);
        if (c && n !== c.decl.name) {
          const p = n.parent;
          const fine = (ts.isPropertyAccessExpression(p) && p.expression === n) || ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p);
          if (!fine) c.ok = false;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const out = new Map<string, string>();
  for (const sf of sources) {
    const text = sf.text;
    const edits: Edit[] = [];
    for (const c of cands.values()) {
      if (!c.ok || c.stmt.getSourceFile() !== sf) continue;
      const { stmt, lit, name } = c;
      const exported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? 'export ' : '';
      const head = text.slice(stmt.getStart(sf), lit.getStart(sf));
      edits.push({ s: stmt.getStart(sf), e: lit.getStart(sf), text: keepLines(head, `${exported}class ${name} `) });
      const props = lit.properties;
      props.forEach((p, i) => {
        const isValue = ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p);
        edits.push({ s: p.getStart(sf), e: p.getStart(sf), text: `static ${isValue && c.asConst ? 'readonly ' : ''}` });
        if (ts.isPropertyAssignment(p)) {
          if (ts.isStringLiteral(p.name)) edits.push({ s: p.name.getStart(sf), e: p.name.getEnd(), text: p.name.text });
          const colon = text.slice(p.name.getEnd(), p.initializer.getStart(sf));
          edits.push({ s: p.name.getEnd(), e: p.initializer.getStart(sf), text: keepLines(colon, ' = ') });
        } else if (ts.isShorthandPropertyAssignment(p)) {
          edits.push({ s: p.name.getStart(sf), e: p.name.getEnd(), text: `${p.name.text} = ${p.name.text}` });
        } else {
          // `this` in the object's methods = the object = the class
          const body = (p as TS.MethodDeclaration | TS.AccessorDeclaration).body;
          const visit = (n: TS.Node): void => {
            if (n.kind === ts.SyntaxKind.ThisKeyword) edits.push({ s: n.getStart(sf), e: n.getEnd(), text: name });
            if (ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isClassLike(n) || ts.isMethodDeclaration(n) || ts.isAccessor(n)) return;
            ts.forEachChild(n, visit);
          };
          if (body) ts.forEachChild(body, visit);
        }
        const next = i + 1 < props.length ? props[i + 1].getStart(sf) : lit.getEnd() - 1;
        const comma = commaIn(text, p.getEnd(), next);
        if (comma >= 0) edits.push({ s: comma, e: comma + 1, text: isValue ? ';' : ' ' });
        else if (isValue) edits.push({ s: p.getEnd(), e: p.getEnd(), text: ';' });
      });
      // ` as const;` after the object
      edits.push({ s: lit.getEnd(), e: stmt.getEnd(), text: keepLines(text.slice(lit.getEnd(), stmt.getEnd()), '') });
    }
    if (edits.length) out.set(sf.fileName, applyEdits(text, edits));
  }
  return out;
}

// ======================================================================== 0. destructuring bindings

/**
 * `for (const [a, b] of list) body` → `for (const __d1 of list) { const [a, b] = __d1; body }` and destructuring
 * parameters `([k, v]) => k + v` → `(__p1) => { const [k, v] = __p1; return k + v; }` (declarations the compiler supports).
 */
export function lowerDestructuring(ts: typeof TS, program: TS.Program, files: Set<string>): Map<string, string> {
  const sources = program.getSourceFiles().filter((sf) => files.has(sf.fileName));
  const checker = program.getTypeChecker();
  const out = new Map<string, string>();
  let n = 0;
  // `for (const [k, v] of map)` is compiled as it is (a Map iteration)
  const isMap = (e: TS.Expression) => {
    const sym = checker.getTypeAtLocation(e).getSymbol();
    return !!sym && (sym.name === 'Map' || sym.name === 'ReadonlyMap') && !!sym.declarations?.some((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()));
  };
  for (const sf of sources) {
    const text = sf.text;
    const edits: Edit[] = [];
    const flat =(node: TS.Node) => text.slice(node.getStart(sf), node.getEnd()).replace(/\s+/g, ' ');
    /** `decl` at the start of `body` (a block: after its brace; an expression: a block returning it) */
    const prepend = (body: TS.Node, decl: string, isExpression: boolean) => {
      if (ts.isBlock(body)) {
        const brace = body.getStart(sf) + 1;
        edits.push({ s: brace, e: brace, text: ` ${decl}` });
      } else {
        edits.push({ s: body.getStart(sf), e: body.getStart(sf), text: `{ ${decl} ${isExpression ? 'return ' : ''}` });
        edits.push({ s: body.getEnd(), e: body.getEnd(), text: isExpression ? '; }' : ' }' });
      }
    };
    const visit = (node: TS.Node): void => {
      if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && ts.isVariableDeclarationList(node.initializer) && node.initializer.declarations.length === 1) {
        const d = node.initializer.declarations[0];
        if ((ts.isArrayBindingPattern(d.name) || ts.isObjectBindingPattern(d.name)) && !isMap(node.expression)) {
          const v = `__d${++n}`;
          const kw = node.initializer.flags & ts.NodeFlags.Const ? 'const' : 'let';
          edits.push({ s: d.name.getStart(sf), e: d.name.getEnd(), text: keepLines(text.slice(d.name.getStart(sf), d.name.getEnd()), v) });
          prepend(node.statement, `${kw} ${flat(d.name)} = ${v};`, false);
        }
      }
      if (ts.isFunctionLike(node) && 'body' in node && node.body) {
        const fn = node as TS.FunctionLikeDeclaration;
        const decls: string[] = [];
        for (const p of fn.parameters) {
          if (!(ts.isArrayBindingPattern(p.name) || ts.isObjectBindingPattern(p.name))) continue;
          const v = `__p${++n}`;
          edits.push({ s: p.name.getStart(sf), e: p.name.getEnd(), text: keepLines(text.slice(p.name.getStart(sf), p.name.getEnd()), v) });
          decls.push(`const ${flat(p.name)} = ${v};`);
        }
        if (decls.length) prepend(fn.body!, decls.join(' '), !ts.isBlock(fn.body!));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (edits.length) out.set(sf.fileName, applyEdits(text, edits));
  }
  return out;
}

// ======================================================================== 1a. awaits inside expressions

/**
 * `await` whose value is used anywhere in a statement (`x = await f()`, `if (await ok())`, `g(await a(), await b())`,
 * `let n = (await count()) + 1`, `while (await more())`) is hoisted into `const __awN = await ...;` declarations placed
 * before the statement (on its first line), in evaluation order — the compiler supports `const x = await f()`.
 * Awaits that run only conditionally (inside `?:` branches, the right side of `&&` / `||` / `??`, after `?.`) are left
 * alone: hoisting them would always run them (the compiler reports those).
 */
export function lowerAwaits(ts: typeof TS, program: TS.Program, files: Set<string>): Map<string, string> {
  const sources = program.getSourceFiles().filter((sf) => files.has(sf.fileName));
  program.getTypeChecker();  // binds the files: parent pointers
  const out = new Map<string, string>();
  let n = 0;
  for (const sf of sources) {
    const text = sf.text;
    if (!text.includes('await')) continue;
    const edits: Edit[] = [];
    const isFn = (x: TS.Node) => ts.isFunctionLike(x) || ts.isClassLike(x);
    /** awaits in `node` that always run when it is evaluated (none found under conditional parts) */
    const hoistable = (node: TS.Node): boolean => {
      let found = false;
      const walk = (x: TS.Node, conditional: boolean): void => {
        if (x !== node && isFn(x)) return;
        if (ts.isAwaitExpression(x) && !conditional) found = true;
        if (ts.isConditionalExpression(x)) {
          walk(x.condition, conditional);
          walk(x.whenTrue, true);
          walk(x.whenFalse, true);
          return;
        }
        if (ts.isBinaryExpression(x) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
          ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken].includes(x.operatorToken.kind)) {
          walk(x.left, conditional);
          walk(x.right, true);
          return;
        }
        if ((ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isCallExpression(x)) && x.questionDotToken) {
          ts.forEachChild(x, (c) => walk(c, c === x.expression ? conditional : true));
          return;
        }
        ts.forEachChild(x, (c) => walk(c, conditional));
      };
      walk(node, false);
      return found;
    };
    /** text of `node` with its unconditional awaits replaced by temporaries; their declarations appended to `decls` */
    const rewrite = (node: TS.Node, decls: string[]): string => {
      const start = node.getStart(sf), end = node.getEnd();
      const spans: { s: number; e: number; t: string }[] = [];
      const walk = (x: TS.Node, conditional: boolean): void => {
        if (x !== node && isFn(x)) return;
        if (ts.isAwaitExpression(x) && !conditional) {
          const operand = rewrite(x.expression, decls);  // inner awaits first (evaluation order)
          const v = `__aw${++n}`;
          decls.push(`const ${v} = await ${operand};`);  // its newlines move with it: the line count stays
          spans.push({ s: x.getStart(sf), e: x.getEnd(), t: v });
          return;
        }
        if (ts.isConditionalExpression(x)) {
          walk(x.condition, conditional);
          walk(x.whenTrue, true);
          walk(x.whenFalse, true);
          return;
        }
        if (ts.isBinaryExpression(x) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
          ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken].includes(x.operatorToken.kind)) {
          walk(x.left, conditional);
          walk(x.right, true);
          return;
        }
        if ((ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isCallExpression(x)) && x.questionDotToken) {
          ts.forEachChild(x, (c) => walk(c, c === x.expression ? conditional : true));
          return;
        }
        ts.forEachChild(x, (c) => walk(c, conditional));
      };
      walk(node, false);
      let t = text.slice(start, end);
      for (const sp of spans.sort((a, b) => b.s - a.s)) t = t.slice(0, sp.s - start) + sp.t + t.slice(sp.e - start);
      return t;
    };
    const inList = (st: TS.Statement) => ts.isBlock(st.parent) || ts.isSourceFile(st.parent) || ts.isCaseClause(st.parent) || ts.isDefaultClause(st.parent) || ts.isModuleBlock(st.parent);
    /** replaces statement `st` by the hoisted declarations + its rewritten text (in braces where one statement is expected) */
    const replace = (st: TS.Statement, decls: string[], body: string) => {
      const original = text.slice(st.getStart(sf), st.getEnd());
      const t = `${decls.join(' ')} ${body}`;
      edits.push({ s: st.getStart(sf), e: st.getEnd(), text: keepLines(original, inList(st) ? t : `{ ${t} }`) });
    };
    const visit = (node: TS.Node): void => {
      if (ts.isExpressionStatement(node) || ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
        const e = node.expression;
        // `await x;` / `return await f();` are compiled as they are
        if (e && !ts.isAwaitExpression(e) && hoistable(e)) {
          const decls: string[] = [];
          const body = rewrite(e, decls);
          const kw = ts.isReturnStatement(node) ? 'return ' : ts.isThrowStatement(node) ? 'throw ' : '';
          replace(node, decls, `${kw}${body};`);
          return;
        }
      } else if (ts.isVariableStatement(node)) {
        const list = node.declarationList;
        const single = list.declarations.length === 1 && list.flags & ts.NodeFlags.Const && list.declarations[0].initializer && ts.isAwaitExpression(list.declarations[0].initializer) && !hoistable(list.declarations[0].initializer.expression);
        if (!single && list.declarations.some((d) => d.initializer && hoistable(d.initializer))) {
          const decls: string[] = [];
          const parts = list.declarations.map((d) => {
            const head = text.slice(d.getStart(sf), d.initializer ? d.initializer.getStart(sf) : d.getEnd());
            return d.initializer ? head + rewrite(d.initializer, decls) : head;
          });
          const kw = list.flags & ts.NodeFlags.Const ? 'const' : list.flags & ts.NodeFlags.Let ? 'let' : 'var';
          const exp = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? 'export ' : '';
          replace(node, decls, `${exp}${kw} ${parts.join(', ')};`);
          return;
        }
      } else if (ts.isIfStatement(node) && hoistable(node.expression)) {
        const decls: string[] = [];
        const cond = rewrite(node.expression, decls);
        const rest = text.slice(node.expression.getEnd(), node.getEnd());  // ") then [else ...]"
        replace(node, decls, `if (${cond}${rest}`);  // awaits in the branches: next round
        return;
      } else if (ts.isSwitchStatement(node) && hoistable(node.expression)) {
        const decls: string[] = [];
        const disc = rewrite(node.expression, decls);
        replace(node, decls, `switch (${disc}${text.slice(node.expression.getEnd(), node.getEnd())}`);
        return;
      } else if (ts.isWhileStatement(node) && hoistable(node.expression)) {
        // while (await c()) body  →  while (true) { const t = await c(); if (!(t)) break; body }
        const decls: string[] = [];
        const cond = rewrite(node.expression, decls);
        const original = text.slice(node.getStart(sf), node.getEnd());
        const body = ts.isBlock(node.statement) ? text.slice(node.statement.getStart(sf) + 1, node.statement.getEnd() - 1) : text.slice(node.statement.getStart(sf), node.statement.getEnd());
        edits.push({ s: node.getStart(sf), e: node.getEnd(), text: keepLines(original, `while (true) { ${decls.join(' ')} if (!(${cond})) break; ${body} }`) });
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (edits.length) out.set(sf.fileName, applyEdits(text, edits));
  }
  return out;
}

// ======================================================================== 1a'. object destructuring with defaults / rest

/**
 * `const { a = 1, b: c = 2, ...rest } = expr;` (also `let`, nested patterns next round) →
 *   `const __oN = expr; const a = __oN.a ?? 1; const c = __oN.b ?? 2; const rest = { x: __oN.x, y: __oN.y };`
 * A default applies only to a property whose type includes undefined (else it is dead code in TypeScript too: the
 * value is taken as is); `?? def` is how JS's "undefined → default" reads in the compiled subset (null too, which
 * TypeScript types rule out where it matters). The rest object copies the remaining data properties (not methods /
 * accessors), like JS's own enumerable properties of a class instance.
 */
export function lowerObjectDefaults(ts: typeof TS, program: TS.Program, files: Set<string>): Map<string, string> {
  const sources = program.getSourceFiles().filter((sf) => files.has(sf.fileName));
  const checker = program.getTypeChecker();
  const out = new Map<string, string>();
  let n = 0;
  const mayBeUndefined = (t: TS.Type): boolean =>
    !!(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Void)) || (t.isUnion() && t.types.some(mayBeUndefined));
  for (const sf of sources) {
    const text = sf.text;
    const edits: Edit[] = [];
    const visit = (node: TS.Node): void => {
      if (ts.isVariableStatement(node)) {
        const list = node.declarationList;
        const target = list.declarations.find((d) => ts.isObjectBindingPattern(d.name) && d.initializer && d.name.elements.some((el) => el.initializer || el.dotDotDotToken));
        if (target && list.declarations.length === 1) {
          const pat = target.name as TS.ObjectBindingPattern;
          const kw = list.flags & ts.NodeFlags.Const ? 'const' : list.flags & ts.NodeFlags.Let ? 'let' : 'var';
          const srcType = checker.getTypeAtLocation(target.initializer!);
          const o = `__o${++n}`;
          const parts = [`const ${o} = ${text.slice(target.initializer!.getStart(sf), target.initializer!.getEnd())};`];
          const named = new Set<string>();
          let ok = true;
          for (const el of pat.elements) {
            if (el.dotDotDotToken) continue;
            const pn = el.propertyName ?? (ts.isIdentifier(el.name) ? el.name : null);
            if (!pn || !ts.isIdentifier(pn)) { ok = false; break; }  // computed names: the compiler reports them
            named.add(pn.text);
            const prop = srcType.getProperty(pn.text);
            const propType = prop ? checker.getTypeOfSymbolAtLocation(prop, target) : null;
            const value = `${o}.${pn.text}`;
            const bound = text.slice(el.name.getStart(sf), el.name.getEnd());
            const init = el.initializer && (!propType || mayBeUndefined(propType)) ? `${value} ?? (${text.slice(el.initializer.getStart(sf), el.initializer.getEnd())})` : value;
            parts.push(`${kw} ${bound} = ${init};`);
          }
          const rest = pat.elements.find((el) => el.dotDotDotToken);
          if (ok && rest) {
            const props = checker.getPropertiesOfType(srcType).filter((p) => !named.has(p.name) && p.flags & ts.SymbolFlags.Property && !(p.flags & ts.SymbolFlags.Accessor) && IDENT.test(p.name));
            parts.push(`${kw} ${text.slice(rest.name.getStart(sf), rest.name.getEnd())} = { ${props.map((p) => `${p.name}: ${o}.${p.name}`).join(', ')} };`);
          }
          if (ok) {
            const original = text.slice(node.getStart(sf), node.getEnd());
            const exp = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
            if (!exp) edits.push({ s: node.getStart(sf), e: node.getEnd(), text: keepLines(original, parts.join(' ')) });
            return;
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (edits.length) out.set(sf.fileName, applyEdits(text, edits));
  }
  return out;
}

// ======================================================================== 1b. object literals with methods

/**
 * An object literal with methods (`const l: IListener = { hits: 0, onHit(d) { this.hits += d; } }`) becomes an
 * instance of a class generated at the end of its file (+ a factory function, hoisted, so top-level literals type-check):
 *
 *   class __PiaObj3 implements IListener { hits: number; private __c_k: number; constructor(...) {...} onHit(d: number): void { this.hits += d * this.__c_k; } }
 *
 * The class `implements` the literal's contextual type when it is an interface; method parameters / return types and
 * property types are written out from the checker. Variables of enclosing functions that the methods use are passed
 * to the constructor (`this.__c_name`): only ones never reassigned after their declaration (then a copy is the same
 * value JS would see). Literals with spreads, computed / quoted names, async / generator methods or reassigned
 * captures are left alone (the compiler reports them).
 */
export function lowerMethodObjects(ts: typeof TS, program: TS.Program, files: Set<string>): Map<string, string> {
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().filter((sf) => files.has(sf.fileName));
  const out = new Map<string, string>();
  const TF = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType | ts.TypeFormatFlags.WriteArrayAsGenericType;
  for (const sf of sources) {
    const text = sf.text;
    const edits: Edit[] = [];
    const tail: string[] = [];
    let n = 0;
    const typeText = (t: TS.Type, at: TS.Node) => checker.typeToString(checker.getBaseTypeOfLiteralType(t), at, TF);
    /** the function-like node whose body contains `node` (null: top level) */
    const enclosingFn = (node: TS.Node): TS.Node | null => {
      for (let p = node.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return p;
      return null;
    };
    const within = (node: TS.Node, outer: TS.Node) => node.pos >= outer.pos && node.end <= outer.end;
    /** is `sym` (declared in `fn`) assigned anywhere in `fn` after its declaration? */
    const reassigned = (sym: TS.Symbol, fn: TS.Node): boolean => {
      let found = false;
      const v = (x: TS.Node): void => {
        if (found) return;
        const target = (e: TS.Expression) => ts.isIdentifier(e) && checker.getSymbolAtLocation(e) === sym;
        if (ts.isBinaryExpression(x) && x.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && x.operatorToken.kind <= ts.SyntaxKind.LastAssignment && target(x.left)) found = true;
        if ((ts.isPrefixUnaryExpression(x) || ts.isPostfixUnaryExpression(x)) && (x.operator === ts.SyntaxKind.PlusPlusToken || x.operator === ts.SyntaxKind.MinusMinusToken) && target(x.operand)) found = true;
        ts.forEachChild(x, v);
      };
      v(fn);
      return found;
    };
    const visit = (node: TS.Node): void => {
      if (ts.isObjectLiteralExpression(node) && node.properties.some((p) => ts.isMethodDeclaration(p))) {
        const lowered = lower(node);
        if (lowered) {
          edits.push(lowered);
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    const lower = (lit: TS.ObjectLiteralExpression): Edit | null => {
      const props: { name: string; type: string; init: string }[] = [];
      const bodies: TS.Node[] = [];
      for (const p of lit.properties) {
        if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) {
          const sym = checker.getSymbolAtLocation(p.name);
          if (!sym) return null;
          props.push({ name: p.name.text, type: typeText(checker.getTypeOfSymbolAtLocation(sym, p), lit), init: text.slice(p.initializer.getStart(sf), p.initializer.getEnd()) });
        } else if (ts.isShorthandPropertyAssignment(p)) {
          props.push({ name: p.name.text, type: typeText(checker.getTypeAtLocation(p.name), lit), init: p.name.text });
        } else if (ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) {
          if (!ts.isIdentifier(p.name) || !p.body) return null;
          if (ts.isMethodDeclaration(p) && (p.asteriskToken || p.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))) return null;
          bodies.push(p);
        } else return null;  // spread, computed / quoted names
      }
      // captured variables of enclosing functions (never reassigned)
      const fn = enclosingFn(lit);
      const captures = new Map<TS.Symbol, { name: string; type: string }>();
      const renames: Edit[] = [];
      let bad = false;
      const scan = (x: TS.Node, method: TS.Node): void => {
        if (bad) return;
        if (ts.isIdentifier(x) && fn && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x) && !(ts.isPropertyAssignment(x.parent) && x.parent.name === x)) {
          const sym = checker.getSymbolAtLocation(x);
          const d = sym?.valueDeclaration;
          if (sym && d && within(d, fn) && !within(d, method) && !within(d, lit) && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isFunctionDeclaration(d))) {
            const owner = enclosingFn(d) ?? fn;
            if (!ts.isFunctionDeclaration(d) && reassigned(sym, owner)) {
              bad = true;
              return;
            }
            if (ts.isFunctionDeclaration(d)) {
              bad = true;  // local functions: not capturable as a value here
              return;
            }
            let c = captures.get(sym);
            if (!c) captures.set(sym, (c = { name: `__c_${x.text}`, type: typeText(checker.getTypeOfSymbolAtLocation(sym, x), lit) }));
            const shorthand = ts.isShorthandPropertyAssignment(x.parent) && x.parent.name === x;
            renames.push({ s: x.getStart(sf), e: x.getEnd(), text: shorthand ? `${x.text}: this.${c.name}` : `this.${c.name}` });
          }
        }
        ts.forEachChild(x, (y) => scan(y, method));
      };
      for (const b of bodies) scan((b as TS.FunctionLikeDeclaration).body!, b);
      if (bad) return null;
      // the class
      const k = ++n;
      const cls = `__PiaObj${k}`;
      const ctx = checker.getContextualType(lit);
      const ctxSym = ctx?.aliasSymbol ?? ctx?.getSymbol();
      const iface = ctxSym && ctxSym.declarations?.some((d) => ts.isInterfaceDeclaration(d)) && !(ctx!.flags & ts.TypeFlags.Union) ? checker.typeToString(ctx!, lit, ts.TypeFormatFlags.NoTruncation) : null;
      const members: string[] = [];
      for (const p of props) members.push(`${p.name}: ${p.type};`);
      for (const c of captures.values()) members.push(`private ${c.name}: ${c.type};`);
      const ctorParams = [...props.map((p) => `${p.name}: ${p.type}`), ...[...captures.values()].map((c) => `${c.name}: ${c.type}`)];
      const ctorBody = [...props.map((p) => `this.${p.name} = ${p.name};`), ...[...captures.values()].map((c) => `this.${c.name} = ${c.name};`)];
      members.push(`constructor(${ctorParams.join(', ')}) { ${ctorBody.join(' ')} }`);
      for (const b of bodies) {
        const m = b as TS.MethodDeclaration | TS.AccessorDeclaration;
        const name = (m.name as TS.Identifier).text;
        const sig = checker.getSignatureFromDeclaration(m as TS.SignatureDeclaration);
        const params = m.parameters.map((p) => {
          const pn = text.slice(p.name.getStart(sf), p.name.getEnd());
          const pt = p.type ? text.slice(p.type.getStart(sf), p.type.getEnd()) : typeText(checker.getTypeAtLocation(p), p);
          const init = p.initializer ? ` = ${text.slice(p.initializer.getStart(sf), p.initializer.getEnd())}` : '';
          return `${p.dotDotDotToken ? '...' : ''}${pn}${p.questionToken && !init ? '?' : ''}: ${pt}${init}`;
        });
        const body = m.body!;
        const own = renames.filter((r) => r.s >= body.getStart(sf) && r.e <= body.getEnd()).map((r) => ({ ...r, s: r.s - body.getStart(sf), e: r.e - body.getStart(sf) }));
        const bodyText = applyEdits(text.slice(body.getStart(sf), body.getEnd()), own);
        if (ts.isGetAccessorDeclaration(m)) members.push(`get ${name}(): ${m.type ? text.slice(m.type.getStart(sf), m.type.getEnd()) : typeText(sig!.getReturnType(), m)} ${bodyText}`);
        else if (ts.isSetAccessorDeclaration(m)) members.push(`set ${name}(${params.join(', ')}) ${bodyText}`);
        else members.push(`${name}(${params.join(', ')}): ${m.type ? text.slice(m.type.getStart(sf), m.type.getEnd()) : typeText(sig!.getReturnType(), m)} ${bodyText}`);
      }
      tail.push(`class ${cls}${iface ? ` implements ${iface}` : ''} { ${members.join(' ')} }`);
      tail.push(`function ${LOWERING.prefix}Obj${k}(${ctorParams.join(', ')}): ${cls} { return new ${cls}(${[...props.map((p) => p.name), ...[...captures.values()].map((c) => c.name)].join(', ')}); }`);
      const args = [...props.map((p) => p.init), ...[...captures.keys()].map((s) => s.name)];
      const original = text.slice(lit.getStart(sf), lit.getEnd());
      return { s: lit.getStart(sf), e: lit.getEnd(), text: keepLines(original, `${LOWERING.prefix}Obj${k}(${args.join(', ')})`) };
    };
    visit(sf);
    if (edits.length) out.set(sf.fileName, applyEdits(text, edits) + '\n' + tail.join('\n') + '\n');
  }
  return out;
}

// ======================================================================== 2. anonymous object types

/** The generated module of shape interfaces (inside the project, never written to disk). */
export function shapesFileOf(projectRoot: string): string {
  return path.join(projectRoot, ...LOWERING.shapesFile.split('/'));
}

export function lowerShapes(ts: typeof TS, program: TS.Program, files: Set<string>, shapesFile: string): { texts: Map<string, string>; shapes: string | null } {
  const checker = program.getTypeChecker();
  const F = ts.TypeFlags;
  const sources = program.getSourceFiles().filter((sf) => files.has(sf.fileName));
  const isLib = (d: TS.Node) => program.isSourceFileDefaultLibrary(d.getSourceFile());
  const modPath = (sf: TS.SourceFile) => sf.fileName.replace(/(\.d)?\.tsx?$/, '').split(path.sep).join('/');
  const isAnon = (t: TS.Type) => !!(t.flags & F.Object) && !t.aliasSymbol && !!t.symbol && (t.symbol.flags & (ts.SymbolFlags.TypeLiteral | ts.SymbolFlags.ObjectLiteral)) !== 0;
  /** an argument whose parameter is declared as a type parameter constrained by a string index signature (S extends Record<string, X>) */
  const indexConstrainedArg = (n: TS.Expression): boolean => {
    const call = n.parent;
    if (!call || !(ts.isCallExpression(call) || ts.isNewExpression(call)) || !call.arguments) return false;
    const i = call.arguments.indexOf(n);
    const decl = i >= 0 ? checker.getResolvedSignature(call)?.getDeclaration() : undefined;
    const p = decl?.parameters?.[i];
    if (!p?.type) return false;
    const pt = checker.getTypeFromTypeNode(p.type);
    if (!(pt.flags & F.TypeParameter)) return false;
    const c = checker.getBaseConstraintOfType(pt);
    return !!c && !!c.getStringIndexType();
  };

  /** declarations the shapes module refers to: exported, or made exported (top-level project declarations) */
  const toExport = new Set<TS.Declaration>();
  const exportable = (d: TS.Declaration): boolean => {
    const st = d as TS.Declaration & { modifiers?: TS.NodeArray<TS.ModifierLike> };
    if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return true;
    if (!ts.isSourceFile(d.parent) || !files.has(d.getSourceFile().fileName)) return d.getSourceFile().isDeclarationFile;
    if (!(ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d) || ts.isClassDeclaration(d) || ts.isEnumDeclaration(d))) return false;
    // another top-level declaration exported under that name: not ours to add
    toExport.add(d);
    return true;
  };
  const shapes = new Map<string, string>(); // key → name
  const decls: string[] = [];
  const names = new Set<string>();
  const inProgress = new Set<TS.Type>();
  /** type parameters met while printing the members of a shape (generic shapes: Obj_x<A0>) */
  let typeParams: TS.Type[] | null = null;

  /** a TypeScript type as text usable from any module (null: not printable there) */
  const print = (t: TS.Type, depth = 0): string | null => {
    if (depth > 8) return null;
    if (t.flags & F.TypeParameter) {
      // inside a shape: a placeholder (the shape becomes generic); at the use site: the parameter itself
      if (!typeParams) return t.symbol?.name ?? null;
      let i = typeParams.indexOf(t);
      if (i < 0) i = typeParams.push(t) - 1;
      return `__TP${i}__`;
    }
    if (t.flags & (F.Any | F.Unknown)) return 'unknown';
    if (t.flags & (F.Never | F.ESSymbolLike | F.BigIntLike)) return null;
    if (t.flags & (F.Number | F.NumberLiteral) && !(t.flags & F.EnumLiteral)) return 'number';
    if (t.flags & (F.String | F.StringLiteral | F.TemplateLiteral) && !(t.flags & F.EnumLiteral)) return 'string';
    if (t.flags & (F.Boolean | F.BooleanLiteral)) return 'boolean';
    if (t.flags & F.Null) return 'null';
    if (t.flags & (F.Undefined | F.Void)) return 'undefined';
    const named = (sym: TS.Symbol, args: readonly TS.Type[] | undefined): string | null => {
      const d = sym.declarations?.[0];
      if (!d) return null;
      const a = args?.length ? args.map((x) => print(x, depth + 1)) : [];
      if (a.some((x) => x === null)) return null;
      const targs = a.length ? `<${a.join(', ')}>` : '';
      if (isLib(d)) return `${sym.name}${targs}`;
      if (!exportable(d)) return null;
      return `import(${JSON.stringify(modPath(d.getSourceFile()))}).${sym.name}${targs}`;
    };
    if (t.flags & F.EnumLiteral && t.symbol) {
      const e = t.symbol.flags & ts.SymbolFlags.EnumMember ? (t.symbol as TS.Symbol & { parent?: TS.Symbol }).parent : t.symbol;
      return e ? named(e, undefined) : null;
    }
    if (t.aliasSymbol) {
      const d = t.aliasSymbol.declarations?.[0];
      if (d && !isLib(d) && ts.isTypeAliasDeclaration(d) && (d.typeParameters?.length ?? 0) !== (t.aliasTypeArguments?.length ?? 0)) return null;
      return named(t.aliasSymbol, t.aliasTypeArguments);
    }
    if (t.isUnion()) {
      if (t.types.every((x) => x.flags & (F.StringLiteral | F.String))) return 'string';
      if (t.types.every((x) => x.flags & (F.NumberLiteral | F.Number))) return 'number';
      const parts = t.types.map((x) => print(x, depth + 1));
      if (parts.some((x) => x === null)) return null;
      return [...new Set(parts)].join(' | ');
    }
    if (checker.isArrayType(t)) {
      const el = checker.getTypeArguments(t as TS.TypeReference)[0];
      const p = el && print(el, depth + 1);
      return p ? `Array<${p}>` : null;
    }
    if (checker.isTupleType(t)) {
      const els = checker.getTypeArguments(t as TS.TypeReference).map((x) => print(x, depth + 1));
      return els.some((x) => x === null) ? null : `[${els.join(', ')}]`;
    }
    if (t.flags & F.Object) {
      const call = t.getCallSignatures();
      if (call.length === 1 && !t.getProperties().length) {
        const sig = call[0];
        const ps = sig.getParameters().map((p, i) => {
          const pt = print(checker.getTypeOfSymbol(p), depth + 1);
          return pt ? `a${i}: ${pt}` : null;
        });
        const ret = print(sig.getReturnType(), depth + 1);
        return ps.some((x) => x === null) || !ret ? null : `((${ps.join(', ')}) => ${ret === 'undefined' ? 'void' : ret})`;
      }
      if (isAnon(t)) return shapeOf(t, depth + 1);
      const sym = t.getSymbol();
      if (sym && sym.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface)) return named(sym, (t as TS.TypeReference).target ? checker.getTypeArguments(t as TS.TypeReference) : undefined);
    }
    return null;
  };

  /** the member declarations of an object type (null: methods, index signatures or unprintable members) */
  /**
   * A primitive type alias a member was written with (`target: 0 as Entity`, `owner: Entity.null` where the helper's
   * member is `0 as Entity`, `list: [] as Entity[]`): TypeScript's types of primitives carry no alias, so the shape
   * would say `number` — engines find such values by their alias (com.pia.entities' Entity numbers).
   */
  const aliasTypeText = (tn: TS.TypeNode): string | null => {
    if (ts.isParenthesizedTypeNode(tn)) return aliasTypeText(tn.type);
    if (ts.isArrayTypeNode(tn)) {
      const e = aliasTypeText(tn.elementType);
      return e ? `Array<${e}>` : null;
    }
    if (ts.isUnionTypeNode(tn)) {
      const parts = tn.types.map((x) => (x.kind === ts.SyntaxKind.LiteralType || x.kind === ts.SyntaxKind.UndefinedKeyword ? (x.getText() === 'undefined' ? 'undefined' : x.getText() === 'null' ? 'null' : null) : aliasTypeText(x)));
      return parts.every((x) => x !== null) && parts.some((x) => x !== 'null' && x !== 'undefined') ? parts.join(' | ') : null;
    }
    if (!ts.isTypeReferenceNode(tn) || tn.typeArguments?.length) return null;
    let sym = checker.getSymbolAtLocation(tn.typeName);
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    const d = sym?.declarations?.find((x): x is TS.TypeAliasDeclaration => ts.isTypeAliasDeclaration(x));
    if (!sym || !d || d.typeParameters?.length || isLib(d) || !exportable(d)) return null;
    if (!(checker.getTypeFromTypeNode(d.type).flags & (F.Number | F.String | F.Boolean))) return null;
    return `import(${JSON.stringify(modPath(d.getSourceFile()))}).${sym.name}`;
  };
  const memberAlias = (p: TS.Symbol): string | null => {
    let n: TS.Node | undefined = p.valueDeclaration;
    for (let hops = 0; n && hops < 6; hops++) {
      if (ts.isPropertySignature(n) || ts.isPropertyDeclaration(n) || ts.isVariableDeclaration(n) || ts.isParameter(n)) {
        if (n.type) return aliasTypeText(n.type);
        n = ts.isPropertySignature(n) ? undefined : n.initializer;
        continue;
      }
      if (ts.isPropertyAssignment(n)) {
        n = n.initializer;
        continue;
      }
      if (ts.isShorthandPropertyAssignment(n)) {
        n = checker.getShorthandAssignmentValueSymbol(n)?.valueDeclaration;
        continue;
      }
      while (ts.isParenthesizedExpression(n)) n = n.expression;
      if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) return aliasTypeText(n.type);
      if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) {
        let s = checker.getSymbolAtLocation(n);
        if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
        n = s?.valueDeclaration;
        continue;
      }
      return null;
    }
    return null;
  };
  const membersOf = (t: TS.Type, depth = 0): string[] | null => {
    if (t.getCallSignatures().length || t.getConstructSignatures().length || t.getStringIndexType() || t.getNumberIndexType()) return null;
    if (inProgress.has(t)) return null;
    const props = t.getProperties();
    if (!props.length) return null;
    inProgress.add(t);
    const members: string[] = [];
    for (const p of props) {
      if (!IDENT.test(p.name) || p.flags & ts.SymbolFlags.Method) {
        inProgress.delete(t);
        return null;
      }
      const opt = (p.flags & ts.SymbolFlags.Optional) !== 0;
      let pt = checker.getTypeOfSymbol(p);
      if (opt) pt = checker.getNonNullableType(pt).flags & F.Never ? pt : removeUndefined(pt);
      let s = print(pt, depth);
      if (!s) {
        inProgress.delete(t);
        return null;
      }
      if (/^(number|string|boolean|Array<(number|string|boolean)>)( \| null)?( \| undefined)?$/.test(s)) s = memberAlias(p) ?? s;
      members.push(`${p.name}${opt ? '?' : ''}: ${s};`);
    }
    inProgress.delete(t);
    return members;
  };
  /** a shape's identity: its members in any order (TypeScript types are structural) */
  const keyOf = (members: string[]) => [...members].sort().join(' ');
  /** the shape interface of an anonymous object type: a named record type of the project with that shape, else a generated one */
  const shapeOf = (t: TS.Type, depth = 0): string | null => {
    const outer = typeParams;
    typeParams = [];
    const raw = membersOf(t, depth);
    const tps = typeParams;
    typeParams = outer;
    if (!raw) return null;
    // generic shapes ({ vehicle: T; body: Footprint }): parameters A0, A1... in order of appearance
    const members = raw.map((m) => m.replace(/__TP(\d+)__/g, (_, i) => `A${i}`));
    const props = t.getProperties();
    const key = keyOf(members) + (tps.length ? ` <${tps.length}>` : '');
    let name = shapes.get(key);
    if (!name) {
      const base = 'Obj_' + props.slice(0, 3).map((p) => p.name).join('_');
      name = base;
      for (let i = 2; names.has(name); i++) name = `${base}${i}`;
      names.add(name);
      shapes.set(key, name);
      decls.push(`export interface ${name}${tps.length ? `<${tps.map((_, i) => `A${i}`).join(', ')}>` : ''} { ${members.join(' ')} }`);
    }
    if (!tps.length) return name;
    const args = tps.map((p) => print(p, depth));
    return args.some((a) => a === null) ? null : `${name}<${args.join(', ')}>`;
  };
  const removeUndefined = (t: TS.Type): TS.Type => {
    if (!t.isUnion()) return t;
    const parts = t.types.filter((x) => !(x.flags & F.Undefined));
    return parts.length === 1 ? parts[0] : t;
  };

  /** `({ a, b } = v)` / `for ({ a } of list)`: a destructuring target, not an object */
  const isAssignmentTarget = (n: TS.Node): boolean => {
    let c = n;
    while (ts.isParenthesizedExpression(c.parent) || ts.isArrayLiteralExpression(c.parent) || ts.isObjectLiteralExpression(c.parent) || ts.isSpreadElement(c.parent) || ts.isSpreadAssignment(c.parent) || (ts.isPropertyAssignment(c.parent) && c.parent.initializer === c) || ts.isShorthandPropertyAssignment(c.parent)) c = c.parent;
    const p = c.parent;
    if (ts.isBinaryExpression(p) && p.left === c && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return true;
    return (ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === c;
  };

  // named record types of the project (property-only interfaces / type aliases): an anonymous type or literal of the
  // same shape uses them (one C++ class for one TypeScript type)
  for (const sf of sources) {
    for (const st of sf.statements) {
      const props = (m: TS.NodeArray<TS.TypeElement>) => m.length > 0 && m.every((x) => ts.isPropertySignature(x) && !!x.type && ts.isIdentifier(x.name));
      const named = (ts.isInterfaceDeclaration(st) && !st.typeParameters && !st.heritageClauses && props(st.members)) || (ts.isTypeAliasDeclaration(st) && !st.typeParameters && ts.isTypeLiteralNode(st.type) && props(st.type.members));
      if (!named) continue;
      const sym = checker.getSymbolAtLocation(st.name);
      const members = sym && membersOf(checker.getDeclaredTypeOfSymbol(sym));
      if (!members) continue;
      const key = keyOf(members);
      if (!shapes.has(key) && exportable(st)) shapes.set(key, `import(${JSON.stringify(modPath(sf))}).${st.name.text}`);
    }
  }

  const texts = new Map<string, string>();
  const pending: { sf: TS.SourceFile; edits: Edit[]; used: Set<string> }[] = [];
  for (const sf of sources) {
    const edits: Edit[] = [];
    const used = new Set<string>();
    const visit = (n: TS.Node): void => {
      // a written object type: { a: number; b: string }
      if (ts.isTypeLiteralNode(n) && !ts.isTypeAliasDeclaration(n.parent) && n.members.length && n.members.every((m) => ts.isPropertySignature(m) && m.type && ts.isIdentifier(m.name))) {
        const name = shapeOf(checker.getTypeFromTypeNode(n));
        if (name) {
          edits.push({ s: n.getStart(sf), e: n.getEnd(), text: keepLines(sf.text.slice(n.getStart(sf), n.getEnd()), name) });
          if (!name.startsWith('import(')) used.add(name.replace(/<.*$/, ''));
          return;
        }
      }
      // an object literal whose type is inferred
      if (ts.isObjectLiteralExpression(n) && n.properties.length && n.properties.every((p) => (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) || ts.isShorthandPropertyAssignment(p) || ts.isSpreadAssignment(p))) {
        const ct = checker.getContextualType(n);
        const parts = ct ? (ct.isUnion() ? ct.types.filter((x) => !(x.flags & (F.Null | F.Undefined))) : [ct]) : [];
        // written against a named type, a written / inferred object type (named by this pass), a Record...: as is
        // (an object type inferred from a literal — this one, through a generic's inference, or an earlier
        // literal of the same variable — is named here too, with the same shape)
        const inferred = (t: TS.Type) => !!(t.flags & F.Object) && !t.aliasSymbol && !!t.symbol && (t.symbol.flags & ts.SymbolFlags.ObjectLiteral) !== 0;
        // a literal inferred into a type parameter constrained by an index signature (S extends Record<string, X>): as is,
        // children included (a named shape has no index signature: the call stops type checking)
        if (indexConstrainedArg(n)) return;
        const free = !ct || (parts.length === 1 && (parts[0].flags & (F.TypeParameter | F.Any | F.Unknown) || inferred(parts[0])));
        if (free && !isAssignmentTarget(n)) {
          const name = shapeOf(checker.getTypeAtLocation(n));
          if (name) {
            // a prefix assertion: records.ts pads the rewritten literal with newlines, and `as` cannot follow one
            const tsx = sf.fileName.endsWith('x');
            edits.push({ s: n.getStart(sf), e: n.getStart(sf), text: tsx ? '(' : `(<${name}>` });
            edits.push({ s: n.getEnd(), e: n.getEnd(), text: tsx ? ` as ${name})` : ')' });
            if (!name.startsWith('import(')) used.add(name.replace(/<.*$/, ''));
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    pending.push({ sf, edits, used });
  }
  for (const d of toExport) {
    const p = pending.find((x) => x.sf === d.getSourceFile());
    if (p) p.edits.push({ s: d.getStart(p.sf), e: d.getStart(p.sf), text: 'export ' });
  }
  texts.clear();
  for (const { sf, edits, used } of pending) {
    if (!edits.length) continue;
    let text = applyEdits(sf.text, edits);
    // imports are hoisted: appended at the end, no line moves
    if (used.size) text += `\nimport type { ${[...used].join(', ')} } from ${JSON.stringify(shapesFile.replace(/\.ts$/, '').split(path.sep).join('/'))};\n`;
    texts.set(sf.fileName, text);
  }
  return { texts, shapes: decls.length ? `// Generated by ${LOWERING.tool} (lower.ts): the project's anonymous object types.\n${decls.join('\n')}\n` : null };
}
