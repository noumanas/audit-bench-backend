import { LineRange, overlapsAny } from '../../common/diff-ranges';
import { RouteEntry, matchRoute } from './route-table';
import { SourceFile, extractRoutes } from './route-extractors';

/**
 * The finding → code mapper: the differentiator. It turns a confirmed exploit
 * ("POST /api/orders/42 is injectable") into "this line, in this file, changed
 * by this PR." A scanner result alone says a URL is vulnerable; this says who
 * wrote the vulnerable handler and whether this pull request introduced it.
 */

/** The minimum a finding needs for mapping — satisfied by ToolFinding/ConfirmedFinding. */
export interface MappableFinding {
  url?: string;
  method?: string;
}

/** A file the PR/MR changed, with the line ranges it touched (new-file numbering). */
export interface ChangedFile {
  path: string;
  ranges: LineRange[];
}

export type MapConfidence =
  | 'exact' // matched a route → handler file + line
  | 'none'; // no route matched the URL

export interface MappedFinding<T extends MappableFinding = MappableFinding> {
  finding: T;
  route: RouteEntry | null;
  confidence: MapConfidence;
  /** The PR/MR changed the handler's file. */
  inChangedFile: boolean;
  /** The PR/MR changed the handler's own line(s) — strongest "this PR caused it" signal. */
  introducedByPr: boolean;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Maps each finding to its handler via the route table built from `files`.
 * When `changed` is given (the PR/MR's changed files), it also says whether the
 * handler sits in changed code — so the review can lead with the findings this
 * PR actually introduced. `files` is the repo snapshot at the scanned commit.
 */
export function mapFindings<T extends MappableFinding>(
  findings: T[],
  files: SourceFile[],
  changed?: ChangedFile[],
): MappedFinding<T>[] {
  const routes = extractRoutes(files);
  const changedByPath = new Map((changed ?? []).map((c) => [normalizePath(c.path), c.ranges]));

  return findings.map((finding) => {
    const route = finding.url ? matchRoute(routes, finding.method, finding.url) : null;
    if (!route) {
      return { finding, route: null, confidence: 'none', inChangedFile: false, introducedByPr: false };
    }
    const ranges = changedByPath.get(normalizePath(route.file));
    const inChangedFile = ranges !== undefined;
    // Compare the whole handler region, not just the registration/decorator line,
    // so a change deeper in an existing handler still counts. overlapsAny returns
    // true for empty ranges, so guard on inChangedFile first.
    const introducedByPr = inChangedFile && overlapsAny(route.line, route.lineEnd ?? route.line, ranges);
    return { finding, route, confidence: 'exact', inChangedFile, introducedByPr };
  });
}

/** A one-line, human-readable location for a mapped finding — for the PR comment. */
export function describeLocation(mapped: MappedFinding): string {
  if (!mapped.route) return 'No matching route found (reported against the live app only).';
  const { file, line, pattern, method } = mapped.route;
  const where = `${file}:${line} (${method} ${pattern})`;
  if (mapped.introducedByPr) return `${where} — changed in this PR`;
  if (mapped.inChangedFile) return `${where} — this PR touches the file`;
  return where;
}
