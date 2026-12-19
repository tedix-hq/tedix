import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	activateCmsDomainClaim,
	activateCmsWwwAliasClaim,
} from "./cms-domain-claims/activation";
import {
	beginCmsDomainProvisioning,
	finishCmsDomainProvisioning,
} from "./cms-domain-claims/provisioning";
import {
	getCmsDomainClaimForSite,
	reserveCmsDomainClaim,
} from "./cms-domain-claims/records";
import {
	beginRemovingCmsDomainClaim,
	beginRemovingReplacedCmsDomainClaim,
	removeCmsDomainClaim,
} from "./cms-domain-claims/removal";
import type {
	CmsDomainClaimKey,
	ReserveCmsDomainClaimParams,
} from "./cms-domain-claims/types";

const key = { id: "claim-a", organizationId: "org-a", siteId: "site-a" };
const otherSite = { id: "claim-b", organizationId: "org-b", siteId: "site-b" };
const aliasInput = {
	...key,
	id: "alias-a",
	kind: "www_alias" as const,
	hostname: "www.blog.example.com",
};

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-a', 'Org A', 'org-a'), ('org-b', 'Org B', 'org-b');
		INSERT INTO cms_sites (id, organization_id, slug, name, status, custom_domain, canonical_url, updated_at) VALUES
			('site-a', 'org-a', 'alpha', 'Alpha', 'active', NULL, 'https://alpha.cms.tedix.dev', '2026-01-01'),
			('site-b', 'org-b', 'beta', 'Beta', 'active', 'existing.example.com', 'https://existing.example.com', '2026-01-01');
	`);
	const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
	return {
		engine,
		db,
		reserve(overrides: Partial<ReserveCmsDomainClaimParams> = {}) {
			return reserveCmsDomainClaim(db, {
				...key,
				hostname: "blog.example.com",
				verificationToken: "proof",
				expiresAt,
				...overrides,
			});
		},
		async provision(claim: CmsDomainClaimKey, now?: Date) {
			const lease = await beginCmsDomainProvisioning(db, claim, now);
			return finishCmsDomainProvisioning(db, {
				...claim,
				providerHostnameId: `provider-${claim.id}`,
				provisioningStartedAt: lease!.updatedAt,
			});
		},
		async route() {
			return (
				await engine.query(
					"SELECT custom_domain, canonical_url FROM cms_sites WHERE id='site-a'",
				)
			).rows[0];
		},
	};
}

const defaultRoute = {
	custom_domain: null,
	canonical_url: "https://alpha.cms.tedix.dev",
};
const customRoute = {
	custom_domain: "blog.example.com",
	canonical_url: "https://blog.example.com",
};

describe("CMS domain claims", () => {
	it("reserves a www alias only for a matching active, verified primary", async () => {
		const { db, reserve, provision } = await fixture();
		expect(
			await reserve({
				...aliasInput,
				...otherSite,
				hostname: "www.existing.example.com",
			}),
		).toBeNull();
		await reserve();
		await provision(key);
		await activateCmsDomainClaim(db, key);
		expect(
			await reserve({ ...aliasInput, hostname: "www.other.com" }),
		).toBeNull();
		expect(await reserve(aliasInput)).toMatchObject({ kind: "www_alias" });
	});

	it("rejects a stale www alias and keeps the primary route through alias activation and removal", async () => {
		const { db, engine, reserve, provision, route } = await fixture();
		await reserve();
		await provision(key);
		await activateCmsDomainClaim(db, key);
		await reserve(aliasInput);
		await provision(aliasInput);
		const setDomain = (domain: string) =>
			engine.query("UPDATE cms_sites SET custom_domain=$1 WHERE id='site-a'", [
				domain,
			]);
		await setDomain("different.com");
		expect(await activateCmsWwwAliasClaim(db, aliasInput)).toBeNull();
		await setDomain(customRoute.custom_domain);
		expect(await activateCmsDomainClaim(db, aliasInput)).toBeNull();
		expect(await activateCmsWwwAliasClaim(db, aliasInput)).toMatchObject({
			status: "active",
		});
		expect(await route()).toEqual(customRoute);
		await beginRemovingCmsDomainClaim(db, aliasInput);
		expect(await removeCmsDomainClaim(db, aliasInput)).toBe(true);
		expect(await route()).toEqual(customRoute);
	});

	it("reserves one pending claim per site without taking the hostname live", async () => {
		const { reserve, route } = await fixture();
		expect(await reserve({ hostname: "Blog.Example.com" })).toMatchObject({
			hostname: "blog.example.com",
			status: "pending",
		});
		expect(await route()).toEqual(defaultRoute);
		expect(await reserve(otherSite)).toBeNull();
		expect(
			await reserve({ id: "claim-other", hostname: "other.example.com" }),
		).toBeNull();
	});

	it("allows only the routing site to reserve a hostname already in use", async () => {
		const { reserve } = await fixture();
		const hostname = "existing.example.com";
		expect(await reserve({ hostname })).toBeNull();
		expect(await reserve({ ...otherSite, hostname })).toMatchObject({
			siteId: "site-b",
		});
	});

	it("rejects reservations for foreign and paused sites", async () => {
		const { engine, reserve } = await fixture();
		expect(await reserve({ organizationId: "org-b" })).toBeNull();
		await engine.exec("UPDATE cms_sites SET status='paused' WHERE id='site-a'");
		expect(await reserve()).toBeNull();
	});

	it("fences provider creation and preserves the ID after a site pause", async () => {
		const { db, engine, reserve } = await fixture();
		await reserve();
		const lease = await beginCmsDomainProvisioning(db, key);
		expect(await beginCmsDomainProvisioning(db, key)).toBeNull();
		expect(
			await reserve({ id: "second-claim", hostname: "other.example.com" }),
		).toBeNull();
		await engine.exec("UPDATE cms_sites SET status='paused' WHERE id='site-a'");
		expect(
			await finishCmsDomainProvisioning(db, {
				...key,
				providerHostnameId: "provider-a",
				provisioningStartedAt: lease!.updatedAt,
			}),
		).toMatchObject({ status: "pending", providerHostnameId: "provider-a" });
		expect(await activateCmsDomainClaim(db, key)).toBeNull();
	});

	it("recovers a stale provisioning lease for removal", async () => {
		const { db, reserve } = await fixture();
		await reserve();
		await beginCmsDomainProvisioning(db, key, new Date("2026-01-01T00:00:00Z"));
		expect(
			await beginRemovingCmsDomainClaim(
				db,
				key,
				new Date("2026-01-01T00:04:59.000Z"),
			),
		).toBeNull();
		expect(
			await beginRemovingCmsDomainClaim(
				db,
				key,
				new Date("2026-01-01T00:05:01.000Z"),
			),
		).toMatchObject({ status: "removing_provisioning" });
		expect(await removeCmsDomainClaim(db, key)).toBe(true);
	});

	it("reclaims a stale provisioning lease without accepting the old provider ID", async () => {
		const { db, reserve } = await fixture();
		await reserve();
		const oldLease = await beginCmsDomainProvisioning(
			db,
			key,
			new Date("2026-01-01T00:00:00Z"),
		);
		const newLease = await beginCmsDomainProvisioning(
			db,
			key,
			new Date("2026-01-01T00:06:00Z"),
		);
		expect(
			await finishCmsDomainProvisioning(db, {
				...key,
				providerHostnameId: "provider-old",
				provisioningStartedAt: oldLease!.updatedAt,
			}),
		).toBeNull();
		expect(
			await finishCmsDomainProvisioning(db, {
				...key,
				providerHostnameId: "provider-new",
				provisioningStartedAt: newLease!.updatedAt,
			}),
		).toMatchObject({ status: "pending", providerHostnameId: "provider-new" });
	});

	it("cannot activate an expired claim even with a provider hostname", async () => {
		const { db, reserve, provision, route } = await fixture();
		await reserve({ expiresAt: "2000-01-02T00:00:00.000Z" });
		expect(
			await provision(key, new Date("2000-01-01T00:00:00Z")),
		).toMatchObject({ providerHostnameId: "provider-claim-a" });
		expect(await activateCmsDomainClaim(db, key)).toBeNull();
		expect(await route()).toEqual(defaultRoute);
	});

	it("activates a provisioned primary and restores the site slug on removal", async () => {
		const { db, reserve, provision, route } = await fixture();
		await reserve();
		expect(await activateCmsDomainClaim(db, key)).toBeNull();
		await provision(key);
		expect(await activateCmsDomainClaim(db, key)).toMatchObject({
			status: "active",
		});
		expect(await route()).toEqual(customRoute);
		await beginRemovingCmsDomainClaim(db, key);
		expect(await route()).toEqual(defaultRoute);
		await removeCmsDomainClaim(db, key);
		expect(await getCmsDomainClaimForSite(db, key)).toBeNull();
	});

	it("replacement cleanup cannot remove the currently routed hostname", async () => {
		const { db, reserve, provision, route } = await fixture();
		await reserve();
		await provision(key);
		await activateCmsDomainClaim(db, key);
		const nextKey = { ...key, id: "claim-new" };
		await reserve({ ...nextKey, hostname: "new.example.com" });
		await provision(nextKey);
		await activateCmsDomainClaim(db, nextKey);
		expect(await beginRemovingReplacedCmsDomainClaim(db, nextKey)).toBeNull();
		expect(await beginRemovingReplacedCmsDomainClaim(db, key)).toMatchObject({
			status: "removing",
		});
		expect(await route()).toEqual({
			custom_domain: "new.example.com",
			canonical_url: "https://new.example.com",
		});
	});
});
