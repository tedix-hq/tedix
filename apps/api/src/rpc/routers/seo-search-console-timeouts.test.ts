import { createRouterClient } from "@orpc/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";
import {
	getGscAccessToken,
	gscFetch,
	requestSiteVerificationToken,
	SV_BASE,
	WMT_BASE,
} from "./google-search-console";
import { seoContractRouter } from "./seo";

const mocks = vi.hoisted(() => ({
	fetchTenantToken: vi.fn(),
	getAppById: vi.fn(),
	getOrganizationById: vi.fn(),
	updateApp: vi.fn(),
}));

vi.mock("@tedix/db/queries/app-records", () => ({
	getAppById: mocks.getAppById,
	updateApp: mocks.updateApp,
}));

vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.getOrganizationById,
}));

vi.mock("../../lib/descope-management", () => ({
	getDescopeManagement: () => ({
		management: {
			outboundApplication: { fetchTenantToken: mocks.fetchTenantToken },
		},
	}),
}));

const APP_ID = "019fb001-d4e5-76d0-b9ad-72ce5939392a";
const ORG_ID = "019fb002-622c-782a-919d-26327502d9c8";
const SHORT_TIMEOUT_MS = 25;
const SITE_URL = "https://example.com/";

function context(env: Record<string, unknown> = {}): BaseContext {
	return {
		authType: "user",
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test", ...env } as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/seo"),
		user: {
			aud: "test",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			sub: "user-1",
			dct: "tenant-1",
			permissions: ["apps:read", "apps:update"],
			roles: [],
		},
	};
}

function neverResponds(_url: unknown, init?: RequestInit) {
	return new Promise<Response>((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
	});
}

function mockTenantToken(
	response: unknown = { ok: true, data: { accessToken: "test-token" } },
) {
	mocks.getOrganizationById.mockResolvedValueOnce({
		descopeTenantId: "tenant-1",
	});
	mocks.fetchTenantToken.mockResolvedValueOnce(response);
}

function makeClient(metadata = {}) {
	mocks.getAppById.mockResolvedValueOnce({
		id: APP_ID,
		organizationId: ORG_ID,
		primaryDomain: "example.com",
		metadata,
	});
	return createRouterClient(seoContractRouter, { context: context() });
}

function noContent() {
	return new Response(null, { status: 204 });
}

function mockGoogleResponse(status: number, body: string) {
	vi.stubGlobal("fetch", async () => new Response(body, { status }));
}

afterEach(() => {
	vi.resetAllMocks();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("Google Search Console property deletion metadata", () => {
	const apexUrl = SITE_URL;
	const blogUrl = "https://example.com/blog/";
	const apexToken = "apex-token";
	const blogToken = "blog-token";
	const verifications = { [apexUrl]: apexToken, [blogUrl]: blogToken };

	beforeEach(() => {
		mockTenantToken();
		vi.stubGlobal("fetch", async () => noContent());
	});

	function deleteProperty(
		siteUrl: string,
		googleVerifications: Record<string, string>,
	) {
		return makeClient({
			seoConfig: { googleVerification: apexToken, googleVerifications },
		}).deleteGoogleProperty({
			appId: APP_ID,
			siteUrl,
			releaseVerification: false,
		});
	}

	it("returns an error if Google deletes the property but metadata is not saved", async () => {
		mocks.updateApp.mockResolvedValueOnce(null);

		await expect(deleteProperty(apexUrl, verifications)).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
		});
	});

	it.each([
		{
			scenario: "apex property",
			siteUrl: apexUrl,
			saved: verifications,
			remaining: { [blogUrl]: blogToken },
			apex: undefined,
		},
		{
			scenario: "apex property with only a legacy token",
			siteUrl: apexUrl,
			saved: { [blogUrl]: blogToken },
			remaining: { [blogUrl]: blogToken },
			apex: undefined,
		},
		{
			scenario: "blog property",
			siteUrl: blogUrl,
			saved: verifications,
			remaining: { [apexUrl]: apexToken },
			apex: apexToken,
		},
	])(
		"saves the remaining tokens after deleting the $scenario",
		async ({ siteUrl, saved, remaining, apex }) => {
			mocks.updateApp.mockResolvedValueOnce({ id: APP_ID });

			await deleteProperty(siteUrl, saved);
			expect(mocks.updateApp).toHaveBeenLastCalledWith(
				expect.anything(),
				APP_ID,
				{
					metadata: {
						seoConfig: {
							googleVerification: apex,
							googleVerifications: remaining,
						},
					},
				},
			);
		},
	);
});

