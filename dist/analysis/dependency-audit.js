"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.auditDependencies = auditDependencies;
exports.touchesDependencyFiles = touchesDependencyFiles;
exports.packagesAddedByChange = packagesAddedByChange;
exports.auditChangedDependencies = auditChangedDependencies;
const child_process_1 = require("child_process");
const promises_1 = require("fs/promises");
const os_1 = require("os");
const path = require("path");
const pLimit = require("p-limit");
const diff_ranges_1 = require("../common/diff-ranges");
async function auditDependencies(files) {
    const [npm, python] = await Promise.all([auditNpmDependencies(files), auditPythonDependencies(files)]);
    return [...npm, ...python].slice(0, 50);
}
async function auditNpmDependencies(files) {
    const packageJson = files.find((f) => f.path === 'package.json');
    const lockfile = files.find((f) => f.path === 'package-lock.json');
    if (!packageJson || !lockfile)
        return [];
    const dir = await (0, promises_1.mkdtemp)(path.join((0, os_1.tmpdir)(), 'npm-audit-'));
    try {
        await (0, promises_1.writeFile)(path.join(dir, 'package.json'), packageJson.content, 'utf8');
        await (0, promises_1.writeFile)(path.join(dir, 'package-lock.json'), lockfile.content, 'utf8');
        const stdout = await new Promise((resolve) => {
            (0, child_process_1.execFile)('npm', ['audit', '--json', '--package-lock-only'], { cwd: dir, timeout: 20_000, maxBuffer: 10 * 1024 * 1024 }, (_err, out) => resolve(out || '{}'));
        });
        const parsed = JSON.parse(stdout);
        const vulnerabilities = parsed.vulnerabilities || {};
        const findings = [];
        for (const [pkgName, info] of Object.entries(vulnerabilities)) {
            const via = Array.isArray(info.via) ? info.via.filter((v) => typeof v === 'object') : [];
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
    }
    catch {
        return [];
    }
    finally {
        await (0, promises_1.rm)(dir, { recursive: true, force: true }).catch(() => { });
    }
}
const OSV_API = 'https://api.osv.dev/v1';
const REQUIREMENTS_LINE = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*==\s*([A-Za-z0-9._+!-]+)/;
async function fetchWithTimeout(url, init, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    }
    finally {
        clearTimeout(timer);
    }
}
async function auditPythonDependencies(files) {
    const requirements = files.find((f) => f.path === 'requirements.txt' || f.path.endsWith('/requirements.txt'));
    if (!requirements)
        return [];
    const packages = [];
    for (const rawLine of requirements.content.split('\n')) {
        const line = rawLine.split('#')[0].trim();
        if (!line || line.startsWith('-'))
            continue;
        const match = REQUIREMENTS_LINE.exec(line);
        if (match)
            packages.push({ name: match[1], version: match[2] });
    }
    if (packages.length === 0)
        return [];
    return queryOsv(packages.map((p) => ({ ...p, ecosystem: 'PyPI' })));
}
function osvSeverity(detail) {
    const label = String(detail?.database_specific?.severity ?? '').toLowerCase();
    return label === 'moderate' ? 'medium' : label || 'unknown';
}
async function queryOsv(packages) {
    const capped = packages.slice(0, 50);
    if (capped.length === 0)
        return [];
    let batchResults;
    try {
        const res = await fetchWithTimeout(`${OSV_API}/querybatch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                queries: capped.map((p) => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version })),
            }),
        }, 10_000);
        if (!res.ok)
            return [];
        batchResults = await res.json();
    }
    catch {
        return [];
    }
    const idToPackages = new Map();
    for (let i = 0; i < capped.length; i++) {
        for (const v of batchResults?.results?.[i]?.vulns || []) {
            if (!idToPackages.has(v.id))
                idToPackages.set(v.id, new Set());
            idToPackages.get(v.id).add(i);
        }
    }
    const ids = [...idToPackages.keys()].slice(0, 40);
    if (ids.length === 0)
        return [];
    const limit = pLimit(5);
    const details = await Promise.all(ids.map((id) => limit(async () => {
        try {
            const res = await fetchWithTimeout(`${OSV_API}/vulns/${id}`, {}, 10_000);
            return res.ok ? await res.json() : null;
        }
        catch {
            return null;
        }
    })));
    const findings = [];
    for (const detail of details) {
        if (!detail)
            continue;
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
function touchesDependencyFiles(files) {
    return files.some((f) => DEPENDENCY_FILE.test(f.path));
}
const NPM_LOCK_ENTRY = /^\s*"((?:[^"]*\/)?node_modules\/((?:@[^/"]+\/)?[^/"]+))":\s*\{/;
const JSON_VERSION = /^\s*"version":\s*"([^"]+)"/;
const DEPS_BLOCK = /^\s*"(dependencies|devDependencies|optionalDependencies)":\s*\{/;
const PKG_JSON_DEP = /^\s*"((?:@[^/"]+\/)?[^/"]+)":\s*"(\d+\.\d+\.\d+[^"]*)"/;
const GO_REQUIRE = /^\s*(?:require\s+)?([a-zA-Z0-9.-]+\.[a-z]{2,}\/[^\s]+)\s+(v\d+\.\d+\.\d+[^\s]*)/;
function packagesAddedByChange(files) {
    const out = new Map();
    const add = (p) => out.set(`${p.ecosystem}:${p.name}@${p.version}`, p);
    for (const f of files) {
        if (!DEPENDENCY_FILE.test(f.path) || (!f.addedLines && !f.changedRanges))
            continue;
        const added = f.addedLines ? new Set(f.addedLines) : null;
        const isAdded = (n) => (added ? added.has(n) : (0, diff_ranges_1.overlapsAny)(n, n, f.changedRanges));
        const lines = f.content.split('\n');
        const name = f.path.split('/').pop();
        if (name === 'package-lock.json') {
            let entry = null;
            lines.forEach((line, i) => {
                const e = NPM_LOCK_ENTRY.exec(line);
                if (e)
                    return void (entry = e[2]);
                const v = JSON_VERSION.exec(line);
                if (v && entry && isAdded(i + 1))
                    add({ name: entry, version: v[1], ecosystem: 'npm' });
            });
        }
        else if (name === 'package.json') {
            let inDeps = false;
            lines.forEach((line, i) => {
                if (DEPS_BLOCK.test(line))
                    return void (inDeps = true);
                if (inDeps && /^\s*\}/.test(line))
                    return void (inDeps = false);
                const d = inDeps && isAdded(i + 1) ? PKG_JSON_DEP.exec(line) : null;
                if (d)
                    add({ name: d[1], version: d[2], ecosystem: 'npm' });
            });
        }
        else if (name === 'go.mod') {
            lines.forEach((line, i) => {
                const g = isAdded(i + 1) ? GO_REQUIRE.exec(line) : null;
                if (g)
                    add({ name: g[1], version: g[2].replace(/\+incompatible$/, ''), ecosystem: 'Go' });
            });
        }
        else {
            lines.forEach((line, i) => {
                const r = isAdded(i + 1) ? REQUIREMENTS_LINE.exec(line.split('#')[0].trim()) : null;
                if (r)
                    add({ name: r[1], version: r[2], ecosystem: 'PyPI' });
            });
        }
    }
    return [...out.values()];
}
async function auditChangedDependencies(files) {
    if (!touchesDependencyFiles(files))
        return null;
    return queryOsv(packagesAddedByChange(files));
}
//# sourceMappingURL=dependency-audit.js.map