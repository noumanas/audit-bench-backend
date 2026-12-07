import { promises as dns } from "dns";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import * as crypto from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { RequestUser } from "../auth/types";
import { VerifiedTarget, normalizeHostname } from "./target-guard";

/** The DNS label the challenge TXT record lives under: _auditbench-challenge.<host>. */
export const CHALLENGE_SUBDOMAIN = "_auditbench-challenge";
/** Every challenge value starts with this, so unrelated TXT records are ignored. */
export const TOKEN_PREFIX = "auditbench-site-verification=";

/** Resolves TXT records for a name to flat strings; injectable so tests need no DNS. */
export type TxtResolver = (name: string) => Promise<string[]>;

const defaultTxtResolver: TxtResolver = async (name) => {
  const records = await dns.resolveTxt(name); // string[][] — each record is split into chunks
  return records.map((chunks) => chunks.join(""));
};

/**
 * People paste the URL they open in the browser ("https://staging.app.com/").
 * Accept that and keep only the host — but only when there's nothing else in
 * it: a path, port, query or credentials is refused (a scope belongs in the
 * allowlist paths), and the result still goes through normalizeHostname.
 */
export function hostnameFromInput(raw: string): string {
  const input = raw.trim();
  if (!/^https?:\/\//i.test(input)) return input;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return input; // let normalizeHostname reject it with its usual message
  }
  if (
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    (url.pathname && url.pathname !== "/")
  ) {
    throw new Error(
      `Enter just the hostname (e.g. "${url.hostname}"). To limit a scan to certain paths, use the allowlist paths field.`,
    );
  }
  return url.hostname;
}

export interface ScanTargetView {
  id: string;
  hostname: string;
  method: string;
  status: string;
  allowlistPaths: string[];
  verifiedAt: Date | null;
  lastCheckedAt: Date | null;
  /** How to prove ownership — returned so the UI can show the exact record. */
  challenge: { type: "dns_txt"; name: string; value: string };
}

/**
 * The ownership gate. A host is scannable only after the customer proves they
 * control it with a DNS TXT challenge, and that proof is re-checked right
 * before every scan (verifiedTargetForScan) — a verified name can be
 * re-pointed at an internal host later, so a one-time check isn't enough.
 *
 * Nothing here attacks anything; it only reads DNS and records state. The
 * scanner (AttackAgentService) is never handed a target that didn't come
 * through verifiedTargetForScan.
 */
