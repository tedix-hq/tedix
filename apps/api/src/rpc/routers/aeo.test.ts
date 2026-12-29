import { createRouterClient } from "@orpc/server";
import { listCmsSitesByOrganization } from "@tedix/db/queries/cms-sites/records";
import { listDocsSites } from "@tedix/db/queries/docs-sites/sites";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getTenantBundleSummary } from "@tedix/db/queries/tenant-bundles";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { aeoContractRouter } from "./aeo";

vi.mock("@tedix/db/queries/cms-sites/records", { spy: true });
vi.mock("@tedix/db/queries/tenant-bundles", { spy: true });
vi.mock("@tedix/db/queries/organizations/records", { spy: true });
vi.mock("@tedix/db/queries/organizations/features", () => ({
	getOrganizationFeatures: async () => null,
}));
vi.mock("@tedix/db/queries/docs-sites/sites", { spy: true });
vi.mock("../../services/site-versions", () => ({
	siteVersionAlerts: async () => [],
}));

const scanUrl = "https://example.com/";
const cmsUrl = "https://example.cms.tedix.dev/";
const docsUrl = "https://example.docs.tedix.dev/";
const docsApex = "https://docs.tedix.dev/";
const docsAlias = "https://help.tedix.dev/";
const customCmsUrl = "https://tedix.dev/";
const siteId = "055aef25-feb9-42dc-a1d7-f511ba49e404";
const client = createRouterClient(aeoContractRouter, {
	context: {
		authType: "user",
		db: {} as BaseContext["db"],
		env: { PLATFORM_DOMAIN: "tedix.dev" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: "org-test",
		url: new URL("https://api.tedix.test/rpc/aeo"),
		user: {
			aud: "test",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			sub: "user-test",
			dct: "tenant-test",
			permissions: ["apps:read"],
			roles: [],
		},
	},
});

afterEach(() => {
	vi.resetAllMocks();
	vi.unstubAllGlobals();
});

function mockSites(
	activeVersion: number | null,
	canonicalUrl = cmsUrl,
	customDomain: string | null = null,
) {
	vi.mocked(getOrganizationById).mockResolvedValue({
		slug: "test",
	} as NonNullable<Awaited<ReturnType<typeof getOrganizationById>>>);
	vi.mocked(listDocsSites).mockResolvedValue([]);
	vi.mocked(listCmsSitesByOrganization).mockResolvedValue([
		{
			id: siteId,
			slug: "example",
			name: "Example",
			description: null,
			status: "active",
			canonicalUrl,
			customDomain,
			updatedAt: "2026-12-29T00:00:00.000Z",
			mcpAppId: null,
			authoringAppId: null,
		} as Awaited<ReturnType<typeof listCmsSitesByOrganization>>[number],
	]);
	vi.mocked(getTenantBundleSummary).mockResolvedValue({
		activeVersion,
		lastDeployedAt: null,
	});
}

function mockDocsSite(canonicalUrl: string) {
	mockSites(null);
	vi.mocked(listCmsSitesByOrganization).mockResolvedValue([]);
	vi.mocked(listDocsSites).mockResolvedValue([
		{
			id: siteId,
			slug: "example",
			title: "Example Docs",
			status: "active",
			canonicalUrl,
			accessMode: "public",
			activeBuildId: "build-1",
		} as Awaited<ReturnType<typeof listDocsSites>>[number],
	]);
}

function routeCheckUrl(siteUrl: string) {
	const url = new URL("/.well-known/tedix-docs-route", docsApex);
	url.searchParams.set("hostname", new URL(siteUrl).hostname);
	url.searchParams.set("siteId", siteId);
	return url.toString();
}

describe("aeo.scanHostname", () => {
	it.each([
		["default CMS site", cmsUrl, () => mockSites(1), false],
		["default Docs site", docsUrl, () => mockDocsSite(docsUrl), true],
		["Docs apex", docsApex, () => mockDocsSite(docsApex), true],
		["Docs alias", docsAlias, () => mockDocsSite(docsAlias), true],
		[
			"CMS site with a platform-assigned custom domain",
			customCmsUrl,
			() => mockSites(1, customCmsUrl, "tedix.dev"),
			false,
		],
	])(
		"scans the published %s and keeps discovered internal origins blocked",
		async (_label, siteUrl, setup, isDocs) => {
			setup();
			const sitemapUrl = "https://another.docs.tedix.dev/sitemap.xml";
			const lookup = routeCheckUrl(siteUrl);
			const fetchMock = vi.fn(async (url: string, _options?: RequestInit) => {
				if (isDocs && url === lookup)
					return new Response(null, { status: 204 });
				if (url === siteUrl) return Response.redirect(`${siteUrl}en/`);
				if (url === `${siteUrl}en/`)
					return new Response("# Site", {
						headers: { "Content-Type": "text/markdown" },
					});
				if (url === `${siteUrl}robots.txt`)
					return new Response(`Sitemap: ${sitemapUrl}`);
				return new Response(null, { status: 404 });
			});
			vi.stubGlobal("fetch", fetchMock);

			const result = await client.scanHostname({ siteId, url: scanUrl });

			expect(listCmsSitesByOrganization).toHaveBeenCalledWith(
				expect.anything(),
				"org-test",
			);
			expect(result.hostname).toBe(new URL(siteUrl).hostname);
			expect(result.summary.pass).toBeGreaterThan(0);
			expect(result.summary.fail).toBeGreaterThan(0);
			if (isDocs)
				expect(fetchMock).toHaveBeenNthCalledWith(
					1,
					lookup,
					expect.objectContaining({ method: "HEAD", redirect: "manual" }),
				);
			expect(
				fetchMock.mock.calls.every(
					([url]) =>
						(isDocs && url === lookup) ||
						new URL(url).origin === new URL(siteUrl).origin,
				),
			).toBe(true);
		},
	);

	it("does not treat a Docs canonical URL as an assignment of another Tedix hostname", async () => {
		mockDocsSite(docsAlias);
		const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
		vi.stubGlobal("fetch", fetchMock);

		await expect(client.scanHostname({ siteId })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
			routeCheckUrl(docsAlias),
			expect.objectContaining({ method: "HEAD", redirect: "manual" }),
		);
	});

	it("does not follow a routed Docs alias redirect to a Tedix service", async () => {
		mockDocsSite(docsAlias);
		const fetchMock = vi.fn(async (url: string) =>
			url === routeCheckUrl(docsAlias)
				? new Response(null, { status: 204 })
				: url === docsAlias
					? Response.redirect("https://api.tedix.dev/health")
					: new Response(null, { status: 404 }),
		);
		vi.stubGlobal("fetch", fetchMock);

		await expect(client.scanHostname({ siteId })).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
		expect(fetchMock).not.toHaveBeenCalledWith(
			"https://api.tedix.dev/health",
			expect.anything(),
		);
	});

	it("explains that an unpublished site needs to be published and does not fetch it", async () => {
		mockSites(null);
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await expect(client.scanHostname({ siteId })).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: "Publish this site before running a scan.",
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("does not scan a site absent from the caller's organization", async () => {
		mockSites(1);
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			client.scanHostname({ siteId: "cfc80d97-7961-4bda-a206-7433a25efaba" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		["network failure", new TypeError("private DNS detail"), "BAD_GATEWAY"],
		[
			"timeout",
			new DOMException("private timeout detail", "TimeoutError"),
			"SERVICE_UNAVAILABLE",
		],
	])("maps a %s to a generic RPC error", async (_label, error, code) => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(error));

		await expect(client.scanHostname({ url: scanUrl })).rejects.toMatchObject({
			code,
			message: "Unable to scan the requested URL.",
		});
	});

	it("maps a 5xx from the requested page to BAD_GATEWAY", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) =>
				url === scanUrl
					? new Response("private upstream detail", { status: 503 })
					: new Response(null, { status: 404 }),
			),
		);

		await expect(client.scanHostname({ url: scanUrl })).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Unable to scan the requested URL.",
		});
	});

	it.each([
		"invalid URL",
		"https://127.0.0.1/",
		cmsUrl,
		docsUrl,
		docsApex,
		docsAlias,
		customCmsUrl,
		"https://api.tedix.dev/",
	])("rejects %s as BAD_REQUEST before fetching", async (url) => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await expect(client.scanHostname({ url })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
