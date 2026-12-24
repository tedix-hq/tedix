import { describe, expect, it, vi } from "vite-plus/test";
import {
	consentForm,
	defaultConsentOrganizationIds,
	defaultConsentScopeNames,
	offeredConsentScopeNames,
	selectedConsentPermissions,
} from "./inbound-consent-scopes";
import {
	inboundConsentCallbackUrl,
	inboundConsentResourceUrl,
	inboundConsentRecoveryUrl,
} from "./inbound-consent-urls";
import { normalizeConsentPermissions } from "@/shared/consent-permissions";

describe("inbound consent BYOS contract", () => {
	it("preserves eligible approvals without restoring lost or revoked organizations", () => {
		const approved = { selectedTenantIds: ["old", "kept", "also-kept"] };
		const eligible = [{ id: "new" }, { id: "kept" }, { id: "also-kept" }];
		expect(defaultConsentOrganizationIds(approved, eligible, "new")).toEqual([
			"kept",
			"also-kept",
		]);
		expect(
			defaultConsentOrganizationIds(approved, [{ id: "new" }], "new"),
		).toEqual([]);
		expect(
			defaultConsentOrganizationIds(
				{ selectedTenantIds: [], selectionRevoked: true },
				[{ id: "old" }],
				"old",
			),
		).toEqual([]);
		expect(
			defaultConsentOrganizationIds(
				{ selectedTenantIds: [] },
				[{ id: "new" }],
				"new",
			),
		).toEqual(["new"]);
	});

	it("preserves only a trusted immutable authorize URL across IdP redirects", () => {
		const initialLocation =
			"https://os.tedix.dev/oauth/consent?tenant=org_tedix&third_party_app_state_id=s-123";
		const callbackLocation = `${initialLocation}&code=one-time&descope-login-flow=inbound-apps-user-consent%7C%23%7Cexecution.end`;
		const authorize =
			"https://api.descope.com/oauth2/v1/apps/project/authorize?state=opaque";
		const values = new Map<string, string>();
		const storage = {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
		};
		expect(inboundConsentRecoveryUrl(initialLocation, authorize, storage)).toBe(
			authorize,
		);
		expect(
			inboundConsentRecoveryUrl(
				callbackLocation,
				"https://accounts.google.com/",
				storage,
			),
		).toBe(authorize);
		expect(
			inboundConsentRecoveryUrl(
				callbackLocation,
				"https://attacker.example/authorize?state=stolen",
				{ getItem: () => null, setItem: vi.fn() },
			),
		).toBeNull();
	});
});

it("submits only chosen scopes and organization IDs for Tedix Connect", () => {
	const permissions = normalizeConsentPermissions(["mcp:apps.read"]);
	expect(
		consentForm(
			{
				form: {
					thirdPartyAppApproveScopes: ["mcp:apps.admin"],
					email: "previous-screen@example.test",
				},
			},
			permissions,
			["org_tedix", "org_sample"],
		),
	).toEqual({
		thirdPartyAppApproveScopes: ["mcp:apps.read"],
		"form.tedixSelectedOrganizations": '["org_tedix","org_sample"]',
	});
});

it("retains the exact resource and application across single-org callbacks, rejecting unsafe resource URLs", () => {
	const authorize =
		"https://auth.tedix.dev/oauth2/v1/apps/authorize?resource=https%3A%2F%2Ftedix-unified.mcp.tedix.dev%2Fmcp";
	const callback = new URL(
		inboundConsentCallbackUrl(
			"https://os.tedix.dev/oauth/consent?tenant=org_tedix&third_party_app_id=TPAclient&code=spent",
			authorize,
		),
	);
	expect(callback.searchParams.get("resource")).toBe(
		"https://tedix-unified.mcp.tedix.dev/mcp",
	);
	expect(callback.searchParams.get("third_party_app_id")).toBe("TPAclient");
	expect(callback.searchParams.has("code")).toBe(false);
	for (const resource of [
		"http://unsafe.example/mcp",
		"https://user:secret@example.com/mcp",
		"https://example.com/mcp?token=secret",
		"https://example.com/mcp#fragment",
	]) {
		expect(
			inboundConsentResourceUrl(
				`https://os.tedix.dev/oauth/consent?resource=${encodeURIComponent(resource)}`,
			),
		).toBeNull();
	}
});

it("rejects conflicting resource aliases, repeated fields and immutable authorize bindings", () => {
	const resource = "https://tedix-unified.mcp.tedix.dev/mcp";
	const other = "https://connect.mcp.tedix.dev/mcp";
	const base = `https://os.tedix.dev/oauth/consent?resource=${encodeURIComponent(resource)}`;
	expect(
		inboundConsentResourceUrl(
			`${base}&oidc_resource=${encodeURIComponent(other)}`,
		),
	).toBeNull();
	expect(
		inboundConsentResourceUrl(`${base}&resource=${encodeURIComponent(other)}`),
	).toBeNull();
	expect(
		inboundConsentResourceUrl(
			base,
			`https://auth.tedix.dev/oauth2/v1/apps/authorize?resource=${encodeURIComponent(other)}`,
		),
	).toBeNull();
});

it("requires separate platform opt-in and eligible project role even when ordinary selection includes it", () => {
	const offered = normalizeConsentPermissions([
		"mcp:apps.read",
		"platform:admin",
	]);
	for (const [eligible, optedIn] of [
		[false, false],
		[false, true],
		[true, false],
	]) {
		expect(
			selectedConsentPermissions(
				offered,
				["mcp:apps.read", "platform:admin"],
				eligible!,
				optedIn!,
			).map((scope) => scope.name),
		).toEqual(["mcp:apps.read"]);
	}
	expect(
		selectedConsentPermissions(offered, ["mcp:apps.read"], true, true).map(
			(scope) => scope.name,
		),
	).toEqual(["mcp:apps.read", "platform:admin"]);
});

it("preselects model access only when requested on a resource that offers nothing else", () => {
	const defaults = (supported: string[], requested: string[]) =>
		defaultConsentScopeNames(
			normalizeConsentPermissions(
				offeredConsentScopeNames(supported, requested),
			),
			supported,
			requested,
		).sort();
	expect(
		defaults(["inference.invoke"], ["inference.invoke", "mcp:apps.read"]),
	).toEqual(["inference.invoke"]);
	expect(defaults(["inference.invoke"], ["openid"])).toEqual(["openid"]);
	expect(
		defaults(
			["inference.invoke", "mcp:apps.read"],
			["inference.invoke", "mcp:apps.read"],
		),
	).toEqual([]);
});