@Injectable()
export class ScanTargetService {
  private readonly logger = new Logger(ScanTargetService.name);
  private readonly resolveTxt: TxtResolver;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() txtResolver?: TxtResolver,
  ) {
    this.resolveTxt = txtResolver ?? defaultTxtResolver;
  }

  /** One host verifies once per workspace: the org, or the solo user. */
  private ownerScope(actor: RequestUser): string {
    return actor.organizationId ?? `user:${actor.id}`;
  }

  private challengeFor(
    hostname: string,
    token: string,
  ): ScanTargetView["challenge"] {
    return {
      type: "dns_txt",
      name: `${CHALLENGE_SUBDOMAIN}.${hostname}`,
      value: `${TOKEN_PREFIX}${token}`,
    };
  }

  private view(t: {
    id: string;
    hostname: string;
    method: string;
    status: string;
    allowlistPaths: string[];
    verifiedAt: Date | null;
    lastCheckedAt: Date | null;
    challengeToken: string;
  }): ScanTargetView {
    return {
      id: t.id,
      hostname: t.hostname,
      method: t.method,
      status: t.status,
      allowlistPaths: t.allowlistPaths,
      verifiedAt: t.verifiedAt,
      lastCheckedAt: t.lastCheckedAt,
      challenge: this.challengeFor(t.hostname, t.challengeToken),
    };
  }

  async list(actor: RequestUser): Promise<ScanTargetView[]> {
    const rows = await this.prisma.verifiedScanTarget.findMany({
      where: { ownerScope: this.ownerScope(actor) },
      orderBy: { createdAt: "desc" },
    });
    return rows.map((r) => this.view(r));
  }

  /**
   * Starts (or restarts) verification for a host: stores a fresh challenge and
   * returns the DNS record to add. Re-requesting an already-verified host
   * issues a new token and sets it back to pending, so proof can't go stale
   * silently.
   */
  async requestVerification(
    actor: RequestUser,
    input: { hostname: string; allowlistPaths?: string[] },
  ): Promise<ScanTargetView> {
    let hostname: string;
    try {
      hostname = normalizeHostname(hostnameFromInput(input.hostname));
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
    const allowlistPaths = (input.allowlistPaths ?? [])
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => (p.startsWith("/") ? p : `/${p}`));

    const token = crypto.randomBytes(24).toString("base64url");
    const ownerScope = this.ownerScope(actor);
    const row = await this.prisma.verifiedScanTarget.upsert({
      where: { ownerScope_hostname: { ownerScope, hostname } },
      create: {
        ownerScope,
        hostname,
        organizationId: actor.organizationId,
        createdById: actor.id,
        challengeToken: token,
        allowlistPaths,
        method: "dns_txt",
        status: "pending",
      },
      update: {
        challengeToken: token,
        allowlistPaths,
        status: "pending",
        verifiedAt: null,
      },
    });
    return this.view(row);
  }

  /** Checks the challenge now and marks the host verified if it passes. */
  async verify(actor: RequestUser, id: string): Promise<ScanTargetView> {
    const target = await this.load(actor, id);
    const { ok, found } = await this.checkChallenge(
      target.hostname,
      target.challengeToken,
    );
    const row = await this.prisma.verifiedScanTarget.update({
      where: { id: target.id },
      data: {
        lastCheckedAt: new Date(),
        status: ok ? "verified" : "pending",
        verifiedAt: ok ? new Date() : null,
      },
    });
    if (!ok) {
      throw new BadRequestException(
        this.verifyFailureMessage(
          target.hostname,
          target.challengeToken,
          found,
        ),
      );
    }
    return this.view(row);
  }

  async remove(actor: RequestUser, id: string): Promise<void> {
    const target = await this.load(actor, id);
    await this.prisma.verifiedScanTarget.delete({ where: { id: target.id } });
  }

  /**
   * The gate every scan must pass through: loads a verified target, RE-checks
   * ownership right now, and only then returns the scope for the agent. If the
   * host no longer proves out, it's flipped back to pending and the scan is
   * refused. This is the single place a scannable target is produced.
   */
  async verifiedTargetForScan(
    actor: RequestUser,
    id: string,
  ): Promise<VerifiedTarget> {
    const target = await this.load(actor, id);
    if (target.status !== "verified") {
      throw new ForbiddenException(
        "This target has not been verified. Verify ownership before scanning.",
      );
    }
    const ok = await this.challengePasses(
      target.hostname,
      target.challengeToken,
    );
    await this.prisma.verifiedScanTarget.update({
      where: { id: target.id },
      data: {
        lastCheckedAt: new Date(),
        ...(ok ? {} : { status: "pending", verifiedAt: null }),
      },
    });
    if (!ok) {
      this.logger.warn(
        `Re-verification failed for ${target.hostname}; scan refused and target set back to pending`,
      );
      throw new ForbiddenException(
        "Ownership of this host could no longer be confirmed. Re-verify before scanning.",
      );
    }
    return { hostname: target.hostname, allowlistPaths: target.allowlistPaths };
  }

  /** A scoped lookup for other services (e.g. the runner) — host + status, no DNS check. */
  async getOwned(
    actor: RequestUser,
    id: string,
  ): Promise<{ id: string; hostname: string; status: string }> {
    const t = await this.load(actor, id);
    return { id: t.id, hostname: t.hostname, status: t.status };
  }

  private async load(actor: RequestUser, id: string) {
    const target = await this.prisma.verifiedScanTarget.findFirst({
      where: { id, ownerScope: this.ownerScope(actor) },
    });
    if (!target) throw new NotFoundException("Scan target not found");
    return target;
  }

  private async challengePasses(
    hostname: string,
    token: string,
  ): Promise<boolean> {
    return (await this.checkChallenge(hostname, token)).ok;
  }

  /**
   * Looks up the challenge record and says what it saw, so a failed verify can
   * tell "no record at that name" (wrong host field, not propagated) apart from
   * "record there, wrong value" (stale token after re-adding the host).
   */
  private async checkChallenge(
    hostname: string,
    token: string,
  ): Promise<{ ok: boolean; found: string[] }> {
    const name = `${CHALLENGE_SUBDOMAIN}.${hostname}`;
    const expected = `${TOKEN_PREFIX}${token}`;
    let values: string[];
    try {
      values = await this.resolveTxt(name);
    } catch {
      // NXDOMAIN / no records / lookup error: simply not verified yet.
      return { ok: false, found: [] };
    }
    // Some DNS panels store the quotes typed around a value as part of it.
    const clean = values.map((v) =>
      v
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .trim(),
    );
    return { ok: clean.includes(expected), found: clean };
  }

  private verifyFailureMessage(
    hostname: string,
    token: string,
    found: string[],
  ): string {
    const name = `${CHALLENGE_SUBDOMAIN}.${hostname}`;
    const expected = `${TOKEN_PREFIX}${token}`;
    const ours = found.filter((v) => v.startsWith(TOKEN_PREFIX));
    if (ours.length > 0) {
      return (
        `Found a TXT record at "${name}", but its value doesn't match. Expected "${expected}", found "${ours[0]}". ` +
        `Re-adding a host issues a new value — update the record to the one shown here, then try again.`
      );
    }
    const zoneHint =
      hostname.split(".").length > 2
        ? hostname.split(".").slice(-2).join(".")
        : hostname;
    return (
      `No matching TXT record at "${name}" yet. Add a TXT record with value "${expected}". ` +
      `If your DNS provider adds your domain automatically, enter only the part before ".${zoneHint}" as the host ` +
      `(e.g. "${name.slice(0, -(zoneHint.length + 1))}"). DNS can take a few minutes to update.`
    );
  }
}
