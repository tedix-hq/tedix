import { createRouterClient } from "@orpc/server";
import {
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { GOOGLE_REQUEST_TIMEOUT_MS } from "./google-search-console";
import { seoContractRouter } from "./seo";

const mocks = vi.hoisted(() => ({ getAppById: vi.fn() }));

vi.mock("@tedix/db/queries/app-records", () => ({
	getAppById: mocks.getAppById,
	updateApp: vi.fn(),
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
		vi.restoreAllMocks();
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
});
