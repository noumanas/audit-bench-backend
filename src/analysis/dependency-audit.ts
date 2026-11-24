import { execFile } from 'child_process';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';
import pLimit = require('p-limit');
import { ScannedFile } from './types';
import { overlapsAny } from '../common/diff-ranges';

export interface DependencyVulnerability {
  package: string;
  severity: string;
  title: string;
  url: string;
  range: string;
}

export async function auditDependencies(files: ScannedFile[]): Promise<DependencyVulnerability[]> {
  const [npm, python] = await Promise.all([auditNpmDependencies(files), auditPythonDependencies(files)]);
  return [...npm, ...python].slice(0, 50);
}

/**
 * Free — runs `npm audit` against the repo's own lockfile, no LLM involved.
 * Requires a package-lock.json in the scan (npm audit needs a resolved
 * dependency tree); a package.json with no lockfile is skipped rather than
 * running `npm install`, which would need network access and could be slow
 * or unreliable inside a scan request.
 */
async function auditNpmDependencies(files: ScannedFile[]): Promise<DependencyVulnerability[]> {
  const packageJson = files.find((f) => f.path === 'package.json');
  const lockfile = files.find((f) => f.path === 'package-lock.json');
  if (!packageJson || !lockfile) return [];

  const dir = await mkdtemp(path.join(tmpdir(), 'npm-audit-'));

  try {
    await writeFile(path.join(dir, 'package.json'), packageJson.content, 'utf8');
    await writeFile(path.join(dir, 'package-lock.json'), lockfile.content, 'utf8');

    const stdout = await new Promise<string>((resolve) => {
      execFile(
        'npm',
        ['audit', '--json', '--package-lock-only'],
        { cwd: dir, timeout: 20_000, maxBuffer: 10 * 1024 * 1024 },
        (_err, out) => resolve(out || '{}'), // npm audit exits non-zero when it finds vulnerabilities — that's not a failure here
      );
    });

    const parsed = JSON.parse(stdout);
    const vulnerabilities = parsed.vulnerabilities || {};

    const findings: DependencyVulnerability[] = [];
    for (const [pkgName, info] of Object.entries<any>(vulnerabilities)) {
      const via = Array.isArray(info.via) ? info.via.filter((v: any) => typeof v === 'object') : [];
      for (const v of via.slice(0, 3)) {
        findings.push({
          package: pkgName,
          severity: v.severity || info.severity || 'unknown',
          title: v.title || `Vulnerable dependency: ${pkgName}`,
          url: v.url || '',
          range: v.range || info.range || '',
        });
      }
    }
    return findings.slice(0, 50);
  } catch {
    return [];
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const OSV_API = 'https://api.osv.dev/v1';
const REQUIREMENTS_LINE = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*==\s*([A-Za-z0-9._+!-]+)/;

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Free — batches every `==`-pinned requirements.txt entry against OSV.dev's
 * public vulnerability database. No local Python/pip-audit install needed,
 * which keeps the node:20-alpine Docker image untouched. Loose (unpinned)
 * requirements are skipped since OSV needs a specific version to match
 * against.
 */
async function auditPythonDependencies(files: ScannedFile[]): Promise<DependencyVulnerability[]> {
  const requirements = files.find((f) => f.path === 'requirements.txt' || f.path.endsWith('/requirements.txt'));
  if (!requirements) return [];

  const packages: { name: string; version: string }[] = [];
  for (const rawLine of requirements.content.split('\n')) {
    const line = rawLine.split('#')[0].trim();
    if (!line || line.startsWith('-')) continue;
    const match = REQUIREMENTS_LINE.exec(line);
    if (match) packages.push({ name: match[1], version: match[2] });
  }
  if (packages.length === 0) return [];

  return queryOsv(packages.map((p) => ({ ...p, ecosystem: 'PyPI' })));
}


export interface PinnedPackage {
  name: string;
  version: string;
  /** OSV ecosystem name: "npm", "PyPI", "Go". */
  ecosystem: string;
}

/** OSV labels (GHSA-style) to the severities the rest of the app uses. */
function osvSeverity(detail: any): string {
  const label = String(detail?.database_specific?.severity ?? '').toLowerCase();
  return label === 'moderate' ? 'medium' : label || 'unknown';
}

/**
 * Free: batches exact package versions against OSV.dev's public
 * vulnerability database, then fetches each distinct advisory's summary.
 * Any network failure returns what it has (or nothing): a dependency check
 * must never fail a review.
 */
async function queryOsv(packages: PinnedPackage[]): Promise<DependencyVulnerability[]> {
  const capped = packages.slice(0, 50);
  if (capped.length === 0) return [];

  let batchResults: any;
  try {
    const res = await fetchWithTimeout(
      `${OSV_API}/querybatch`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          queries: capped.map((p) => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version })),
        }),
      },
      10_000,
    );
    if (!res.ok) return [];
    batchResults = await res.json();
  } catch {
    return [];
  }

  // Map each vuln id back to the package(s) it came from, deduped, capped
  // before the (more expensive) per-vuln detail fetch.
  const idToPackages = new Map<string, Set<number>>();
  for (let i = 0; i < capped.length; i++) {
    for (const v of batchResults?.results?.[i]?.vulns || []) {
      if (!idToPackages.has(v.id)) idToPackages.set(v.id, new Set());
      idToPackages.get(v.id)!.add(i);
    }
  }
  const ids = [...idToPackages.keys()].slice(0, 40);
  if (ids.length === 0) return [];

  const limit = pLimit(5);
  const details = await Promise.all(
    ids.map((id) =>
      limit(async () => {
        try {
          const res = await fetchWithTimeout(`${OSV_API}/vulns/${id}`, {}, 10_000);
          return res.ok ? await res.json() : null;
        } catch {
          return null;
        }
      }),
    ),
  );

  const findings: DependencyVulnerability[] = [];
  for (const detail of details) {
    if (!detail) continue;
    for (const i of idToPackages.get(detail.id) ?? []) {
      const pkg = capped[i];
      findings.push({
        package: pkg.name,
        severity: osvSeverity(detail),
        title: detail.summary || `Vulnerable dependency: ${pkg.name}`,
        url: `https://osv.dev/vulnerability/${detail.id}`,
        range: pkg.version,
      });
    }
  }
  return findings.slice(0, 50);
}

