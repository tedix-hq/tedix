import { describe, expect, it } from "vite-plus/test";
import {
	CMS_HUMAN_ASSERTION_HEADER,
	CMS_HUMAN_IDENTITY_HEADER,
	deriveTenantHumanAuthKey,
	forwardCmsHumanAssertion,
	hasAttestedCmsHumanIdentity,
} from "./tenant-human-auth";
import { withCmsProductSession } from "./session-broker";

const identity = {
	siteId: "site-one",
	slug: "acme",
	bundleEtag: "bundle-sha",
	tenantId: "org_acme",
	subject: "user-one",
	email: "editor@example.com",
	name: "Editor",
	role: 40 as const,
};

const target = "https://acme.cms.tedix.dev/_emdash/api/content?locale=de";

function request(attestation: string) {
	return new Request(target, {
		headers: {
			"X-Tedix-CMS-Forwarded-User-Auth": attestation,
			[CMS_HUMAN_IDENTITY_HEADER]: btoa(JSON.stringify(identity)),
			[CMS_HUMAN_ASSERTION_HEADER]: "forged",
		},
	});
}

describe("tenant human assertion boundary", () => {
	it("refreshes site authority only for an attested human identity", () => {
		expect(hasAttestedCmsHumanIdentity(request("shared"), "shared")).toBe(true);
		for (const [candidate, secret] of [
			[request("wrong"), "shared"],
			[request("shared"), undefined],
			[request("shared"), ""],
			[new Request(target), "shared"],
		] as const) {
			expect(hasAttestedCmsHumanIdentity(candidate, secret)).toBe(false);
		}
		const missingIdentity = request("shared");
		missingIdentity.headers.delete(CMS_HUMAN_IDENTITY_HEADER);
		expect(hasAttestedCmsHumanIdentity(missingIdentity, "shared")).toBe(false);
		const blankIdentity = request("shared");
		blankIdentity.headers.set(CMS_HUMAN_IDENTITY_HEADER, "  ");
		expect(hasAttestedCmsHumanIdentity(blankIdentity, "shared")).toBe(false);
	});

	it("neutralizes public identity and assertion headers before tenant dispatch", () => {
		const publicRequest = request("wrong");
		const normalized = withCmsProductSession(publicRequest, "shared");
		expect(normalized.headers.get(CMS_HUMAN_IDENTITY_HEADER)).toBe("");
		expect(normalized.headers.get(CMS_HUMAN_ASSERTION_HEADER)).toBe("");
		expect(normalized.headers.get("X-Tedix-CMS-Forwarded-User-Auth")).toBe("");
	});
	it("uses a domain-separated key for the exact site and immutable bundle", async () => {
		const key = await deriveTenantHumanAuthKey({
			sharedToken: "shared",
			...identity,
		});
		expect(key).not.toBe("shared");
		expect(key).not.toBe(
			await deriveTenantHumanAuthKey({
				sharedToken: "shared",
				...identity,
				bundleEtag: "other",
			}),
		);
		expect(key).not.toBe(
			await deriveTenantHumanAuthKey({
				sharedToken: "shared",
				...identity,
				siteId: "other",
			}),
		);
	});

	it.each(["GET", "POST"])(
		"replaces the supplied assertion for the tenant's %s request",
		async (method) => {
			const original = request("shared");
			const key = await deriveTenantHumanAuthKey({
				sharedToken: "shared",
				...identity,
			});
			const before = Math.floor(Date.now() / 1000);
			const forwarded = await forwardCmsHumanAssertion({
				original,
				tenantRequest: new Request(original, { method }),
				sharedToken: "shared",
				key,
				expected: identity,
			});
			const assertion = forwarded.headers.get(CMS_HUMAN_ASSERTION_HEADER);
			expect(assertion).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
			expect(forwarded.headers.get(CMS_HUMAN_IDENTITY_HEADER)).toBe("");
			const encoded = assertion!.split(".")[0]!;
			const claims = JSON.parse(
				atob(encoded.replace(/-/g, "+").replace(/_/g, "/")),
			);
			expect(claims).toMatchObject({
				siteId: "site-one",
				role: 40,
				method,
				path: "/_emdash/api/content?locale=de",
			});
			expect(claims.iat).toBeGreaterThanOrEqual(before);
			expect(claims.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
			expect(claims.exp - claims.iat).toBe(30);
		},
	);

	it("fails closed on a forged attestation, wrong tenant, or inactive bundle", async () => {
		const key = (await deriveTenantHumanAuthKey({
			sharedToken: "shared",
			...identity,
		}))!;
		for (const [original, expected, activeKey] of [
			[request("wrong"), identity, key],
			[request("shared"), { ...identity, tenantId: "org_other" }, key],
			[request("shared"), identity, undefined],
		] as const) {
			const forwarded = await forwardCmsHumanAssertion({
				original,
				tenantRequest: original,
				sharedToken: "shared",
				key: activeKey,
				expected,
			});
			expect(forwarded.headers.get(CMS_HUMAN_ASSERTION_HEADER)).toBe("");
		}
	});
});
