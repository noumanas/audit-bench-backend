/**
 * A route table and a matcher that turns a concrete request (method + URL,
 * e.g. the URL a scanner exploited) into the route that served it. This is the
 * first half of the finding → code mapper: once we know the route, we know its
 * handler file and line (see route-extractors), and from there the PR lines
 * (see finding-mapper).
 */

export type RouteFramework = 'express' | 'nest' | 'next';

export interface RouteEntry {
  /** Upper-case HTTP method, or 'ANY' for a catch-all (Express `.all`, Nest `@All`). */
  method: string;
  /** Normalized path pattern with `:param` placeholders and `*` for a catch-all. */
  pattern: string;
  /** Repo-relative, forward-slash path of the file that registers the route. */
  file: string;
  /** 1-based line of the registration/handler. */
  line: number;
  /** Last line of the handler's region (best effort), so a PR edit inside the body still counts. */
  lineEnd?: number;
  framework: RouteFramework;
  /** Handler name where we can tell, e.g. a Nest controller method. */
  handler?: string;
}

/** Path → segments, treating "/" as no segments and ignoring a trailing slash. */
export function splitPath(path: string): string[] {
  return path.replace(/\/+$/, '').split('/').filter((s) => s.length > 0);
}

/** The pathname of a full URL or a bare path; query and hash dropped. */
export function pathnameOf(urlOrPath: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(urlOrPath)) {
    try {
      return new URL(urlOrPath).pathname;
    } catch {
      return urlOrPath;
    }
  }
  const noQuery = urlOrPath.split(/[?#]/)[0];
  return noQuery.startsWith('/') ? noQuery : `/${noQuery}`;
}

/**
 * Specificity score for a pattern against a concrete path, or null if it
 * doesn't match. Static segments beat params beat a catch-all, so the most
 * specific route wins when several match.
 */
export function matchScore(pattern: string, path: string): number | null {
  const pat = splitPath(pattern);
  const seg = splitPath(path);
  let score = 0;
  let i = 0;
  for (; i < pat.length; i++) {
    const p = pat[i];
    if (p === '*') return score; // catch-all consumes the rest, lowest specificity
    if (i >= seg.length) return null; // pattern longer than the path
    if (p.startsWith(':')) score += 1;
    else if (p === seg[i]) score += 3;
    else return null;
  }
  return i === seg.length ? score : null; // leftover path with no catch-all → no match
}

/** The route that best serves `method` + `url`, or null if none matches. */
export function matchRoute(routes: RouteEntry[], method: string | undefined, url: string): RouteEntry | null {
  const wanted = method?.toUpperCase();
  const path = pathnameOf(url);
  let best: RouteEntry | null = null;
  let bestScore = -1;
  for (const route of routes) {
    if (wanted && route.method !== 'ANY' && route.method !== wanted) continue;
    const score = matchScore(route.pattern, path);
    if (score === null) continue;
    // Tie-break toward a method-specific route over a catch-all ANY.
    const adjusted = route.method === 'ANY' ? score - 0.5 : score;
    if (adjusted > bestScore) {
      best = route;
      bestScore = adjusted;
    }
  }
  return best;
}
