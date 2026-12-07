import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import {
  CHALLENGE_SUBDOMAIN,
  ScanTargetService,
  TOKEN_PREFIX,
  TxtResolver,
} from "./scan-target.service";
import { RequestUser } from "../auth/types";

const actor: RequestUser = {
  id: "u1",
  email: "a@x.io",
  role: "user",
  organizationId: null,
};
const other: RequestUser = {
  id: "u2",
  email: "b@x.io",
  role: "user",
  organizationId: null,
};

/** Minimal in-memory stand-in for prisma.verifiedScanTarget. */
function fakePrisma() {
  const rows: any[] = [];
  let seq = 0;
  return {
    rows,
    verifiedScanTarget: {
      findMany: async ({ where }: any) =>
        rows.filter((r) => r.ownerScope === where.ownerScope),
      findFirst: async ({ where }: any) =>
        rows.find(
          (r) => r.id === where.id && r.ownerScope === where.ownerScope,
        ) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const existing = rows.find(
          (r) =>
            r.ownerScope === where.ownerScope_hostname.ownerScope &&
            r.hostname === where.ownerScope_hostname.hostname,
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = {
          id: `t${++seq}`,
          verifiedAt: null,
          lastCheckedAt: null,
          createdAt: new Date(),
          ...create,
        };
        rows.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = rows.find((r) => r.id === where.id);
        Object.assign(row, data);
        return row;
      },
      delete: async ({ where }: any) => {
        const i = rows.findIndex((r) => r.id === where.id);
        rows.splice(i, 1);
      },
    },
  };
}

/** A resolver that returns whatever TXT values the test sets for a name. */
function fakeResolver(records: Record<string, string[]>): TxtResolver {
  return async (name: string) => {
    if (!(name in records)) throw new Error("ENOTFOUND");
    return records[name];
  };
}

