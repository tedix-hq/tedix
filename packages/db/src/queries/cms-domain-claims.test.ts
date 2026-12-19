import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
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

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
		CREATE TABLE cms_sites (
			id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, slug TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active', custom_domain TEXT UNIQUE,
			canonical_url TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE TABLE cms_domain_claims (
			id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, site_id TEXT NOT NULL,
			hostname TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'primary',
			verification_token TEXT NOT NULL,
			provider_hostname_id TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'pending',
			expires_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE UNIQUE INDEX cms_domain_claims_site_pending_unique
			ON cms_domain_claims(site_id) WHERE status = 'pending';
		INSERT INTO cms_sites VALUES
			('site-a', 'org-a', 'alpha', 'active', NULL, 'https://alpha.cms.tedix.dev', '2026-01-01'),
			('site-b', 'org-b', 'beta', 'active', 'existing.example.com', 'https://existing.example.com', '2026-01-01');
	`);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
	return {
		sqlite,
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
		route() {
			return sqlite
				.prepare(
					"SELECT custom_domain, canonical_url FROM cms_sites WHERE id='site-a'",
				)
				.get();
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

describe("CMS domain claims on D1", () => {
	it("reserves a www alias only for a matching active, verified primary", async () => {
		const { db, reserve, provision } = fixture();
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
		const { db, sqlite, reserve, provision, route } = fixture();
		await reserve();
		await provision(key);
		await activateCmsDomainClaim(db, key);
		await reserve(aliasInput);
		await provision(aliasInput);
		const setDomain = sqlite.prepare(
			"UPDATE cms_sites SET custom_domain=? WHERE id='site-a'",
		);
		setDomain.run("different.com");
		expect(await activateCmsWwwAliasClaim(db, aliasInput)).toBeNull();
		setDomain.run(customRoute.custom_domain);
		expect(await activateCmsDomainClaim(db, aliasInput)).toBeNull();
		expect(await activateCmsWwwAliasClaim(db, aliasInput)).toMatchObject({
			status: "active",
		});
		expect(route()).toEqual(customRoute);
		await beginRemovingCmsDomainClaim(db, aliasInput);
		expect(await removeCmsDomainClaim(db, aliasInput)).toBe(true);
		expect(route()).toEqual(customRoute);
	});

	it("reserves one pending claim per site without taking the hostname live", async () => {
		const { reserve, route } = fixture();
		expect(await reserve({ hostname: "Blog.Example.com" })).toMatchObject({
			hostname: "blog.example.com",
			status: "pending",
		});
		expect(route()).toEqual(defaultRoute);
		expect(await reserve(otherSite)).toBeNull();
		expect(
			await reserve({ id: "claim-other", hostname: "other.example.com" }),
		).toBeNull();
	});

	it("allows only the routing site to reserve a hostname already in use", async () => {
		const { reserve } = fixture();
		const hostname = "existing.example.com";
		expect(await reserve({ hostname })).toBeNull();
		expect(await reserve({ ...otherSite, hostname })).toMatchObject({
			siteId: "site-b",
		});
	});

	it("rejects reservations for foreign and paused sites", async () => {
		const { sqlite, reserve } = fixture();
		expect(await reserve({ organizationId: "org-b" })).toBeNull();
		sqlite.exec("UPDATE cms_sites SET status='paused' WHERE id='site-a'");
		expect(await reserve()).toBeNull();
	});

	it("fences provider creation and preserves the ID after a site pause", async () => {
		const { db, sqlite, reserve } = fixture();
		await reserve();
		const lease = await beginCmsDomainProvisioning(db, key);
		expect(await beginCmsDomainProvisioning(db, key)).toBeNull();
		expect(
			await reserve({ id: "second-claim", hostname: "other.example.com" }),
		).toBeNull();
		sqlite.exec("UPDATE cms_sites SET status='paused' WHERE id='site-a'");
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
		const { db, reserve } = fixture();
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
		const { db, reserve } = fixture();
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
		const { db, reserve, provision, route } = fixture();
		await reserve({ expiresAt: "2000-01-02T00:00:00.000Z" });
		expect(
			await provision(key, new Date("2000-01-01T00:00:00Z")),
		).toMatchObject({ providerHostnameId: "provider-claim-a" });
		expect(await activateCmsDomainClaim(db, key)).toBeNull();
		expect(route()).toEqual(defaultRoute);
	});

	it("activates a provisioned primary and restores the site slug on removal", async () => {
		const { db, reserve, provision, route } = fixture();
		await reserve();
		expect(await activateCmsDomainClaim(db, key)).toBeNull();
		await provision(key);
		expect(await activateCmsDomainClaim(db, key)).toMatchObject({
			status: "active",
		});
		expect(route()).toEqual(customRoute);
		await beginRemovingCmsDomainClaim(db, key);
		expect(route()).toEqual(defaultRoute);
		await removeCmsDomainClaim(db, key);
		expect(await getCmsDomainClaimForSite(db, key)).toBeNull();
	});

	it("replacement cleanup cannot remove the currently routed hostname", async () => {
		const { db, reserve, provision, route } = fixture();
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
		expect(route()).toEqual({
			custom_domain: "new.example.com",
			canonical_url: "https://new.example.com",
		});
	});
});
