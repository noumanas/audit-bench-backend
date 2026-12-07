import { execFile } from "child_process";
import { Injectable, Optional } from "@nestjs/common";
import { z } from "zod";
import { assertUrlInScope } from "../target-guard";
import {
  AttackContext,
  AttackTool,
  ToolFinding,
  ToolResult,
} from "../tool-belt";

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
  tags: z
    .array(z.string().regex(/^[a-z0-9_-]{1,40}$/i))
    .max(20)
    .optional()
    .default([]),
  /** Severities to include. */
  severities: z
    .array(z.enum(["info", "low", "medium", "high", "critical"]))
    .max(5)
    .optional()
    .default([]),
  /** Extra path prefixes to scan, each still checked against the target's allowlist. */
  paths: z.array(z.string().max(512)).max(20).optional().default([]),
});

type NucleiArgs = z.infer<typeof argsSchema>;

/** Runs `docker` with the given argv; injectable so tests never spawn a process. */
export type DockerRunner = (
  argv: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

export const defaultDockerRunner: DockerRunner = (argv, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      "docker",
      argv,
      { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          // No `docker` binary on this host (e.g. Cloud Run) — a setup problem, not
          // a scan result. Make the message actionable instead of "spawn docker ENOENT".
          if (e.code === "ENOENT") {
            return reject(
              new Error(
                "Docker is not available on this server, so the scanner cannot run. Dynamic scans need a host with Docker " +
                  "(e.g. a dedicated scan worker VM); they cannot run on Cloud Run. See docs/dynamic-scan.md.",
              ),
            );
          }
          // A timeout (killed) or a truncated-output error means coverage was cut
          // short — fail even if some output arrived, so partial results aren't
          // reported as a complete scan.
          if (e.killed || e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
            return reject(err);
          // Otherwise Nuclei's own non-zero exits are benign (e.g. no matches):
          // accept only when it actually produced output.
          if (!stdout) return reject(err);
        }
        resolve({ stdout, stderr });
      },
    );
  });

const SEVERITIES = new Set(["info", "low", "medium", "high", "critical"]);
const HTTP_VERBS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
]);

/**
 * Redact credentials from captured request/response text before it reaches the
 * triage model or a stored finding. Masks sensitive headers and common secret
 * shapes while leaving enough around them to show what the issue was.
 */
export function redactSecrets(text: string): string {
  return (
    text
      .replace(
        /((?:set-cookie|cookie|authorization|proxy-authorization|x-api-key|api-key)\s*:\s*)([^\r\n]+)/gi,
        "$1[redacted]",
      )
      .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
      .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted-aws-key]")
      .replace(/\beyJ[A-Za-z0-9._-]{20,}\b/g, "[redacted-jwt]") // JWTs
      .replace(
        /\b(sk|rk|pk|ghp|gho|xox[baprs])[-_][A-Za-z0-9]{16,}\b/g,
        "[redacted-token]",
      )
      // High-entropy tokens (long mixed-case+digit strings) in bodies/query values.
      .replace(
        /\b(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}\b/g,
        "[redacted]",
      )
  );
}

/** The HTTP method from a raw request's start line ("POST /x HTTP/1.1"), or undefined. */
function methodFromRequest(request: string | undefined): string | undefined {
  const verb = request?.trimStart().split(/\s+/, 1)[0]?.toUpperCase();
  return verb && HTTP_VERBS.has(verb) ? verb : undefined;
}

@Injectable()
export class NucleiTool implements AttackTool<NucleiArgs> {
  readonly name = "nuclei";
  readonly description =
    "Template-based scanner for known vulnerabilities, misconfigurations and exposures. Narrow it with tags (e.g. sqli, xss, exposure, cve), severities, and in-scope paths. Good first pass and good for confirming a suspected class of issue.";
  readonly argsSchema = argsSchema;

  // @Optional so Nest doesn't try to inject the function-typed runner; the
  // default is used in production, and tests pass a mock runner directly.
  constructor(
    @Optional() private readonly runDocker: DockerRunner = defaultDockerRunner,
  ) {}

