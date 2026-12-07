import { RouteEntry, RouteFramework } from './route-table';

/**
 * Builds a route table from source files, so a scanned URL can be traced to
 * the handler that served it. Three framework extractors, chosen per file:
 * Next.js (by file path), then Nest (by @Controller decorators), then Express
 * (by app/router method calls). Lightweight parsing, not a full AST: good
 * enough to locate a handler, and honest about the cases it misses (dynamic
 * routes, routers mounted under a prefix, middleware) — callers fall back to
 * "file, not exact line" when a match is uncertain.
 */

export interface SourceFile {
  /** Repo-relative, forward-slash path. */
  path: string;
  content: string;
}

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];

/** Receivers that are HTTP clients, not Express apps/routers — their `.get()` is not a route. */
const HTTP_CLIENT_RECEIVERS = new Set([
  'axios', 'fetch', 'http', 'https', 'got', 'ky', 'superagent', 'needle', 'phin', 'undici', 'request', 'client', 'instance',
]);

/** Count the lines a file has, so a last route's region can extend to the end. */
function lineCount(content: string): number {
  let n = 1;
  for (const ch of content) if (ch === '\n') n++;
  return n;
}

function lineOf(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i++) {
    if (content[i] === '\n') line++;
  }
  return line;
}

function joinPattern(...parts: string[]): string {
  const joined = parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join('/')
    .replace(/\/{2,}/g, '/');
  const withSlash = joined.startsWith('/') ? joined : `/${joined}`;
  return withSlash.length > 1 ? withSlash.replace(/\/$/, '') : withSlash;
}

