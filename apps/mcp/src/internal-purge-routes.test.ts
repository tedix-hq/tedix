import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const { purgeAggregateSurfaceCaches, purgeAppResolutionCacheKeys } = vi.hoisted(
	() => ({
		purgeAggregateSurfaceCaches: vi.fn(),
		purgeAppResolutionCacheKeys: vi.fn(),
	}),
);

vi.mock("./aggregate-surface-cache-purge", () => ({
	purgeAggregateSurfaceCaches,
}));
vi.mock("./resolution-cache", () => ({ purgeAppResolutionCacheKeys }));

import { handleInternalRoutes } from "./internal-routes";

const APP_ID = "0b6f8f2e-5d7c-4a54-9a1e-3f1c2d4b5a6e";
const SECRET = "bucket-secret-detail";
const env = {} as CloudflareEnv;

function call(
	path: string,
	body: unknown,
	ctx: { cache?: { purge: unknown } } = {},
) {
	const url = new URL(`https://mcp.tedix.tech${path}`);
	return handleInternalRoutes(
		new Request(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			body: typeof body === "string" ? body : JSON.stringify(body),
		}),
		url,
		env,
		ctx as unknown as ExecutionContext,
	);
}

function loggedEvents(spy: { mock: { calls: unknown[][] } }) {
	return spy.mock.calls.map((args) => JSON.stringify(args));
}

describe("internal purge routes", () => {
	let consoleError: ReturnType<typeof vi.spyOn>;
	let consoleWarn: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.clearAllMocks();
		consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "info").mockImplementation(() => {});
		purgeAppResolutionCacheKeys.mockResolvedValue({
			localEntries: 0,
			r2Deleted: 0,
		});
	});
	afterEach(() => vi.restoreAllMocks());

	it("returns 500 and logs a content-free event when the aggregate purge throws", async () => {
		purgeAggregateSurfaceCaches.mockRejectedValue(new Error(SECRET));
		const response = await call("/__internal/purge-aggregate-cache", {});
		expect(response?.status).toBe(500);
		expect(await response?.json()).toEqual({
			ok: false,
			error: "purge_failed",
		});
		const logs = loggedEvents(consoleError);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("internal.purge_aggregate_cache_failed");
		expect(logs[0]).not.toContain(SECRET);
	});

	it("returns 200 when the aggregate purge succeeds", async () => {
		purgeAggregateSurfaceCaches.mockResolvedValue({
			deleted: 2,
			l2Deleted: 1,
			localEntries: 3,
			activationEpoch: "e1",
		});
		const response = await call("/__internal/purge-aggregate-cache", {});
		expect(response?.status).toBe(200);
		expect(await response?.json()).toMatchObject({ ok: true, r2Deleted: 2 });
	});

	it.each([
		["invalid JSON", "{not json"],
		["missing appId", {}],
		["non-UUID appId", { appId: "app-1" }],
		["non-array keys", { appId: APP_ID, appResolutionKeys: "custom:x" }],
		["non-string key", { appId: APP_ID, appResolutionKeys: [1] }],
	])("returns 400 for discovery purge input: %s", async (_name, body) => {
		const purge = vi.fn();
		const response = await call("/__internal/purge-discovery-cache", body, {
			cache: { purge },
		});
		expect(response?.status).toBe(400);
		expect(purge).not.toHaveBeenCalled();
		expect(purgeAppResolutionCacheKeys).not.toHaveBeenCalled();
		expect(loggedEvents(consoleWarn)[0]).toContain(
			"internal.purge_discovery_cache_invalid",
		);
	});

	it("returns 500 and logs a content-free event when the discovery purge throws", async () => {
		const response = await call(
			"/__internal/purge-discovery-cache",
			{ appId: APP_ID, appResolutionKeys: ["custom:example.com"] },
			{ cache: { purge: vi.fn().mockRejectedValue(new Error(SECRET)) } },
		);
		expect(response?.status).toBe(500);
		expect(await response?.json()).toEqual({
			ok: false,
			error: "purge_failed",
		});
		const logs = loggedEvents(consoleError);
		expect(logs[0]).toContain("internal.purge_discovery_cache_failed");
		expect(logs[0]).not.toContain(SECRET);
	});

	it("returns 502 when the cache reports the purge did not succeed", async () => {
		const response = await call(
			"/__internal/purge-discovery-cache",
			{ appId: APP_ID },
			{ cache: { purge: vi.fn().mockResolvedValue({ success: false }) } },
		);
		expect(response?.status).toBe(502);
		expect(await response?.json()).toMatchObject({ ok: false });
		expect(loggedEvents(consoleError)[0]).toContain(
			"internal.purge_discovery_cache_failed",
		);
	});

	it("purges discovery and resolution keys for valid input", async () => {
		const purge = vi.fn().mockResolvedValue({ success: true });
		const response = await call(
			"/__internal/purge-discovery-cache",
			{ appId: APP_ID, appResolutionKeys: ["custom:example.com"] },
			{ cache: { purge } },
		);
		expect(response?.status).toBe(200);
		expect(await response?.json()).toMatchObject({
			ok: true,
			discoveryPurged: true,
		});
		expect(purge).toHaveBeenCalledWith({ tags: [`app:${APP_ID}`] });
		expect(purgeAppResolutionCacheKeys).toHaveBeenCalledWith(env, [
			"custom:example.com",
		]);
	});
});