const DEPENDENCY_FILE = /(^|\/)(package-lock\.json|package\.json|requirements[^/]*\.txt|go\.mod)$/;

/** Whether a PR/MR touched a file that declares or pins dependencies. */
export function touchesDependencyFiles(files: ScannedFile[]): boolean {
  return files.some((f) => DEPENDENCY_FILE.test(f.path));
}

const NPM_LOCK_ENTRY = /^\s*"((?:[^"]*\/)?node_modules\/((?:@[^/"]+\/)?[^/"]+))":\s*\{/;
const JSON_VERSION = /^\s*"version":\s*"([^"]+)"/;
const DEPS_BLOCK = /^\s*"(dependencies|devDependencies|optionalDependencies)":\s*\{/;
const PKG_JSON_DEP = /^\s*"((?:@[^/"]+\/)?[^/"]+)":\s*"(\d+\.\d+\.\d+[^"]*)"/;
const GO_REQUIRE = /^\s*(?:require\s+)?([a-zA-Z0-9.-]+\.[a-z]{2,}\/[^\s]+)\s+(v\d+\.\d+\.\d+[^\s]*)/;

/**
 * Package versions a PR/MR adds or upgrades: read from the lines it added to
 * package-lock.json (v2/v3), package.json (exact pins only: a range like
 * ^1.2.0 doesn't say which version installs), requirements*.txt (== pins)
 * and go.mod. Lines that were already there are left alone: they aren't this
 * change's to fix.
 */
export function packagesAddedByChange(files: ScannedFile[]): PinnedPackage[] {
  const out = new Map<string, PinnedPackage>();
  const add = (p: PinnedPackage) => out.set(`${p.ecosystem}:${p.name}@${p.version}`, p);

  for (const f of files) {
    if (!DEPENDENCY_FILE.test(f.path) || (!f.addedLines && !f.changedRanges)) continue;
    const added = f.addedLines ? new Set(f.addedLines) : null;
    const isAdded = (n: number) => (added ? added.has(n) : overlapsAny(n, n, f.changedRanges));
    const lines = f.content.split('\n');
    const name = f.path.split('/').pop()!;

    if (name === 'package-lock.json') {
      let entry: string | null = null;
      lines.forEach((line, i) => {
        const e = NPM_LOCK_ENTRY.exec(line);
        if (e) return void (entry = e[2]);
        const v = JSON_VERSION.exec(line);
        if (v && entry && isAdded(i + 1)) add({ name: entry, version: v[1], ecosystem: 'npm' });
      });
    } else if (name === 'package.json') {
      let inDeps = false;
      lines.forEach((line, i) => {
        if (DEPS_BLOCK.test(line)) return void (inDeps = true);
        if (inDeps && /^\s*\}/.test(line)) return void (inDeps = false);
        const d = inDeps && isAdded(i + 1) ? PKG_JSON_DEP.exec(line) : null;
        if (d) add({ name: d[1], version: d[2], ecosystem: 'npm' });
      });
    } else if (name === 'go.mod') {
      lines.forEach((line, i) => {
        const g = isAdded(i + 1) ? GO_REQUIRE.exec(line) : null;
        if (g) add({ name: g[1], version: g[2].replace(/\+incompatible$/, ''), ecosystem: 'Go' });
      });
    } else {
      lines.forEach((line, i) => {
        const r = isAdded(i + 1) ? REQUIREMENTS_LINE.exec(line.split('#')[0].trim()) : null;
        if (r) add({ name: r[1], version: r[2], ecosystem: 'PyPI' });
      });
    }
  }
  return [...out.values()];
}

/**
 * For a PR/MR review: known vulnerabilities in the dependency versions this
 * change adds or upgrades. null when it touched no dependency file, so the
 * review can leave the check out instead of showing an empty pass.
 */
export async function auditChangedDependencies(files: ScannedFile[]): Promise<DependencyVulnerability[] | null> {
  if (!touchesDependencyFiles(files)) return null;
  return queryOsv(packagesAddedByChange(files));
}
