import { createRouterClient } from "@orpc/server";
import { inviteMember } from "@tedix/db/queries/organization-members";
import {
	organizationMembers,
	organizations,
} from "@tedix/db/schema-pg/tables/access";
import { billingPlanVersions } from "@tedix/db/schema-pg/tables/billing";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { userContext } from "../test-context";
import { organizationsContractRouter } from "./organizations";

const loadByUserId = vi.hoisted(() => vi.fn());

vi.mock("../../lib/descope-management", () => ({
	getDescopeManagement: () => ({
		management: {
			tenant: { load: async () => ({ ok: true, data: { name: "Team" } }) },
			user: { loadByUserId },
		},
	}),
}));
vi.mock("./organizations-descope-membership", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("./organizations-descope-membership")
	>()),
	ensurePersonalDescopeTenantMembership: vi.fn(),
}));
vi.mock("../../lib/tedi-provisioning", () => ({
	autoProvisionFirstTedi: vi.fn(),
}));
vi.mock("../../lib/organization-mcp-gateway", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../lib/organization-mcp-gateway")
	>()),
	ensureOrganizationUnifiedGateway: vi.fn(),
}));

const ORG = "00000000-0000-4000-8000-000000000001";
const TENANT = "tenant-team";
const EMAIL = "invitee@example.test";

async function fixture() {
	const { db } = await migratedCoreFixture();
	await db.insert(billingPlanVersions).values({
		id: "starter-fixture",
		planKey: "starter",
		version: 1000,
		status: "active",
		name: "Starter",
		maxTedis: 1,
		maxCronJobsPerTedi: 1,
		maxIterationsPerTask: 1,
		effectiveAt: "2026-01-01T00:00:00.000Z",
	});
	await db.insert(organizations).values({
		id: ORG,
		name: "Team",
		slug: "team",
		descopeTenantId: TENANT,
	});
	const invitation = await inviteMember(db, ORG, EMAIL, "admin");
	const client = (
		tenantId: string | null,
		headers: Record<string, string> = {},
	) =>
		createRouterClient(organizationsContractRouter, {
			context: userContext({
				db,
				organizationId: null,
				headers,
				sub: "U-invitee",
				tenantId,
				roles: tenantId ? ["member"] : [],
				claims: { email: EMAIL },
				env: {
					ENVIRONMENT: "test",
					DESCOPE_PROJECT_ID: "P2fictional",
					TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
				} as CloudflareEnv,
			}),
		});
	return {
		invitation,
		signIn: (tenantId: string | null) => client(tenantId).getMyOrganization({}),
		sync: () =>
			client(TENANT, { "X-Service-Binding": "true" }).syncFromDescope({
				descopeTenantId: TENANT,
				descopeUserId: "U-invitee",
				email: EMAIL,
			}),
		members: () =>
			db
				.select()
				.from(organizationMembers)
				.where(eq(organizationMembers.organizationId, ORG)),
	};
}

describe("organizations.getMyOrganization with a pending invitation", () => {
	beforeEach(() => {
		loadByUserId.mockResolvedValue({
			ok: true,
			data: { email: EMAIL, verifiedEmail: true },
		});
	});

	it.each([
		["names the organization", TENANT],
		["names no organization", null],
	])("joins the invited person when the session %s", async (_, tenantId) => {
		const { invitation, signIn, members } = await fixture();
		await signIn(tenantId);
		await signIn(tenantId);
		expect(await members()).toEqual([
			expect.objectContaining({
				id: invitation.id,
				status: "active",
				role: "admin",
				userId: expect.any(String),
			}),
		]);
	});

	it("accepts the invitation in the service sync too", async () => {
		const { invitation, sync, members } = await fixture();
		await sync();
		expect(await members()).toEqual([
			expect.objectContaining({
				id: invitation.id,
				status: "active",
				role: "admin",
				userId: expect.any(String),
			}),
		]);
	});

	it("leaves the invitation pending when the email is not verified", async () => {
		loadByUserId.mockResolvedValue({
			ok: true,
			data: { email: EMAIL, verifiedEmail: false },
		});
		const { invitation, signIn, members } = await fixture();
		await signIn(null);
		expect(await members()).toEqual([
			expect.objectContaining({
				id: invitation.id,
				status: "invited",
				userId: null,
			}),
		]);
	});
});
