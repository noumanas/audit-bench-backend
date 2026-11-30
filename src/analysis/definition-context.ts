import { posix } from 'path';
import { LineRange } from '../common/diff-ranges';
import { COMMENT, Lang, SKIP, TEST_PATH, definedName, langOf } from './related-context';
import { ScannedFile } from './types';

/** The most definition lines one file's review is shown, across all definitions. */
const MAX_DEFINITION_LINES = 120;
const MAX_DEFINITIONS = 5;
/** Lines of one definition before it's cut short: the signature and the start of the body carry most of it. */
const MAX_LINES_PER_DEFINITION = 30;
/** Changed lines ± this many are already in front of the reviewer (see focused-prompt.ts). */
const SHOWN_AROUND_CHANGE = 8;

/** Calls to these are never worth looking up: built-ins, or names too common to resolve. */
const BUILTINS = new Set([
  // JavaScript / TypeScript
  'require', 'console', 'parseInt', 'parseFloat', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  'Number', 'String', 'Boolean', 'Object', 'Array', 'Promise', 'JSON', 'Math', 'Date', 'Error', 'RegExp', 'Map',
  'Set', 'Symbol', 'BigInt', 'fetch', 'encodeURIComponent', 'decodeURIComponent', 'structuredClone', 'isNaN',
  'typeof', 'await', 'async', 'yield', 'useState', 'useMemo', 'useCallback', 'useRef', 'useContext', 'expect',
  // Python
  'print', 'len', 'str', 'int', 'float', 'bool', 'dict', 'list', 'tuple', 'set', 'range', 'open', 'isinstance',
  'getattr', 'setattr', 'hasattr', 'enumerate', 'zip', 'sorted', 'reversed', 'min', 'max', 'sum', 'any', 'all',
  'type', 'super', 'iter', 'next', 'repr', 'format', 'round', 'abs', 'callable', 'vars', 'object', 'Exception',
  'ValueError', 'TypeError', 'KeyError', 'RuntimeError',
  // Go, Rust, JVM, C#, Ruby, PHP
  'make', 'append', 'panic', 'recover', 'cap', 'copy', 'delete', 'println', 'printf', 'sprintf', 'Some', 'None',
  'Ok', 'Err', 'Box', 'Vec', 'vec', 'format', 'nameof', 'puts', 'raise', 'isset', 'empty', 'array', 'unset',
  'echo', 'sizeof', 'catch', 'switch', 'while', 'for', 'if', 'elif', 'return', 'function', 'not', 'and', 'or',
]);

/** Receivers that mean "this class": a method called on them is defined in the same file. */
const SELF = new Set(['this', 'self', 'cls', 'static', '$this']);

interface Definition {
  name: string;
  path: string;
  /** 0-based line index of the definition (after any decorators or doc comment above it). */
  start: number;
}

/** One call in the changed lines: a bare call, or one qualified by a receiver (`obj.name(`). */
interface Call {
  name: string;
  receiver?: string;
}