  async run(args: NucleiArgs, ctx: AttackContext): Promise<ToolResult> {
    if (process.env.DYNAMIC_SCAN_ENABLED !== "true") {
      throw new Error(
        "Dynamic scanning is disabled (set DYNAMIC_SCAN_ENABLED=true to enable).",
      );
    }
    ctx.budget.assertTime();
    if (await ctx.killSwitch.aborted())
      throw new Error("Scan aborted before Nuclei ran");

    // Build the in-scope URL list: the target's allowed paths plus any the model added, each vetted.
    const paths = args.paths.length ? args.paths : ctx.target.allowlistPaths;
    const urls: string[] = [];
    for (const path of paths) {
      const url = new URL(
        path.startsWith("/") ? path : `/${path}`,
        ctx.target.baseUrl,
      ).toString();
      assertUrlInScope(ctx.target, url); // throws TargetScopeError if out of scope
      urls.push(url);
    }

    const image =
      process.env.DYNAMIC_SCAN_NUCLEI_IMAGE || "projectdiscovery/nuclei:latest";
    const rateLimit = Number(process.env.DYNAMIC_SCAN_RATE_LIMIT) || 50;
    const perRunTimeoutMs =
      Number(process.env.DYNAMIC_SCAN_TIMEOUT_MS) || 5 * 60_000;

    // Egress control. `--add-host` pins the hostname, but a redirect to a literal
    // internal IP (169.254.169.254, 127.0.0.1) would bypass it — so redirects are
    // disabled outright, and the container must run on an egress-restricted
    // network rather than Docker's default bridge (which can reach the host and
    // the cloud metadata endpoint). Without one, refuse rather than scan blind.
    const network = process.env.DYNAMIC_SCAN_DOCKER_NETWORK;
    if (!network && process.env.DYNAMIC_SCAN_ALLOW_DEFAULT_NETWORK !== "true") {
      throw new Error(
        "Refusing to scan on the default Docker network: set DYNAMIC_SCAN_DOCKER_NETWORK to an egress-restricted network " +
          "(or DYNAMIC_SCAN_ALLOW_DEFAULT_NETWORK=true to override, e.g. in local testing).",
      );
    }

    const dockerArgs = [
      "run",
      "--rm",
      "--add-host",
      `${ctx.target.hostname}:${ctx.target.ip}`,
    ];
    if (network) dockerArgs.push("--network", network);
    // -irr carries the matched request/response (redacted on the way out, see the
    // parser); -disable-redirects stops Nuclei following Location off the target.
    dockerArgs.push(
      image,
      "-jsonl",
      "-irr",
      "-disable-redirects",
      "-silent",
      "-disable-update-check",
      "-rate-limit",
      String(rateLimit),
    );
    for (const url of urls) dockerArgs.push("-u", url);
    if (args.tags.length) dockerArgs.push("-tags", args.tags.join(","));
    if (args.severities.length)
      dockerArgs.push("-severity", args.severities.join(","));

    ctx.emit({
      level: "info",
      tool: this.name,
      message: `nuclei on ${urls.length} URL(s)`,
      url: urls[0],
    });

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
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row: any;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const info = row.info ?? {};
    const severity = SEVERITIES.has(info.severity) ? info.severity : "info";
    const url: string | undefined =
      row["matched-at"] || row.matched_at || row.host;
    // Redact first, then bound — truncation alone wouldn't hide a secret near the start.
    const request: string | undefined = row.request
      ? redactSecrets(String(row.request))
      : undefined;
    const response: string | undefined = row.response
      ? redactSecrets(String(row.response))
      : undefined;
    const extracted: string[] | undefined =
      row["extracted-results"] || row.extracted_results;
    const extractedText = extracted?.length
      ? redactSecrets(extracted.join(", "))
      : "";
    const evidenceParts = [
      `template: ${row["template-id"] || row.templateID || "unknown"}`,
      info.name ? `name: ${info.name}` : "",
      row["matcher-name"] ? `matcher: ${row["matcher-name"]}` : "",
      url ? `at: ${url}` : "",
      extractedText ? `extracted: ${extractedText.slice(0, 300)}` : "",
      request ? `\n--- request ---\n${request.slice(0, 800)}` : "",
      response ? `\n--- response ---\n${response.slice(0, 800)}` : "",
    ].filter(Boolean);
    findings.push({
      tool: "nuclei",
      title: info.name || row["template-id"] || "Nuclei finding",
      severity,
      url,
      // The real method, read from the captured request; left undefined (matches any
      // method) rather than invented, so method-specific route matching stays correct.
      method: methodFromRequest(request),
      evidence: evidenceParts.join(" · "),
    });
  }
  return findings;
}
