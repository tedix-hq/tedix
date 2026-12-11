import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { createRouterClient } from "@orpc/server";
import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	set: vi.fn(),
	member: vi.fn(),
	canonicalMember: vi.fn(),
	list: vi.fn(),
	publish: vi.fn(),
}));
vi.mock("@tedix/db/queries/data-residency", () => ({
	getOrganizationResidencyPolicy: mocks.get,
	setOrganizationResidencyPolicy: mocks.set,
	listResidencyProviders: mocks.list,
	publishResidencyProvider: mocks.publish,
}));
vi.mock("@tedix/db/queries/organization-members", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/organization-members")
	>()),
	getMemberByUserId: mocks.member,
	getMemberByCanonicalUserId: mocks.canonicalMember,
}));
import {
	getDataResidency,
	setDataResidency,
	listResidencyProviderCatalog,
	publishResidencyProviderVersion,
} from "./organization-residency";
import type { BaseContext } from "../orpc";
function context(overrides: Partial<BaseContext> = {}): BaseContext {
	return {
		authType: "user",
		organizationId: "org_lark",
		db: {} as never,
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		url: new URL("https://api.example/rpc/organizations"),
		userRole: "admin",
		user: {
			aud: "test",
			dct: "org_lark",
			exp: 2,
			iat: 1,
			iss: "https://auth.example",
			sub: "owner_lark",
			roles: ["admin"],
			permissions: ["settings:manage"],
		},
		...overrides,
	} as BaseContext;
}
function client(ctx = context()) {
	return createRouterClient(
		{
			getDataResidency,
			setDataResidency,
			listResidencyProviderCatalog,
			publishResidencyProviderVersion,
		},
		{ context: ctx },
	);
}
beforeEach(() => {
	vi.resetAllMocks();
	mocks.get.mockResolvedValue(null);
	mocks.member.mockResolvedValue({ status: "active", role: "admin" });
	mocks.set.mockResolvedValue({
		mode: "eu",
		revision: 1,
		updatedBy: "owner_lark",
		updatedAt: "2026-10-18T00:00:00.000Z",
	});
});
describe("organization model residency authorization", () => {
	it("returns unrestricted for an absent row without a write", async () => {
		expect(await client().getDataResidency({})).toEqual({
			mode: "unrestricted",
			revision: 0,
			updatedBy: null,
			updatedAt: null,
		});
		expect(mocks.set).not.toHaveBeenCalled();
		expect(mocks.get.mock.calls[0]![1]).toBe("org_lark");
	});
	it("lists unique current catalog providers for unrestricted settings", async () => {
		const current = {
			enabled: true,
			expiresAt: "9999-01-01T00:00:00.000Z",
		};
		const regional = {
			...current,
			jurisdiction: "eu",
			execution: { provider: "azure-openai" },
		};
		mocks.list.mockResolvedValue([
			{ ...current, jurisdiction: "global", execution: { provider: "openai" } },
			regional,
			regional,
			{ ...current, enabled: false, execution: { provider: "anthropic" } },
			{
				...current,
				expiresAt: "2000-01-01T00:00:00.000Z",
				execution: { provider: "aws-bedrock" },
			},
		]);
		expect(
			await client().getDataResidency({ includeAllowedProviders: true }),
		).toEqual({
			mode: "unrestricted",
			revision: 0,
			updatedBy: null,
			updatedAt: null,
			allowedProviders: ["azure-openai", "openai"],
		});
	});
	it("reports only providers with a current supported EU route when requested", async () => {
		const policy = {
			mode: "eu",
			revision: 1,
			updatedBy: null,
			updatedAt: null,
		};
		const member = {
			enabled: true,
			jurisdiction: "eu",
			expiresAt: "9999-01-01T00:00:00.000Z",
			execution: {
				provider: "azure-openai",
				providerOrigin: "https://regional.example",
			},
			credentialRef: "REGIONAL_KEY",
			evidenceRef: "https://evidence.example/private",
		};
		mocks.get.mockResolvedValue(policy);
		mocks.list.mockResolvedValue([
			{ ...member, enabled: false },
			{ ...member, expiresAt: "2000-01-01T00:00:00.000Z" },
			{ ...member, jurisdiction: "global" },
			{ ...member, execution: { provider: "aws-bedrock" } },
		]);

		expect(await client().getDataResidency({})).toEqual(policy);
		expect(mocks.list).not.toHaveBeenCalled();
		expect(
			await client().getDataResidency({ includeAllowedProviders: true }),
		).toEqual({ ...policy, allowedProviders: [] });

		mocks.list.mockResolvedValue([member, member]);
		expect(
			await client().getDataResidency({ includeAllowedProviders: true }),
		).toEqual({ ...policy, allowedProviders: ["azure-openai"] });
	});
	it("uses the selected organization and fresh active owner/admin membership", async () => {
		await client().setDataResidency({ mode: "eu", expectedRevision: 0 });
		expect(mocks.member.mock.calls[0]!.slice(1)).toEqual([
			"org_lark",
			"owner_lark",
		]);
		expect(mocks.set.mock.calls[0]![1]).toMatchObject({
			organizationId: "org_lark",
			actorId: "owner_lark",
			expectedRevision: 0,
		});
	});
	it.each([
		{ role: "member", status: "active" },
		{ role: "owner", status: "inactive" },
		undefined,
	])("rejects non-admin and inactive memberships: %j", async (member) => {
		mocks.member.mockResolvedValue(member);
		await expect(
			client().setDataResidency({ mode: "eu", expectedRevision: 0 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.set).not.toHaveBeenCalled();
	});
	it("does not let a tenant admin publish its own EU geography claims", async () => {
		await expect(
			client().listResidencyProviderCatalog({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.list).not.toHaveBeenCalled();
	});
	it("rejects a caller-selected foreign organization", async () => {
		await expect(
			client().setDataResidency({
				mode: "eu",
				expectedRevision: 0,
				organizationId: "org_elm",
			} as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.set).not.toHaveBeenCalled();
	});
	it("reports concurrent policy changes as a conflict", async () => {
		mocks.set.mockRejectedValue(Error("Residency policy revision conflict"));
		await expect(
			client().setDataResidency({ mode: "eu", expectedRevision: 0 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

it("uses fresh canonical membership for provider-neutral user sessions", async () => {
	mocks.canonicalMember.mockResolvedValue({ status: "active", role: "owner" });
	await client(context({ userId: "user_lark" })).setDataResidency({
		mode: "eu",
		expectedRevision: 0,
	});
	expect(mocks.canonicalMember.mock.calls[0]?.slice(1)).toEqual([
		"org_lark",
		"user_lark",
	]);
	expect(mocks.member).not.toHaveBeenCalled();
	expect(mocks.set.mock.calls[0]?.[1]).toMatchObject({ actorId: "user_lark" });
});

it("does not fall back to provider membership when a known canonical membership is inactive", async () => {
	mocks.canonicalMember.mockResolvedValue({
		status: "inactive",
		role: "owner",
	});
	await expect(
		client(context({ userId: "user_lark" })).setDataResidency({
			mode: "eu",
			expectedRevision: 0,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(mocks.member).not.toHaveBeenCalled();
	expect(mocks.set).not.toHaveBeenCalled();
});

it("persists the residency actor, target organization and new policy revision", async () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		sqlite.exec(schemaDdl(auditEvents));
		const db = createDbClient(createD1Facade(sqlite));
		await client(context({ db })).setDataResidency({
			mode: "eu",
			expectedRevision: 0,
		});
		expect((await db.select().from(auditEvents))[0]).toMatchObject({
			action: "organization.residency.set",
			actorType: "user",
			actorId: "owner_lark",
			organizationId: "org_lark",
			resourceId: "org_lark",
			metadata: { mode: "eu", revision: 1 },
		});
	} finally {
		sqlite.close();
	}
});
