import { execFile } from 'child_process';
import { Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import { assertUrlInScope } from '../target-guard';
import { AttackContext, AttackTool, ToolFinding, ToolResult } from '../tool-belt';

/**
 * Drives Nuclei (github.com/projectdiscovery/nuclei) in a throwaway container
 * against the pinned target. The model can narrow the run by tags, severities
 * and extra in-scope paths — it never passes a host or URL; the target comes
 * from the context. The container is pinned to the vetted IP with `--add-host`,
 * so even Nuclei's own DNS lookups can't be rebound to an internal address.
 *
 * Dark by default: it refuses to run unless DYNAMIC_SCAN_ENABLED=true, so the
 * feature can't touch the network until it's deliberately switched on.
 */

const argsSchema = z.object({
  /** Nuclei template tags to include, e.g. ["sqli","xss","exposure"]. Empty = Nuclei's default set. */
  tags: z.array(z.string().regex(/^[a-z0-9_-]{1,40}$/i)).max(20).optional().default([]),
  /** Severities to include. */
  severities: z.array(z.enum(['info', 'low', 'medium', 'high', 'critical'])).max(5).optional().default([]),
  /** Extra path prefixes to scan, each still checked against the target's allowlist. */
  paths: z.array(z.string().max(512)).max(20).optional().default([]),
});

type NucleiArgs = z.infer<typeof argsSchema>;

/** Runs `docker` with the given argv; injectable so tests never spawn a process. */
export type DockerRunner = (argv: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;

const defaultDockerRunner: DockerRunner = (argv, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile('docker', argv, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      // Nuclei exits non-zero in some no-match/benign cases; surface output and let the parser decide.
      if (err && !stdout) return reject(err);
      resolve({ stdout, stderr });
    });
  });

const SEVERITIES = new Set(['info', 'low', 'medium', 'high', 'critical']);

@Injectable()
export class NucleiTool implements AttackTool<NucleiArgs> {
  readonly name = 'nuclei';
  readonly description =
    'Template-based scanner for known vulnerabilities, misconfigurations and exposures. Narrow it with tags (e.g. sqli, xss, exposure, cve), severities, and in-scope paths. Good first pass and good for confirming a suspected class of issue.';
  readonly argsSchema = argsSchema;

  // @Optional so Nest doesn't try to inject the function-typed runner; the
  // default is used in production, and tests pass a mock runner directly.
  constructor(@Optional() private readonly runDocker: DockerRunner = defaultDockerRunner) {}

  async run(args: NucleiArgs, ctx: AttackContext): Promise<ToolResult> {
    if (process.env.DYNAMIC_SCAN_ENABLED !== 'true') {
      throw new Error('Dynamic scanning is disabled (set DYNAMIC_SCAN_ENABLED=true to enable).');
    }
    ctx.budget.assertTime();
    if (await ctx.killSwitch.aborted()) throw new Error('Scan aborted before Nuclei ran');

    // Build the in-scope URL list: the target's allowed paths plus any the model added, each vetted.
    const paths = args.paths.length ? args.paths : ctx.target.allowlistPaths;
    const urls: string[] = [];
    for (const path of paths) {
      const url = new URL(path.startsWith('/') ? path : `/${path}`, ctx.target.baseUrl).toString();
      assertUrlInScope(ctx.target, url); // throws TargetScopeError if out of scope
      urls.push(url);
    }

    const image = process.env.DYNAMIC_SCAN_NUCLEI_IMAGE || 'projectdiscovery/nuclei:latest';
    const rateLimit = Number(process.env.DYNAMIC_SCAN_RATE_LIMIT) || 50;
    const perRunTimeoutMs = Number(process.env.DYNAMIC_SCAN_TIMEOUT_MS) || 5 * 60_000;

    const dockerArgs = ['run', '--rm', '--add-host', `${ctx.target.hostname}:${ctx.target.ip}`];
    if (process.env.DYNAMIC_SCAN_DOCKER_NETWORK) {
      dockerArgs.push('--network', process.env.DYNAMIC_SCAN_DOCKER_NETWORK);
    }
    dockerArgs.push(image, '-jsonl', '-silent', '-disable-update-check', '-rate-limit', String(rateLimit));
    for (const url of urls) dockerArgs.push('-u', url);
    if (args.tags.length) dockerArgs.push('-tags', args.tags.join(','));
    if (args.severities.length) dockerArgs.push('-severity', args.severities.join(','));

    ctx.emit({ level: 'info', tool: this.name, message: `nuclei on ${urls.length} URL(s)`, url: urls[0] });

    const { stdout } = await this.runDocker(dockerArgs, perRunTimeoutMs);
    const findings = parseNucleiJsonl(stdout);

    return {
      summary: `Nuclei scanned ${urls.length} URL(s) and reported ${findings.length} candidate(s).`,
      findings,
      // Nuclei self-limits via -rate-limit; it doesn't report an exact request count,
      // so the Budget bounds the scan by steps and wall-clock rather than per-request here.
      requestsMade: 0,
    };
  }
}

/** Turn Nuclei's JSONL output into findings; skips blank or unparseable lines. */
export function parseNucleiJsonl(stdout: string): ToolFinding[] {
  const findings: ToolFinding[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row: any;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const info = row.info ?? {};
    const severity = SEVERITIES.has(info.severity) ? info.severity : 'info';
    const url: string | undefined = row['matched-at'] || row.matched_at || row.host;
    const evidenceParts = [
      `template: ${row['template-id'] || row.templateID || 'unknown'}`,
      info.name ? `name: ${info.name}` : '',
      row['matcher-name'] ? `matcher: ${row['matcher-name']}` : '',
      url ? `at: ${url}` : '',
    ].filter(Boolean);
    findings.push({
      tool: 'nuclei',
      title: info.name || row['template-id'] || 'Nuclei finding',
      severity,
      url,
      method: (row.type || '').toUpperCase() === 'HTTP' ? 'GET' : undefined,
      evidence: evidenceParts.join(' · '),
    });
  }
  return findings;
}
