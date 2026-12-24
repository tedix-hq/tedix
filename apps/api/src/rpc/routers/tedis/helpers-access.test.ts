import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import {
	TEDI_ACCESS_CASES,
	TEDI_ACCESS_TARGET,
	type TediAccessCaseName,
	type TediAccessOutcome,
	lookupTediAccessTarget,
	tediAccessContext,
} from "../../tedi-access-test-cases";
import { agentUnreachableCapabilityFieldsTouched } from "./capability-fields";
import { updateTediProcedure } from "./update";
import { requireTediAccess } from "./helpers";

const { getTediById } = vi.hoisted(() => ({ getTediById: vi.fn() }));
vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediById,
	getTediByIdForOrganization: async (db: unknown, id: string, org: string) => {
		const tedi = await getTediById(db, id);
		return tedi?.organizationId === org ? tedi : null;
	},
}));
const target = { id: "customer-worker", organizationId: "customer-org" };
function context(overrides: Partial<BaseContext> = {}): BaseContext {
	getTediById.mockResolvedValue(target);
	return {
		organizationId: "provider-org",
		url: new URL("https://api.test/rpc/tedis/get"),
		db: {},
		...overrides,
	} as BaseContext;
}

describe("Tedi access uses canonical platform authority", () => {
	it("allows a platform tedi to read across organizations", async () => {
		const actor = context({ authType: "tedi", tediScopes: ["platform:admin"] });
		await expect(requireTediAccess(actor, target.id)).resolves.toEqual(target);
	});
	it.each([
		{
			authType: "user",
			user: { sub: "tenant-owner", roles: ["owner"], scope: "mcp:tedis.admin" },
		},
		{ authType: "m2m", serviceAccount: { scope: "mcp:tedis.write" } },
		{ authType: "tedi", tediScopes: ["mcp:tedis.admin"] },
	] as Partial<BaseContext>[])(
		"keeps tenant-only principal denied cross-organization %j",
		async (principal) => {
			await expect(
				requireTediAccess(context(principal), target.id),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);
	it("requires an organization even for a platform tedi", async () => {
		const actor = context({
			authType: "tedi",
			organizationId: undefined,
			tediScopes: ["platform:admin"],
		});
		await expect(requireTediAccess(actor, target.id)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("reports a missing target to a platform tedi with an organization", async () => {
		const actor = context({ authType: "tedi", tediScopes: ["platform:admin"] });
		getTediById.mockResolvedValue(null);
		await expect(requireTediAccess(actor, target.id)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
	it.each(["m2m", "service-binding"] as const)(
		"blocks budget changes by %s callers",
		(authType) => {
			expect(
				agentUnreachableCapabilityFieldsTouched(authType, {
					budgets: { maxCronJobs: 5, browserBudgetDaily: 50 },
				}),
			).toContain("budgets");
		},
	);
});

it("rejects an actual cross-org platform tedi budget update before persistence", async () => {
	const actor = context({
		authType: undefined,
		serviceBindingPrincipal: "mcp-edge",
		organizationId: "provider-org",
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Org-Id": "provider-org",
			"X-Tedix-Tedi-Id": "platform-worker",
			"X-Tedix-Tedi-Scopes":
				"platform:admin mcp:tedis.write tedis:write apps:write",
		}),
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		url: new URL("https://api.tedix.test/rpc/tedis/update"),
	});
	const client = createRouterClient(
		{ update: updateTediProcedure },
		{ context: actor },
	);
	await expect(
		client.update({
			tediId: "00000000-0000-4000-8000-000000000001",
			budgets: { maxCronJobs: 5, browserBudgetDaily: 50 },
		}),
	).rejects.toMatchObject({
		code: "FORBIDDEN",
		message: expect.stringContaining("budgets"),
	});
});

/**
 * Tedis router: the caller must carry an organization (FORBIDDEN
 * otherwise). Platform principals cross the tenant boundary. The configured
 * MCP principal may resolve identity through tedis.get; the tedi identity on the context is not
 * consulted, so a tedi reaches every tedi in its own organization.
 */
const EXPECTED: Record<TediAccessCaseName, TediAccessOutcome> = {
	"same-org user": "allow",
	"cross-org user": "FORBIDDEN",
	"cross-org user with platform-admin role": "allow",
	"cross-org user with platform:admin scope": "allow",
	"cross-org api key with platform:admin": "allow",
	"cross-org api key with wildcard scope": "allow",
	"cross-org api key with tenant scopes": "FORBIDDEN",
	"cross-org m2m with platform:admin": "allow",
	"system service binding": "FORBIDDEN",
	"verified MCP edge identity lookup": "allow",
	"missing sibling tedi": "FORBIDDEN",
	"system organization on a user call": "FORBIDDEN",
	"cross-org service binding": "FORBIDDEN",
	"tenant tedi forwarded by verified MCP binding": "FORBIDDEN",
	"untrusted binding forwarding platform headers": "FORBIDDEN",
	"untrusted binding forwarding operator app headers": "FORBIDDEN",
	"cross-org service binding forwarding a platform tedi": "allow",
	"cross-org service binding from the operator MCP app": "FORBIDDEN",
	"operator MCP app slug on a user call": "FORBIDDEN",
	"self tedi": "allow",
	"self tedi without organization": "FORBIDDEN",
	"self tedi with a cross-org context": "FORBIDDEN",
	"sibling tedi in the same org": "allow",
	"sibling platform tedi in the same org": "allow",
	"cross-org tedi": "FORBIDDEN",
	"user without organization": "FORBIDDEN",
	"platform-admin user without organization": "FORBIDDEN",
	"platform api key without organization": "FORBIDDEN",
	"missing tedi for a same-org user": "FORBIDDEN",
	"missing tedi for a cross-org user": "FORBIDDEN",
	"missing tedi for a user without organization": "FORBIDDEN",
	"missing tedi for a platform api key without organization": "FORBIDDEN",
};

describe("tedis requireTediAccess matrix", () => {
	it.each(TEDI_ACCESS_CASES)("$name", async (row) => {
		getTediById.mockImplementation(lookupTediAccessTarget);
		const call = requireTediAccess(
			tediAccessContext(row.context),
			"tediId" in row ? row.tediId : TEDI_ACCESS_TARGET.id,
		);
		const outcome = EXPECTED[row.name];
		if (outcome === "allow") {
			await expect(call).resolves.toMatchObject({ id: TEDI_ACCESS_TARGET.id });
		} else {
			await expect(call).rejects.toMatchObject({ code: outcome });
		}
	});
});

it("does not extend MCP identity authority to other tedi procedures", async () => {
	await expect(
		requireTediAccess(
			context({
				authType: "service-binding",
				organizationId: "system",
				serviceBindingPrincipal: "mcp-edge",
				url: new URL("https://api.test/rpc/tedis/update"),
			}),
			target.id,
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});
