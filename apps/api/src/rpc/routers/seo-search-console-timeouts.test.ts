import { createRouterClient } from "@orpc/server";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";
import {
	getGscAccessToken,
	GOOGLE_REQUEST_TIMEOUT_MS,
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

let serviceAccountKey: string;

function pem(der: ArrayBuffer): string {
	const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
	const label = ["PRIVATE", "KEY"].join(" ");
	return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

function context(env: Record<string, unknown>): BaseContext {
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

function tokenThenHang(url: unknown, init?: RequestInit) {
	if (String(url) === "https://oauth2.googleapis.com/token") {
		return Promise.resolve(
			Response.json({ access_token: "sa-token", expires_in: 3600 }),
		);
	}
	return neverResponds(url, init);
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("Google Search Console property deletion metadata", () => {
	const apexUrl = "https://example.com/";
	const blogUrl = "https://example.com/blog/";
	const apexToken = "apex-token";
	const blogToken = "blog-token";
	const verifications = { [apexUrl]: apexToken, [blogUrl]: blogToken };

	beforeEach(() => {
		mocks.updateApp.mockReset();
		mocks.getOrganizationById.mockResolvedValueOnce({
			descopeTenantId: "tenant-1",
		});
		mocks.fetchTenantToken.mockResolvedValueOnce({
			ok: true,
			data: { accessToken: "test-token" },
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 204 })),
		);
	});

	function deleteProperty(
		siteUrl: string,
		googleVerifications: Record<string, string>,
	) {
		mocks.getAppById.mockResolvedValueOnce({
			id: APP_ID,
			organizationId: ORG_ID,
			primaryDomain: "example.com",
			metadata: {
				seoConfig: { googleVerification: apexToken, googleVerifications },
			},
		});
		const client = createRouterClient(seoContractRouter, {
			context: context({}),
		});
		return client.deleteGoogleProperty({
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

			await expect(deleteProperty(siteUrl, saved)).resolves.toMatchObject({
				success: true,
				gscRemoved: true,
			});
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
		mocks.getOrganizationById.mockResolvedValueOnce({
			descopeTenantId: "tenant-1",
		});
		mocks.fetchTenantToken.mockResolvedValueOnce(response);

		await expect(getGscAccessToken(context({}), ORG_ID)).rejects.toMatchObject({
			code,
		});
	});
});

describe("Google Search Console upstream responses", () => {
	it.each([
		{
			status: 503,
			body: '{"error":{"message":"Unavailable"}}',
			code: "BAD_GATEWAY",
		},
		{
			status: 200,
			body: "<html>Unexpected response</html>",
			code: "BAD_GATEWAY",
		},
		{ status: 401, body: "Unauthorized", code: "FORBIDDEN" },
		{ status: 403, body: "Forbidden", code: "FORBIDDEN" },
	])("maps upstream HTTP $status to $code", async ({ status, body, code }) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(body, { status })),
		);
		const siteUrl = "https://example.com/";

		await expect(
			requestSiteVerificationToken(
				{ type: "SITE", identifier: siteUrl, gscSiteUrl: siteUrl },
				"META",
				"sa-token",
			),
		).rejects.toMatchObject({ code });
		await expect(
			gscFetch(`${WMT_BASE}/sites`, "sa-token"),
		).rejects.toMatchObject({ code });
	});
});

describe("Google Search Console requests against a never-responding Google", () => {
	beforeAll(async () => {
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
		serviceAccountKey = JSON.stringify({
			client_email: "sa@sa.example.test",
			private_key: pem(await crypto.subtle.exportKey("pkcs8", privateKey)),
		});
	});

	beforeEach(() => {
		mocks.getAppById.mockResolvedValue({
			id: APP_ID,
			organizationId: ORG_ID,
			primaryDomain: "example.com",
			metadata: {},
		});
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() =>
			realTimeout(SHORT_TIMEOUT_MS),
		);
	});

	async function expectUnavailable(
		call: (client: ReturnType<typeof makeClient>) => Promise<unknown>,
		fetchImpl: typeof tokenThenHang,
	) {
		vi.stubGlobal("fetch", vi.fn(fetchImpl));
		const startedAt = Date.now();
		await expect(
			call(makeClient({ GOOGLE_SERVICE_ACCOUNT_KEY: serviceAccountKey })),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(Date.now() - startedAt).toBeLessThan(2000);
		expect(AbortSignal.timeout).toHaveBeenCalledWith(GOOGLE_REQUEST_TIMEOUT_MS);
	}

	function makeClient(env: Record<string, unknown>) {
		return createRouterClient(seoContractRouter, { context: context(env) });
	}

	it("service-account token exchange", async () => {
		await expectUnavailable(
			(client) => client.listSitemaps({ appId: APP_ID }) as Promise<unknown>,
			neverResponds,
		);
	});

	it("site verification token request", async () => {
		await expectUnavailable(
			(client) => client.registerGoogleProperty({ appId: APP_ID }),
			tokenThenHang,
		);
	});

	it("site verification claim", async () => {
		await expectUnavailable(
			(client) => client.verifyGoogle({ appId: APP_ID }),
			tokenThenHang,
		);
	});

	it("search console API fetch", async () => {
		await expectUnavailable(
			(client) =>
				client.querySearchAnalytics({
					appId: APP_ID,
					startDate: "2026-01-01",
					endDate: "2026-01-31",
				}),
			tokenThenHang,
		);
	});

	const siteUrl = "https://example.com/";
	const propertyUrl = `${WMT_BASE}/sites/${encodeURIComponent(siteUrl)}`;
	const resourceListUrl = `${SV_BASE}/webResource`;

	it.each([
		{
			operation: "sitemap registration",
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
			let stalledSignal: AbortSignal | null | undefined;
			const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
				if (url === stalledUrl) {
					stalledSignal = init?.signal;
					if (!stalledSignal) throw new Error("Missing timeout signal");
					return neverResponds(url, init);
				}
				if (url === "https://oauth2.googleapis.com/token") {
					return tokenThenHang(url, init);
				}
				if (url === resourceListUrl) {
					return Response.json({
						items: [{ id: "resource-id", site: { identifier: siteUrl } }],
					});
				}
				return new Response(null, { status: 204 });
			});
			vi.stubGlobal("fetch", fetchMock);
			const client = makeClient({
				GOOGLE_SERVICE_ACCOUNT_KEY: serviceAccountKey,
			});

			if (submitSitemap) {
				await expect(
					client.submitSitemap({ appId: APP_ID }),
				).resolves.toMatchObject({ success: true });
				expect(fetchMock).toHaveBeenCalledWith(
					expect.stringContaining("/sitemaps/"),
					expect.objectContaining({ method: "PUT" }),
				);
			} else {
				await expect(
					client.deleteGoogleProperty({ appId: APP_ID }),
				).resolves.toMatchObject({
					gscRemoved: true,
					verificationReleased: false,
					verificationStatus: null,
				});
			}
			expect(stalledSignal).toMatchObject({ aborted: true });
			expect(AbortSignal.timeout).toHaveBeenCalledWith(
				GOOGLE_REQUEST_TIMEOUT_MS,
			);
		},
	);

	it("times out the primary property deletion", async () => {
		await expectUnavailable(
			(client) => client.deleteGoogleProperty({ appId: APP_ID }),
			tokenThenHang,
		);
	});
});
