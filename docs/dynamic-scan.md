# Dynamic security scanning: the LLM / agent layer

This is the autonomous attack layer sketched in the "Autonomous Cybersecurity Layer" plan. It drives real security tools against a customer's **verified staging** target, in a bounded loop, and returns only confirmed findings. It does **no HTTP itself** and holds no target state; it plans and triages, and the vetted tools act.

This folder (`src/dynamic-scan`) holds: the ownership-verification gate, the agent loop, the tool belt, the safety wrappers, one real scanner (Nuclei), the finding → code mapper, the PR-comment/check reporter, and the orchestrator that composes them. The queue (BullMQ), the container lifecycle, posting to the PR, persistence and the live dashboard are the remaining infra layers.

## The one rule

**The model plans; it never makes requests and never chooses the target.** The host comes from the `TargetGuard` (pinned, vetted), injected into the tools. The model only picks a tool name and that tool's declared arguments — there is no argument anywhere for a host or URL — so a prompt-injected "scan another host" has nothing to act on.

## Pieces

| File | Role |
|---|---|
| `scan-target.service.ts` | The ownership gate: a DNS TXT challenge per host, re-checked right before every scan. `verifiedTargetForScan` is the only place a scannable target is produced. |
| `scan-target.controller.ts` | The gate's API under `/dynamic-scan/targets` (list / request / verify / delete). It only reads DNS and manages records — no endpoint starts a scan. |
| `dynamic-scan.service.ts` | `runVerifiedScan`: loads a target through the gate, then runs the agent, so no scan can skip verification. The future orchestrator calls this. |
| `target-guard.ts` | Resolves the verified hostname, refuses private/loopback/link-local/metadata IPs (SSRF + DNS-rebinding), pins the public IP, and checks every URL is in scope. |
| `budget.ts` | `Budget` (step / request / wall-clock caps) and `KillSwitch`. Checked before every step and tool run. |
| `tool-belt.ts` | `AttackTool` interface and the injected `AttackContext` (target, budget, kill switch, live-feed `emit`). |
| `attack-agent.service.ts` | The loop: ask the model for the next action → validate the tool + args → run it → feed the result back as untrusted data → stop on done/budget/kill → triage candidates. Runs on the existing `LlmService`, so it uses whichever provider the workspace is configured for. |
| `tools/nuclei.tool.ts` | Real Nuclei scanner in a throwaway container, pinned to the vetted IP with `--add-host`. Execution is behind an injectable runner, so tests never spawn a process. |
| `mapper/route-table.ts`, `mapper/route-extractors.ts`, `mapper/finding-mapper.ts` | The differentiator: build a route table from the repo at the scanned commit (Express / Nest / Next), match an exploited URL+method to its handler file + line, then to the PR's changed lines. `mapFindings(findings, files, changed?)` returns each finding with its route and whether this PR introduced it. |
| `reporter.ts` | Renders a scan into the unified PR comment (confirmed exploits, each mapped to the line that caused it, PR-introduced first) and a GitHub Check ("Audit Bench Ai · Dynamic" — fails on a confirmed critical). Pure functions. |
| `dynamic-scan-orchestrator.service.ts` | `DynamicScanOrchestrator.run` — the single composition point: gate → agent → map → render comment + check. A queue worker or webhook calls this; it doesn't post or own a queue. |
| `dynamic-scan-runner.service.ts` + `dynamic-scan-run.controller.ts` + `DynamicScanRun` model | The manual-trigger MVP: an owner starts a scan against a verified target; it runs in the background and the result (comment + check + findings) is recorded. Dark unless `DYNAMIC_SCAN_ENABLED`. It does **not** post to any PR and has **no webhook** — a scan starts only from an explicit call. |

## Safety model

- **No private targets.** `pinTarget` refuses a host that resolves to anything internal, even alongside a public IP, and pins the public IP for the whole scan.
- **Rebinding-proof.** The scan container maps the hostname to the pinned IP (`--add-host`), so the tool's own DNS lookups can't be re-pointed mid-scan.
- **Egress-restricted.** Redirects are disabled (`-disable-redirects`) so a `Location:` to an internal IP can't be followed, and the container must run on an egress-restricted network (`DYNAMIC_SCAN_DOCKER_NETWORK`) — it refuses the default bridge, which could reach the host and the cloud metadata endpoint. A host/path-enforcing egress proxy is the stronger follow-up.
- **Secrets redacted.** Captured request/response evidence is masked (cookies, auth headers, tokens) before it reaches the triage model or a stored finding.
- **Nothing passes untested.** A scan that ran no scanner is reported neutral, never a clean pass; only a triaged, confirmed critical fails the merge check.
- **Untrusted output.** Tool output and app responses are fenced and labelled as data in the prompt, never spliced into the agent's rules.
- **Bounded.** Steps, requests and wall-clock are capped; a kill switch aborts within one step.
- **Dark by default.** Nothing touches the network unless `DYNAMIC_SCAN_ENABLED=true`.

## Using it

Go through the gate — never call the agent with a caller-supplied host:

```ts
// 1. The customer verifies ownership once (via the API):
//    POST /dynamic-scan/targets { hostname, allowlistPaths } → returns a TXT record to add
//    POST /dynamic-scan/targets/:id/verify                   → confirms it
// 2. A scan always loads the target through the gate (which re-checks ownership now):
const report = await dynamicScan.runVerifiedScan(actor, {
  targetId,
  objective: 'Focus on the /api/orders route changed in PR #128',
  // provider: scans use the configured DEFAULT_LLM_PROVIDER. To keep scan data
  // on a self-hosted model, configure a local LLM provider first (not every
  // deployment has one) — don't assume 'local' keeps data on-prem.
  budget: { maxSteps: 12 },
  onEvent: (e) => dashboard.push(e), // live feed
});
```

`report.findings` are the triage-confirmed issues; `report.candidateCount` is everything the scanners raised.

Or let the orchestrator do all of it (gate → agent → map → render):

```ts
const { report, mapped, comment, check } = await orchestrator.run(actor, {
  targetId,
  repoFiles: repoSnapshotAtScannedCommit, // from the GitHub fetch (ScannedFile[])
  changedFiles: prChangedFiles, // path + LineRange[]
  headSha,
});
// `comment` → post to the PR; `check` → the "Audit Bench Ai · Dynamic" Check.
```

## API

Under `JwtAuthGuard`; scans are dark unless `DYNAMIC_SCAN_ENABLED=true`.

```
POST   /dynamic-scan/targets            request verification → returns the DNS TXT record to add
POST   /dynamic-scan/targets/:id/verify confirm the challenge
GET    /dynamic-scan/targets            list targets
DELETE /dynamic-scan/targets/:id        remove a target
POST   /dynamic-scan/runs               start a scan { targetId, objective? } → { id, status }
GET    /dynamic-scan/runs               list recent runs
GET    /dynamic-scan/runs/:id           one run (status, summary, comment, check, findings)
```

## Not built yet (deliberately)

The BullMQ queue + ephemeral container lifecycle (runs are in-process fire-and-forget for now, with no stuck-run sweep), **posting the stored `comment`/`check` to the PR** (wire them into the existing pr-feedback publishers), a **webhook trigger** (runs are manual only), the dashboard API, and the `file` verification method (DNS TXT is implemented). A scan never touches a real PR on its own — posting and auto-triggering are the deliberate remaining steps.

## Environment

See `DYNAMIC_SCAN_*` in `.env.example`. Real runs need Docker and make live LLM calls; the tests mock both.