/** Express / Koa-style `app.get('/x', ...)`, `router.post('/y', ...)`. */
export function extractExpressRoutes(file: SourceFile): RouteEntry[] {
  const routes: RouteEntry[] = [];
  const re = /\b([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|options|head|all)\s*\(\s*(['"`])([^'"`]+)\3/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(file.content))) {
    const receiver = m[1];
    const path = m[4];
    // Route paths start with "/"; this skips absolute HTTP-client calls (axios.get('https://…')).
    if (!path.startsWith('/')) continue;
    // And skip relative client calls (axios.get('/api/x')) by rejecting known client receivers,
    // so a finding maps to the server handler, not a client call that happens to share the path.
    if (HTTP_CLIENT_RECEIVERS.has(receiver)) continue;
    const verb = m[2].toLowerCase();
    routes.push({
      method: verb === 'all' ? 'ANY' : verb.toUpperCase(),
      pattern: normalizeExpressPattern(path),
      file: file.path,
      line: lineOf(file.content, m.index),
      framework: 'express',
    });
  }
  return routes;
}

/** NestJS: a class `@Controller('prefix')` plus method decorators `@Get('sub')`. */
export function extractNestRoutes(file: SourceFile): RouteEntry[] {
  // Each @Controller and its prefix, in file order — a file may hold several.
  const controllers: { index: number; prefix: string }[] = [];
  const cre = /@Controller\s*\(\s*(?:['"`]([^'"`]*)['"`])?/g;
  let cm: RegExpExecArray | null;
  while ((cm = cre.exec(file.content))) controllers.push({ index: cm.index, prefix: cm[1] ?? '' });
  if (controllers.length === 0) return [];

  // The prefix of the controller a method belongs to = the last @Controller before it.
  const prefixFor = (methodIndex: number): string => {
    let prefix = '';
    for (const c of controllers) {
      if (c.index < methodIndex) prefix = c.prefix;
      else break;
    }
    return prefix;
  };

  const routes: RouteEntry[] = [];
  const re = /@(Get|Post|Put|Patch|Delete|Options|Head|All)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(file.content))) {
    const verb = m[1].toUpperCase();
    const sub = m[2] ?? '';
    const prefix = prefixFor(m.index);
    // The handler method name usually follows the decorator.
    const after = file.content.slice(m.index, m.index + 400);
    const handler = /\b([A-Za-z_$][\w$]*)\s*\(/.exec(after.replace(/@\w+\s*\([^)]*\)/g, ''))?.[1];
    routes.push({
      method: verb === 'ALL' ? 'ANY' : verb,
      pattern: normalizeExpressPattern(joinPattern(prefix, sub)),
      file: file.path,
      line: lineOf(file.content, m.index),
      framework: 'nest',
      handler,
    });
  }
  return routes;
}

/** Next.js routes from the file path: app-router route.ts/page, and pages/api. */
export function extractNextRoutes(file: SourceFile): RouteEntry[] {
  const norm = file.path.replace(/\\/g, '/');
  // The folder portion is optional, so a root app/route.ts or app/page.tsx maps to "/".
  const appMatch = /(?:^|\/)app\/(?:(.*)\/)?(route|page)\.(t|j)sx?$/.exec(norm);
  if (appMatch) {
    const pattern = nextPatternFromSegments((appMatch[1] ?? '').split('/'));
    if (appMatch[2] === 'route') {
      // One entry per exported HTTP method handler.
      const entries: RouteEntry[] = [];
      for (const method of HTTP_METHODS) {
        const re = new RegExp(`export\\s+(?:async\\s+)?(?:function\\s+${method}\\b|const\\s+${method}\\b)`);
        const m = re.exec(file.content);
        if (m) entries.push({ method, pattern, file: file.path, line: lineOf(file.content, m.index), framework: 'next' });
      }
      return entries.length ? entries : [{ method: 'ANY', pattern, file: file.path, line: 1, framework: 'next' }];
    }
    return [{ method: 'GET', pattern, file: file.path, line: 1, framework: 'next' }]; // a page
  }

  const pages = /(?:^|\/)pages\/(.*)\.(t|j)sx?$/.exec(norm);
  if (pages) {
    const segs = pages[1].split('/').filter((s) => s !== 'index');
    if (segs.some((s) => s.startsWith('_'))) return []; // _app, _document, _error — not routes
    const isApi = segs[0] === 'api';
    return [
      { method: isApi ? 'ANY' : 'GET', pattern: nextPatternFromSegments(segs), file: file.path, line: 1, framework: 'next' },
    ];
  }
  return [];
}

/** All routes across a set of files, framework chosen per file. */
export function extractRoutes(files: SourceFile[]): RouteEntry[] {
  const routes: RouteEntry[] = [];
  for (const file of files) {
    if (!/\.(t|j)sx?$/.test(file.path)) continue;
    const next = extractNextRoutes(file);
    if (next.length) {
      routes.push(...next);
      continue;
    }
    const inFile = [...extractNestRoutes(file), ...extractExpressRoutes(file)];
    withHandlerRanges(inFile, lineCount(file.content));
    routes.push(...inFile);
  }
  return routes;
}

/**
 * Estimate each route's handler region: from its registration line to just
 * before the next route in the file (or end of file). A PR that changes code
 * inside an existing handler — not just its decorator line — then counts as
 * "introduced by this PR".
 */
function withHandlerRanges(routes: RouteEntry[], lastLine: number): void {
  const sorted = [...routes].sort((a, b) => a.line - b.line);
  for (let i = 0; i < sorted.length; i++) {
    sorted[i].lineEnd = (sorted[i + 1]?.line ?? lastLine + 1) - 1;
    if (sorted[i].lineEnd! < sorted[i].line) sorted[i].lineEnd = sorted[i].line;
  }
}

/** Express path params/catch-alls → the matcher's `:param` / `*` form. */
function normalizeExpressPattern(pattern: string): string {
  return pattern
    .replace(/\(\?:.*?\)/g, '') // drop inline regex groups
    .replace(/\*/g, '*')
    .replace(/:[A-Za-z0-9_]+\??/g, (s) => s.replace('?', '')); // keep :param, drop optional marker
}

/** Next.js folder segments → a `:param` / `*` pattern; route groups and slots dropped. */
function nextPatternFromSegments(segments: string[]): string {
  const parts: string[] = [];
  for (const raw of segments) {
    const seg = raw.trim();
    if (!seg) continue;
    if (/^\(.*\)$/.test(seg)) continue; // (group) — doesn't affect the URL
    if (seg.startsWith('@')) continue; // @slot parallel route
    // [...slug] and optional [[...slug]] catch-alls both map to "*".
    if (/^\[\[\.\.\.[^\]]+\]\]$/.test(seg) || /^\[\.\.\.[^\]]+\]$/.test(seg)) {
      parts.push('*');
      continue;
    }
    const dyn = /^\[([^\].]+)\]$/.exec(seg); // [id] → :id
    parts.push(dyn ? `:${dyn[1]}` : seg);
  }
  return joinPattern(...parts);
}