describe("Google Search Console tenant token lookup", () => {
	it.each([
		{
			scenario: "vault outage",
			response: { ok: false, code: 503 },
			code: "SERVICE_UNAVAILABLE",
		},
		{
			scenario: "missing connection",
			response: { ok: false, code: 404 },
			code: "BAD_REQUEST",
		},
		{
			scenario: "failed refresh with a stale token",
			response: {
				ok: true,
				data: {
					accessToken: "stale-token",
					lastRefreshError: "refresh failed",
				},
			},
			code: "CONFLICT",
		},
	])("reports $scenario as $code", async ({ response, code }) => {
		mockTenantToken(response);

		await expect(getGscAccessToken(context(), ORG_ID)).rejects.toMatchObject({
			code,
		});
	});
});

describe("Google Search Console upstream responses", () => {
	it("rejects an upstream outage even when the response is valid JSON", async () => {
		mockGoogleResponse(503, '{"error":{"message":"Unavailable"}}');

		await expect(
			gscFetch(`${WMT_BASE}/sites`, "test-token"),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
	});

	it.each([
		{
			status: 200,
			body: "<html>Unexpected response</html>",
			code: "BAD_GATEWAY",
		},
		{ status: 401, body: '{"token":"ignored"}', code: "FORBIDDEN" },
		{ status: 403, body: '{"token":"ignored"}', code: "FORBIDDEN" },
	])("maps upstream HTTP $status to $code", async ({ status, body, code }) => {
		mockGoogleResponse(status, body);

		await expect(
			requestSiteVerificationToken(
				{ type: "SITE", identifier: SITE_URL, gscSiteUrl: SITE_URL },
				"META",
				"test-token",
			),
		).rejects.toMatchObject({ code });
		await expect(
			gscFetch(`${WMT_BASE}/sites`, "test-token"),
		).rejects.toMatchObject({ code });
	});
});

describe("Google Search Console requests against a never-responding Google", () => {
	beforeEach(() => {
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() =>
			realTimeout(SHORT_TIMEOUT_MS),
		);
	});

	it("times out the service-account token exchange", async () => {
		const { privateKey } = await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-256",
			},
			true,
			["sign"],
		);
		const der = await crypto.subtle.exportKey("pkcs8", privateKey);
		const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
		const label = ["PRIVATE", "KEY"].join(" ");
		const serviceAccountKey = JSON.stringify({
			client_email: "sa@sa.example.test",
			private_key: `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`,
		});
		vi.stubGlobal("fetch", neverResponds);

		await expect(
			getGscAccessToken(
				context({ GOOGLE_SERVICE_ACCOUNT_KEY: serviceAccountKey }),
				ORG_ID,
			),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(mocks.fetchTenantToken).not.toHaveBeenCalled();
	});

	const appInput = { appId: APP_ID };
	type SeoClient = ReturnType<typeof makeClient>;

	it.each([
		{
			operation: "site verification token request",
			call: (client: SeoClient) => client.registerGoogleProperty(appInput),
		},
		{
			operation: "site verification claim",
			call: (client: SeoClient) => client.verifyGoogle(appInput),
		},
		{
			operation: "search console API fetch",
			call: (client: SeoClient) => client.listSitemaps(appInput),
		},
		{
			operation: "primary property deletion",
			call: (client: SeoClient) => client.deleteGoogleProperty(appInput),
		},
	])("reports a timeout for $operation", async ({ call }) => {
		mockTenantToken();
		vi.stubGlobal("fetch", neverResponds);

		await expect(call(makeClient())).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	const propertyUrl = `${WMT_BASE}/sites/${encodeURIComponent(SITE_URL)}`;
	const resourceListUrl = `${SV_BASE}/webResource`;

	it.each([
		{
			operation: "property registration before sitemap submission",
			stalledUrl: propertyUrl,
			submitSitemap: true,
		},
		{
			operation: "verification listing",
			stalledUrl: resourceListUrl,
			submitSitemap: false,
		},
		{
			operation: "verification deletion",
			stalledUrl: `${resourceListUrl}/resource-id`,
			submitSitemap: false,
		},
	])(
		"continues after $operation times out",
		async ({ stalledUrl, submitSitemap }) => {
			mockTenantToken();
			let stalledSignal: AbortSignal | null | undefined;
			const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
				if (url === stalledUrl) {
					stalledSignal = init?.signal;
					return neverResponds(url, init);
				}
				if (url === resourceListUrl) {
					return Response.json({
						items: [{ id: "resource-id", site: { identifier: SITE_URL } }],
					});
				}
				return noContent();
			});
			vi.stubGlobal("fetch", fetchMock);
			const client = makeClient();

			if (submitSitemap) {
				await expect(client.submitSitemap(appInput)).resolves.toMatchObject({
					success: true,
				});
				expect(fetchMock).toHaveBeenCalledWith(
					expect.stringContaining("/sitemaps/"),
					expect.objectContaining({ method: "PUT" }),
				);
			} else {
				await expect(
					client.deleteGoogleProperty(appInput),
				).resolves.toMatchObject({
					gscRemoved: true,
					verificationReleased: false,
					verificationStatus: null,
				});
			}
			expect(stalledSignal).toMatchObject({ aborted: true });
		},
	);
});
