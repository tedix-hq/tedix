import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { resolveOrganizationHostname } from "@tedix/db/queries/organization-domains";
import { cmsDomainClaims, organizations } from "@tedix/db/schema";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";
const mocks = vi.hoisted(() => ({
	member: vi.fn(),
	challenge: vi.fn(),
	target: vi.fn(),
	create: vi.fn(),
	find: vi.fn(),
	get: vi.fn(),
	remove: vi.fn(),
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByCanonicalUserId: mocks.member,
	getMemberByUserId: mocks.member,
}));
vi.mock("../../services/cms-custom-hostnames", async (original) => ({
	...(await original<typeof import("../../services/cms-custom-hostnames")>()),
	verifyCmsDnsChallenge: mocks.challenge,
	verifyCmsDnsTarget: mocks.target,
	createCmsCustomHostname: mocks.create,
	findCmsCustomHostname: mocks.find,
	getCmsCustomHostname: mocks.get,
	deleteCmsCustomHostname: mocks.remove,
}));
import {
	getCustomDomain,
	beginCustomDomain,
	verifyCustomDomain,
	removeCustomDomain,
} from "./organization-domains";

const domain = { hostname: "share.example.com" };
const provider = {
	id: "provider-a",
	hostname: domain.hostname,
	status: "active",
	custom_origin_server: "os-origin.tedix.dev",
	ssl: { status: "active" },
};
let sqlite: DatabaseSync;
let db: ReturnType<typeof createDbClient>;

function context(organizationId = "org-a") {
	return {
		organizationId,
		authType: "user",
		db,
		env: {
			ENVIRONMENT: "test",
			CF_OS_SAAS_ZONE_ID: "a".repeat(32),
			CF_OS_HOSTNAMES_TOKEN: "test-token",
			CF_OS_SAAS_TARGET_DOMAIN: "domains.tedix.dev",
			CF_OS_CUSTOM_ORIGIN: "os-origin.tedix.dev",
		},
		headers: new Headers(),
		url: new URL("https://api.example/rpc/organizations"),
		userRole: "admin",
		user: {
			sub: "owner",
			dct: organizationId,
			roles: ["admin"],
			permissions: ["settings:manage"],
		},
	} as BaseContext;
}
function client(ctx = context()) {
	return createRouterClient(
		{
			getCustomDomain,
			beginCustomDomain,
			verifyCustomDomain,
			removeCustomDomain,
		},
		{ context: ctx },
	);
}

async function beginClaim() {
	const api = client();
	const { claimId } = await api.beginCustomDomain(domain);
	return { api, claim: { claimId } };
}

beforeEach(() => {
	vi.resetAllMocks();
	sqlite = new DatabaseSync(":memory:");
	db = createDbClient(createD1Facade(sqlite));
	sqlite.exec(schemaDdl(organizations, cmsDomainClaims, auditEvents));
	sqlite.exec(`CREATE TABLE cms_sites (id TEXT PRIMARY KEY, custom_domain TEXT);
	INSERT INTO organizations (id,name,slug,features) VALUES ('org-a','Alpha','alpha','{"os":true}'),('org-b','Beta','beta','{"os":true}');`);
	mocks.member.mockResolvedValue({ status: "active", role: "owner" });
	mocks.challenge.mockResolvedValue(true);
	mocks.target.mockResolvedValue(true);
	mocks.find.mockResolvedValue(null);
	mocks.create.mockResolvedValue(provider);
});
afterEach(() => sqlite.close());