describe("ScanTargetService", () => {
  it("starts verification, normalising the host and returning the DNS record to add", async () => {
    const prisma = fakePrisma();
    const svc = new ScanTargetService(prisma as never, fakeResolver({}));
    const view = await svc.requestVerification(actor, {
      hostname: "Staging.ACME.io",
      allowlistPaths: ["api"],
    });

    expect(view.hostname).toBe("staging.acme.io");
    expect(view.status).toBe("pending");
    expect(view.allowlistPaths).toEqual(["/api"]);
    expect(view.challenge).toEqual({
      type: "dns_txt",
      name: `${CHALLENGE_SUBDOMAIN}.staging.acme.io`,
      value: expect.stringContaining(TOKEN_PREFIX),
    });
  });

  it("accepts a pasted URL with nothing but the host, and keeps just the host", async () => {
    const svc = new ScanTargetService(fakePrisma() as never, fakeResolver({}));
    const view = await svc.requestVerification(actor, {
      hostname: " https://Staging.AuditBenchAI.com/ ",
    });
    expect(view.hostname).toBe("staging.auditbenchai.com");
    expect(view.challenge.name).toBe(
      `${CHALLENGE_SUBDOMAIN}.staging.auditbenchai.com`,
    );
  });

  it("refuses a pasted URL that carries a path, port or credentials, pointing to the host", async () => {
    const svc = new ScanTargetService(fakePrisma() as never, fakeResolver({}));
    for (const bad of [
      "https://x.io/admin",
      "https://x.io:8443/",
      "https://u:p@x.io/",
      "https://x.io/?a=1",
    ]) {
      await expect(
        svc.requestVerification(actor, { hostname: bad }),
      ).rejects.toThrow(/Enter just the hostname/);
    }
    await expect(
      svc.requestVerification(actor, { hostname: "https://10.0.0.1/" }),
    ).rejects.toThrow(/raw IP/);
  });

  it("rejects a raw IP or URL as the host", async () => {
    const svc = new ScanTargetService(fakePrisma() as never, fakeResolver({}));
    await expect(
      svc.requestVerification(actor, { hostname: "10.0.0.1" }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      svc.requestVerification(actor, { hostname: "http://x.io/a" }),
    ).rejects.toThrow(BadRequestException);
  });

  it("verifies when the TXT record matches, and refuses when it is absent", async () => {
    const prisma = fakePrisma();
    const svc = new ScanTargetService(prisma as never, fakeResolver({}));
    const pending = await svc.requestVerification(actor, {
      hostname: "staging.acme.io",
    });

    // Nothing published yet.
    await expect(svc.verify(actor, pending.id)).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.rows[0].status).toBe("pending");

    // Publish the exact record, then it verifies.
    const svc2 = new ScanTargetService(
      prisma as never,
      fakeResolver({ [pending.challenge.name]: [pending.challenge.value] }),
    );
    const verified = await svc2.verify(actor, pending.id);
    expect(verified.status).toBe("verified");
    expect(verified.verifiedAt).toBeInstanceOf(Date);
  });

  it("accepts a value the DNS panel stored with literal quotes", async () => {
    const prisma = fakePrisma();
    const pending = await new ScanTargetService(
      prisma as never,
      fakeResolver({}),
    ).requestVerification(actor, {
      hostname: "staging.acme.io",
    });
    const svc = new ScanTargetService(
      prisma as never,
      fakeResolver({
        [pending.challenge.name]: [`"${pending.challenge.value}"`],
      }),
    );
    expect((await svc.verify(actor, pending.id)).status).toBe("verified");
  });

  it("explains a missing record, with the host to type for providers that append the domain", async () => {
    const prisma = fakePrisma();
    const svc = new ScanTargetService(prisma as never, fakeResolver({}));
    const pending = await svc.requestVerification(actor, {
      hostname: "staging.acme.io",
    });
    await expect(svc.verify(actor, pending.id)).rejects.toThrow(
      /No matching TXT record.*"_auditbench-challenge\.staging"/,
    );
  });

  it("explains a stale value (host re-added → new token) and shows what it found", async () => {
    const prisma = fakePrisma();
    const first = await new ScanTargetService(
      prisma as never,
      fakeResolver({}),
    ).requestVerification(actor, {
      hostname: "staging.acme.io",
    });
    const second = await new ScanTargetService(
      prisma as never,
      fakeResolver({}),
    ).requestVerification(actor, {
      hostname: "staging.acme.io",
    });
    const svc = new ScanTargetService(
      prisma as never,
      fakeResolver({ [first.challenge.name]: [first.challenge.value] }),
    );
    const err = await svc.verify(actor, second.id).catch((e: Error) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toContain("value doesn't match");
    expect((err as Error).message).toContain(first.challenge.value);
  });

  it("re-checks ownership at scan time and refuses when the record is gone", async () => {
    const prisma = fakePrisma();
    const pending = await new ScanTargetService(
      prisma as never,
      fakeResolver({}),
    ).requestVerification(actor, {
      hostname: "staging.acme.io",
      allowlistPaths: ["/api"],
    });
    const name = pending.challenge.name;
    const value = pending.challenge.value;

    // Verify with the record present.
    await new ScanTargetService(
      prisma as never,
      fakeResolver({ [name]: [value] }),
    ).verify(actor, pending.id);

    // Scan-time check still passes while the record is there.
    const target = await new ScanTargetService(
      prisma as never,
      fakeResolver({ [name]: [value] }),
    ).verifiedTargetForScan(actor, pending.id);
    expect(target).toEqual({
      hostname: "staging.acme.io",
      allowlistPaths: ["/api"],
    });

    // Record removed → scan refused and the target drops back to pending.
    const svcGone = new ScanTargetService(prisma as never, fakeResolver({}));
    await expect(
      svcGone.verifiedTargetForScan(actor, pending.id),
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.rows[0].status).toBe("pending");
  });

  it("refuses a scan against a target that was never verified", async () => {
    const prisma = fakePrisma();
    const svc = new ScanTargetService(prisma as never, fakeResolver({}));
    const pending = await svc.requestVerification(actor, {
      hostname: "staging.acme.io",
    });
    await expect(svc.verifiedTargetForScan(actor, pending.id)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it("issues a fresh token and resets to pending when verification is re-requested", async () => {
    const prisma = fakePrisma();
    const svc = new ScanTargetService(prisma as never, fakeResolver({}));
    const first = await svc.requestVerification(actor, {
      hostname: "staging.acme.io",
    });
    // Pretend it got verified.
    prisma.rows[0].status = "verified";
    const second = await svc.requestVerification(actor, {
      hostname: "staging.acme.io",
    });
    expect(second.id).toBe(first.id); // same record (one per host per workspace)
    expect(second.challenge.value).not.toBe(first.challenge.value);
    expect(second.status).toBe("pending");
  });

  it("does not let one workspace touch another's target", async () => {
    const prisma = fakePrisma();
    const mine = await new ScanTargetService(
      prisma as never,
      fakeResolver({}),
    ).requestVerification(actor, {
      hostname: "staging.acme.io",
    });
    const svc = new ScanTargetService(prisma as never, fakeResolver({}));
    await expect(svc.verify(other, mine.id)).rejects.toThrow(NotFoundException);
    await expect(svc.verifiedTargetForScan(other, mine.id)).rejects.toThrow(
      NotFoundException,
    );
  });
});