const BARE_CALL = /(?<![\w$.])(?:new\s+)?([A-Za-z_$][\w$]*[?!]?)\s*(?:<[^()<>]*>)?\s*\(/g;
const QUALIFIED_CALL = /([A-Za-z_$][\w$]*)\s*(?:\.|::|->)\s*([A-Za-z_$][\w$]*[?!]?)\s*(?:<[^()<>]*>)?\s*\(/g;

/** The line with string contents and trailing comments blanked, so text inside them isn't read as calls. */
function codeOf(line: string, lang: Lang): string {
  // Template literals keep their ${...} expressions: calls in them are code.
  let out = line.replace(/`(?:\\.|[^`])*`/g, (t) => ` ${[...t.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(' ; ')} `);
  // So do Python f-strings and C# $"..." strings, with {...}.
  if (lang === 'py' || lang === 'cs') {
    out = out.replace(/(?:\b[fF][rR]?|\$@?|@\$)(["'])((?:\\.|(?!\1).)*)\1/g, (_t, _q, body: string) =>
      ` ${[...body.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]).join(' ; ')} `,
    );
  }
  out = out.replace(/(["'])(?:\\.|(?!\1).)*\1/g, '""');
  out = out.replace(/\/\/.*$/, '');
  if (lang === 'py' || lang === 'rb' || lang === 'php') out = out.replace(/#.*$/, '');
  return COMMENT.test(out) ? '' : out;
}

/** Functions and methods the changed lines call, in the order they appear. */
export function calledNames(content: string, ranges: LineRange[], lang: Lang): Call[] {
  const lines = content.split('\n');
  const calls: Call[] = [];
  const seen = new Set<string>();
  const add = (c: Call) => {
    const key = `${c.receiver ?? ''}.${c.name}`;
    if (c.name.length < 3 || SKIP.has(c.name) || BUILTINS.has(c.name) || seen.has(key)) return;
    seen.add(key);
    calls.push(c);
  };
  for (const r of ranges) {
    for (let n = r.start; n <= Math.min(r.end, lines.length); n++) {
      const code = codeOf(lines[n - 1] ?? '', lang);
      if (!code.trim()) continue;
      for (const m of code.matchAll(QUALIFIED_CALL)) if (!BUILTINS.has(m[1])) add({ receiver: m[1], name: m[2] });
      for (const m of code.matchAll(BARE_CALL)) add({ name: m[1] });
    }
  }
  return calls;
}

// ---------- imports ----------

/** What a local name refers to: a name exported by a module, or (`name` absent) the whole module. */
interface Imported {
  module: string;
  name?: string;
}

/**
 * The changed file's imports that point inside the repository, by local
 * name. Packages from a registry are skipped: their code isn't in the repo.
 */
export function importsOf(file: ScannedFile, lang: Lang, paths: Set<string>): Map<string, Imported> {
  const out = new Map<string, Imported>();
  const lines = file.content.split('\n');
  const dir = posix.dirname(file.path);

  if (lang === 'js') {
    const resolve = (spec: string) => resolveJs(spec, dir, paths);
    const text = file.content;
    // import d, { a, b as c } from './x'   |   import * as ns from './x'
    for (const m of text.matchAll(/import\s+(?:type\s+)?([^'";]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
      const module = resolve(m[2]);
      if (!module) continue;
      const clause = m[1];
      const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
      if (ns) out.set(ns[1], { module });
      const def = /^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause);
      if (def) out.set(def[1], { module, name: 'default' });
      const named = /\{([^}]*)\}/.exec(clause);
      for (const part of named?.[1].split(',') ?? []) {
        const [orig, local] = part.replace(/^\s*type\s+/, '').split(/\s+as\s+/).map((x) => x.trim());
        if (orig) out.set(local || orig, { module, name: orig });
      }
    }
    // const x = require('./x')   |   const { a, b: c } = require('./x')
    for (const m of text.matchAll(/(?:const|let|var)\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const module = resolve(m[2]);
      if (!module) continue;
      if (!m[1].startsWith('{')) out.set(m[1], { module });
      else
        for (const part of m[1].slice(1, -1).split(',')) {
          const [orig, local] = part.split(':').map((x) => x.trim());
          if (orig) out.set(local || orig, { module, name: orig });
        }
    }
  } else if (lang === 'py') {
    for (const line of lines) {
      // from .mod import a, b as c   |   from pkg.mod import (a, b)
      const from = /^\s*from\s+(\.*[\w.]*)\s+import\s+\(?([^)#]+)\)?/.exec(line);
      if (from) {
        const base = from[1];
        for (const part of from[2].split(',')) {
          const [orig, local] = part.trim().split(/\s+as\s+/).map((x) => x.trim());
          if (!orig || orig === '*') continue;
          // `from pkg import mod` imports a module when pkg/mod.py exists, otherwise a name in pkg.
          const asModule = resolvePy(`${base}${base.endsWith('.') ? '' : '.'}${orig}`, dir, paths);
          if (asModule) out.set(local || orig, { module: asModule });
          else {
            const module = resolvePy(base, dir, paths);
            if (module) out.set(local || orig, { module, name: orig });
          }
        }
        continue;
      }
      // import pkg.mod as m   |   import pkg.mod
      const imp = /^\s*import\s+([\w.]+)(?:\s+as\s+(\w+))?\s*$/.exec(line);
      if (imp) {
        const module = resolvePy(imp[1], dir, paths);
        if (module) out.set(imp[2] ?? imp[1].split('.').pop()!, { module });
      }
    }
  }
  return out;
}

const JS_EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'];

function resolveJs(spec: string, dir: string, paths: Set<string>): string | null {
  let base: string;
  if (spec.startsWith('.')) base = posix.join(dir, spec);
  // The common path aliases; a project with others just gets less context.
  else if (spec.startsWith('@/')) base = `src/${spec.slice(2)}`;
  else if (spec.startsWith('~/')) base = `src/${spec.slice(2)}`;
  else return null;
  // TypeScript ESM imports name the compiled ".js" file.
  const bases = /\.(m|c)?js$/.test(base) ? [base, base.replace(/\.(m|c)?js$/, '')] : [base];
  for (const b of bases) for (const ext of JS_EXTENSIONS) if (paths.has(b + ext)) return b + ext;
  return null;
}

function resolvePy(dotted: string, dir: string, paths: Set<string>): string | null {
  const dots = /^\.*/.exec(dotted)![0].length;
  const rest = dotted.slice(dots).split('.').filter(Boolean).join('/');
  const roots: string[] = [];
  if (dots) {
    let d = dir;
    for (let i = 1; i < dots; i++) d = posix.dirname(d);
    roots.push(d === '.' ? '' : d);
  } else {
    // Absolute imports: from the repo root, or a src/ layout.
    roots.push('', 'src');
  }
  for (const root of roots) {
    const base = posix.join(root, rest);
    for (const candidate of [`${base}.py`, `${base}/__init__.py`]) {
      const p = candidate.replace(/^\.\//, '').replace(/^\//, '');
      if (paths.has(p)) return p;
    }
  }
  return null;
}

// ---------- finding and cutting definitions ----------

/** Where each name is defined across the repository's non-test files: built once per review, shared by every file in it. */
const indexCache = new WeakMap<ScannedFile[], Map<string, Definition[]>>();

function definitionIndex(repoFiles: ScannedFile[]): Map<string, Definition[]> {
  const cached = indexCache.get(repoFiles);
  if (cached) return cached;
  const index = new Map<string, Definition[]>();
  for (const file of repoFiles) {
    const lang = langOf(file.path);
    if (!lang || TEST_PATH.test(file.path)) continue;
    const lines = file.content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 300) continue;
      const name = definedName(lines[i], lang);
      if (!name) continue;
      const list = index.get(name) ?? [];
      list.push({ name, path: file.path, start: i });
      index.set(name, list);
    }
  }
  indexCache.set(repoFiles, index);
  return index;
}

function definitionIn(file: ScannedFile, name: string, lang: Lang): Definition | null {
  const lines = file.content.split('\n');
  if (name === 'default') {
    const i = lines.findIndex((l) => /^\s*export\s+default\s+(?:async\s+)?(?:function|class)\b/.test(l));
    return i >= 0 ? { name, path: file.path, start: i } : null;
  }
  const i = lines.findIndex((l) => l.length <= 300 && definedName(l, lang) === name);
  return i >= 0 ? { name, path: file.path, start: i } : null;
}

/**
 * The definition's lines: any decorators or doc comment just above it, then
 * the body to its end (matching braces, or indentation for Python, or `end`
 * for Ruby), cut at MAX_LINES_PER_DEFINITION.
 */
export function cutDefinition(lines: string[], start: number, lang: Lang): { from: number; to: number; cut: number } {
  let from = start;
  while (from > 0 && start - from < 6 && /^\s*(@|\/\*\*|\*|\/\/\/|#\[)/.test(lines[from - 1])) from--;

  let end = start;
  if (lang === 'py') {
    const indent = /^\s*/.exec(lines[start])![0].length;
    // A multi-line signature runs until the line ending in ":".
    while (end < lines.length - 1 && !/:\s*(#.*)?$/.test(lines[end])) end++;
    while (end + 1 < lines.length) {
      const next = lines[end + 1];
      if (next.trim() && /^\s*/.exec(next)![0].length <= indent) break;
      end++;
    }
    while (end > start && !lines[end].trim()) end--;
  } else if (lang === 'rb') {
    const indent = /^\s*/.exec(lines[start])![0];
    while (end + 1 < lines.length && !new RegExp(`^${indent}end\\b`).test(lines[end])) end++;
  } else {
    let depth = 0;
    let opened = false;
    for (end = start; end < lines.length; end++) {
      const code = lines[end].replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""').replace(/\/\/.*$/, '');
      for (const ch of code) {
        if (ch === '{') {
          depth++;
          opened = true;
        } else if (ch === '}') depth--;
      }
      if (opened && depth <= 0) break;
      // A one-line arrow function or declaration with no body.
      if (!opened && /[;,]\s*$/.test(code)) break;
      if (end - start > 400) break;
    }
    end = Math.min(end, lines.length - 1);
  }
  const to = Math.min(end, from + MAX_LINES_PER_DEFINITION - 1);
  return { from, to, cut: end - to };
}

/**
 * Definitions of what the changed lines call, from outside the code the
 * reviewer already sees: helpers elsewhere in the same file, functions in
 * the files it imports and, for a plain call, a function defined in exactly
 * one place in the repository. With them the review can check what the
 * called code really does (validates, escapes, parameterizes, can return
 * null, throws) instead of guessing. A name that can't be resolved
 * confidently is left out: no context is better than the wrong context.
 */
export function definitionContextFor(changed: ScannedFile, repoFiles: ScannedFile[]): string {
  const lang = langOf(changed.path);
  if (!lang || !changed.changedRanges?.length) return '';
  const calls = calledNames(changed.content, changed.changedRanges, lang);
  if (!calls.length) return '';

  const byPath = new Map(repoFiles.map((f) => [f.path, f]));
  byPath.set(changed.path, changed);
  const paths = new Set(byPath.keys());
  const imports = importsOf(changed, lang, paths);
  const shown = (path: string, line: number) =>
    path === changed.path &&
    changed.changedRanges!.some((r) => line + 1 >= r.start - SHOWN_AROUND_CHANGE && line + 1 <= r.end + SHOWN_AROUND_CHANGE);

  const resolve = (call: Call): Definition | null => {
    // A method on this class, or an imported module's function.
    if (call.receiver) {
      if (SELF.has(call.receiver)) return definitionIn(changed, call.name, lang);
      const imported = imports.get(call.receiver);
      if (imported && !imported.name) {
        const file = byPath.get(imported.module);
        return file ? definitionIn(file, call.name, lang) : null;
      }
      // Go: pkg.Func(), where pkg is the name of a directory in the repo.
      if (lang === 'go' && /^[a-z]\w*$/.test(call.receiver)) {
        const defs = (definitionIndex(repoFiles).get(call.name) ?? []).filter(
          (d) => posix.basename(posix.dirname(d.path)) === call.receiver,
        );
        return defs.length === 1 ? defs[0] : null;
      }
      // An object of unknown type: a method name alone can't be resolved safely.
      return null;
    }
    const here = definitionIn(changed, call.name, lang);
    if (here) return here;
    const imported = imports.get(call.name);
    if (imported?.name) {
      const file = byPath.get(imported.module);
      return file ? definitionIn(file, imported.name, lang) : null;
    }
    // Only when exactly one non-test file of this language defines it.
    const defs = (definitionIndex(repoFiles).get(call.name) ?? []).filter(
      (d) => d.path !== changed.path && langOf(d.path) === lang,
    );
    return defs.length === 1 ? defs[0] : null;
  };

  const sections: string[] = [];
  const included = new Set<string>();
  let budget = MAX_DEFINITION_LINES;
  for (const call of calls) {
    if (sections.length >= MAX_DEFINITIONS || budget <= 0) break;
    const def = resolve(call);
    if (!def || shown(def.path, def.start)) continue;
    const key = `${def.path}:${def.start}`;
    if (included.has(key)) continue;
    const file = byPath.get(def.path);
    if (!file) continue;
    const lines = file.content.split('\n');
    const { from, to, cut } = cutDefinition(lines, def.start, langOf(def.path) ?? lang);
    const take = Math.min(to - from + 1, budget);
    if (take < 3) break;
    const width = String(from + take).length;
    const body = lines
      .slice(from, from + take)
      .map((l, i) => `${String(from + i + 1).padStart(width)} | ${l}`)
      .join('\n');
    const more = cut + (to - from + 1 - take);
    const where = def.path === changed.path ? 'this file' : def.path;
    sections.push(
      `\`${call.receiver && !SELF.has(call.receiver) ? `${call.receiver}.` : ''}${call.name}\` (${where}, line ${def.start + 1}):\n\`\`\`\n${body}${more > 0 ? `\n… ${more} more line${more === 1 ? '' : 's'}` : ''}\n\`\`\``,
    );
    included.add(key);
    budget -= take;
  }
  return sections.length
    ? `Definitions of functions the changed lines call, from code not shown above (elsewhere in this file, or the files it imports). Check what they actually do (validate, escape, parameterize, return null, throw) before reporting a problem that depends on them:\n\n${sections.join('\n\n')}`
    : '';
}