describe("owner organization domains", () => {
	it("routes only after ownership, certificate and CNAME checks pass", async () => {
		const api = client();
		const begun = await api.beginCustomDomain({
			hostname: "Share.Example.com.",
		});
		const claim = { claimId: begun.claimId };
		expect(
			sqlite.prepare("SELECT action, resource_id FROM audit_events").get(),
		).toEqual({
			action: "organization.domain.begun",
			resource_id: claim.claimId,
		});
		expect(begun).toMatchObject({
			hostname: domain.hostname,
			txtName: "_tedix-os.share.example.com",
			cnameTarget: "domains.tedix.dev",
		});
		mocks.challenge.mockResolvedValueOnce(false);
		await expect(api.verifyCustomDomain(claim)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(mocks.create).not.toHaveBeenCalled();
		mocks.create.mockResolvedValueOnce({
			...provider,
			ssl: { status: "pending" },
		});
		const txtName = "_acme-challenge.share.example.com";
		mocks.get.mockResolvedValue({
			...provider,
			ssl: {
				status: "pending_validation",
				validation_records: [
					{ txt_name: txtName, txt_value: "first-token" },
					{ txt_name: txtName, txt_value: "second-token" },
				],
			},
		});
		expect(await api.verifyCustomDomain(claim)).toMatchObject({
			status: "pending",
			validationRecords: [
				{ type: "TXT", name: txtName, value: "first-token" },
				{ type: "TXT", name: txtName, value: "second-token" },
			],
		});
		expect(mocks.create).toHaveBeenCalledWith(
			expect.objectContaining({ CF_CMS_SAAS_ZONE_ID: "a".repeat(32) }),
			domain.hostname,
			{ customOriginServer: "os-origin.tedix.dev" },
		);
		mocks.get.mockResolvedValue(provider);
		mocks.target.mockResolvedValueOnce(false);
		await api.verifyCustomDomain(claim);
		expect(mocks.target).toHaveBeenCalledWith(
			domain.hostname,
			"domains.tedix.dev",
			"os",
		);
		expect(await resolveOrganizationHostname(db, domain.hostname)).toBeNull();
		await api.verifyCustomDomain(claim);
		expect(
			await resolveOrganizationHostname(db, domain.hostname),
		).toMatchObject({ organizationId: "org-a" });
	});
	it("isolates a live claim from other organizations until its owner removes it", async () => {
		const { api, claim } = await beginClaim();
		await api.verifyCustomDomain(claim);
		mocks.get.mockResolvedValue(provider);
		const other = client(context("org-b"));
		expect(await other.getCustomDomain({})).toBeNull();
		await expect(other.verifyCustomDomain(claim)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(other.removeCustomDomain(claim)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.remove).not.toHaveBeenCalled();
		await api.removeCustomDomain(claim);
		expect(mocks.remove).toHaveBeenCalledWith(
			expect.objectContaining({ CF_CMS_SAAS_ZONE_ID: "a".repeat(32) }),
			provider.id,
			domain.hostname,
		);
		await expect(other.beginCustomDomain(domain)).resolves.toMatchObject({
			hostname: domain.hostname,
		});
	});
	it("refuses to adopt a CMS hostname or touch a mismatched provider ID", async () => {
		const { api, claim } = await beginClaim();
		// A CMS hostname in the shared SaaS zone (no custom_origin_server) must not be adopted.
		mocks.find.mockResolvedValueOnce({
			...provider,
			custom_origin_server: undefined,
		});
		await expect(api.verifyCustomDomain(claim)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await api.verifyCustomDomain(claim);
		mocks.get.mockResolvedValue({ ...provider, id: "other-provider" });
		await expect(api.verifyCustomDomain(claim)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(api.removeCustomDomain(claim)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.remove).not.toHaveBeenCalled();
	});
	it("refuses claims without a configured custom origin", async () => {
		const ctx = context();
		ctx.env.CF_OS_CUSTOM_ORIGIN = "";
		await expect(client(ctx).beginCustomDomain(domain)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
	});
	it("refuses an ordinary member despite settings permission", async () => {
		mocks.member.mockResolvedValue({ status: "active", role: "member" });
		await expect(client().beginCustomDomain(domain)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("refuses inactive admins and scoped machine principals", async () => {
		mocks.member.mockResolvedValueOnce({ status: "inactive", role: "admin" });
		await expect(client().getCustomDomain({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			client({
				...context(),
				authType: "apikey",
				apiKey: { scopes: ["apps:write"] } as BaseContext["apiKey"],
			}).beginCustomDomain(domain),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("refuses platform hostnames, URLs and wildcards", async () => {
		const api = client();
		for (const hostname of [
			"os.tedix.dev",
			"https://share.example.com",
			"*.example.com",
		])
			await expect(api.beginCustomDomain({ hostname })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
	});
});

it("retains a timed-out provider reservation until verified recovery, and retries cleanup safely", async () => {
	const { api, claim } = await beginClaim();
	mocks.create.mockRejectedValueOnce(new Error("provider create timed out"));
	await expect(api.verifyCustomDomain(claim)).rejects.toThrow(
		"provider create timed out",
	);
	await expect(api.removeCustomDomain(claim)).rejects.toMatchObject({
		code: "CONFLICT",
	});
	sqlite
		.prepare("UPDATE cms_domain_claims SET updated_at=? WHERE id=?")
		.run("2000-01-01T00:00:00.000Z", claim.claimId);
	mocks.find.mockResolvedValueOnce(provider);
	expect(await api.verifyCustomDomain(claim)).toMatchObject({
		status: "active",
	});
	expect(mocks.create).toHaveBeenCalledTimes(1);
	mocks.get.mockResolvedValue(provider);
	mocks.remove.mockRejectedValueOnce(new Error("provider unavailable"));
	await expect(api.removeCustomDomain(claim)).rejects.toThrow(
		"provider unavailable",
	);
	expect(await resolveOrganizationHostname(db, domain.hostname)).toBeNull();
	await api.removeCustomDomain(claim);
	expect(await api.getCustomDomain({})).toBeNull();
});

it("keeps the claim readable during provider outages and removable if the provider hostname is gone", async () => {
	const { api, claim } = await beginClaim();
	await api.verifyCustomDomain(claim);
	mocks.get.mockRejectedValueOnce(new Error("provider unavailable"));
	expect(await api.getCustomDomain({})).toMatchObject({
		claimId: claim.claimId,
		status: "active",
	});
	mocks.get.mockResolvedValue(null);
	await expect(api.verifyCustomDomain(claim)).rejects.toMatchObject({
		code: "CONFLICT",
	});
	expect(mocks.create).toHaveBeenCalledTimes(1);
	await api.removeCustomDomain(claim);
	expect(await api.getCustomDomain({})).toBeNull();
});
