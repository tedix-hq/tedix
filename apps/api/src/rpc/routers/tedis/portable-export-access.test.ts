import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import { apps } from "@tedix/db/schema/apps";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { issuePortableGitReadAccess } from "./portable-export-access";

const fgaCheck = vi.hoisted(() => vi.fn());
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({ management: { fga: { check: fgaCheck } } }),
}));

const tediId = "a4d6765f-786b-446b-b9d1-3573b4330b9a";
const organizationId = "11111111-1111-4111-8111-111111111111";
const accountId = "a".repeat(32);
const remote = `https://${accountId}.artifacts.cloudflare.net/git/example-installation/${tediId}.git`;

async function fixture() {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, organizationId);

	await core.engine.query(
		"INSERT INTO tedis(id,organization_id,name,slug) VALUES ($1,$2,$3,$4)",
		[tediId, organizationId, "Tedi A", "tedi-a"],
	);
	const createToken = vi.fn(async () => ({
		plaintext: "private-token?expires=ignored",
	}));
	const info = vi.fn(async () => ({ remote }));
	const get = vi.fn(async () => ({ createToken, info }));
	const context = {
		authType: "user",
		organizationId,
		db: core.db,
		env: {
			ARTIFACTS: { get },
			CF_ACCOUNT_ID: accountId,
			API_URL: "https://api.tedix.dev",
			SECRETS_MASTER_KEY: "test-master-key",
		},
	} as unknown as BaseContext;
	return { core, context, get, createToken, info };
}

describe("portable Git read access", () => {
	it("mints only a read token after organization ownership is checked", async () => {
		const { context, get, createToken } = await fixture();
		const access = await issuePortableGitReadAccess(context, tediId);
		expect(access).toMatchObject({
			repoFound: true,
			remote,
			token: "private-token",
			snapshot: {
				url: `https://api.tedix.dev/portable/tedis/${tediId}/snapshot`,
			},
		});
		expect(get).toHaveBeenCalledWith(tediId);
		expect(createToken).toHaveBeenCalledWith("read", 3_600);
	});

	it("exports binding shapes without source control-plane IDs", async () => {
		const { core, context } = await fixture();
		await core.engine.query(
			"INSERT INTO runtime_profiles(id,organization_id,name,slug,config,scope,version,published_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'2026-01-01T00:00:00.000Z')",
			[
				"profile-a",
				organizationId,
				"Default",
				"default",
				"{}",
				"organization",
				3,
			],
		);
		await core.engine.query(
			"UPDATE tedis SET runtime_profile_id=$1 WHERE id=$2",
			["profile-a", tediId],
		);
		const access = await issuePortableGitReadAccess(context, tediId);
		expect(access.bindings.runtimeProfile).toEqual({
			scope: "organization",
			slug: "default",
			version: 3,
		});
		expect(JSON.stringify(access)).not.toContain("profile-a");
		expect(JSON.stringify(access.bindings)).not.toContain(organizationId);
	});

	it("reports an unavailable app permission check instead of a 500", async () => {
		const { core, context, get } = await fixture();
		await core.engine.query("UPDATE tedis SET descope_user_id=$1 WHERE id=$2", [
			"descope-tedi-a",
			tediId,
		]);
		await core.engine.query(
			"INSERT INTO apps(id,organization_id,name,slug) VALUES ($1,$2,$3,$4)",
			["app-a", organizationId, "App A", "app-a"],
		);
		fgaCheck.mockRejectedValueOnce(new Error("fga down"));
		await expect(
			issuePortableGitReadAccess(context, tediId),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "App bindings could not be verified for export",
		});
		expect(get).not.toHaveBeenCalled();
	});

	it("does not touch Artifacts for another organization", async () => {
		const { core, context, get } = await fixture();
		await expect(
			issuePortableGitReadAccess(
				{
					...context,
					organizationId: "bff1a566-832b-4486-9f5d-87ced3fcabe0",
				},
				tediId,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(get).not.toHaveBeenCalled();
	});

	it("does not mint a token for a tedi principal", async () => {
		const { core, context, get } = await fixture();
		await expect(
			issuePortableGitReadAccess({ ...context, authType: "tedi" }, tediId),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(get).not.toHaveBeenCalled();
	});

	it("reports an uninitialized repo without inventing history", async () => {
		const { core, context, get } = await fixture();
		get.mockRejectedValueOnce(
			Object.assign(new Error("missing"), { code: "NOT_FOUND" }),
		);
		await expect(
			issuePortableGitReadAccess(context, tediId),
		).resolves.toMatchObject({
			repoFound: false,
			identity: { name: "Tedi A", slug: "tedi-a" },
			bindings: {
				runtimeProfile: null,
				policyPack: null,
				workspaceTemplateSet: null,
				apps: [],
			},
		});
	});
});
