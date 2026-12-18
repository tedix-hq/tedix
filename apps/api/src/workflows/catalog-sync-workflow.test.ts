import { afterEach, expect, it, vi } from "vite-plus/test";
import { NonRetryableError } from "cloudflare:workflows";
import type { DbClient } from "@tedix/db/client";
import type { SyncCatalogAppInput } from "@tedix/db/queries/catalog/upsert-sync";
import { normalizeCatalogAssetsForInput } from "./catalog-assets";
import { readR2Json } from "./catalog-sync-files";
import {
	captureSnapshotArchive,
	markUnchangedListingsSeen,
	syncSnapshotBatch,
} from "./catalog-sync-snapshot";

vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class NonRetryableError extends Error {},
}));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function storedR2Json(body: string): CloudflareEnv {
	return {
		R2_BUCKET: { get: async () => new Response(body) },
	} as unknown as CloudflareEnv;
}

it.each(["not json", "null", "[]", "42"])(
	"fails an R2 catalog file containing %s with a path-specific non-retryable error",
	async (body) => {
		const path = "catalog/registry_servers.json";
		const result = readR2Json(storedR2Json(body), path);
		await expect(result).rejects.toBeInstanceOf(NonRetryableError);
		await expect(result).rejects.toThrow(path);
	},
);

it("fails the capture step without retrying when the stored archive is null", async () => {
	const env = storedR2Json("null");
	const capture = captureSnapshotArchive(env, {
		snapshotKey: "snapshot.json",
		provenanceKey: "supplier",
		owner: "example",
		feed: "example",
		captureUrl: "https://supplier.example",
		captureExpression: "() => ({})",
		browser: {} as Fetcher,
		inputHash: "hash",
	});
	await expect(capture).rejects.toBeInstanceOf(NonRetryableError);
	await expect(capture).rejects.toThrow("Snapshot archive is malformed");
});

it("rejects malformed changed and unchanged parts before the database is used", async () => {
	const db = {} as DbClient;
	const env = storedR2Json("[null]");
	const results = [
		syncSnapshotBatch(env, db, "snapshot.json", "supplier", 0),
		markUnchangedListingsSeen(env, db, "snapshot.json", 0, []),
	];
	await Promise.all(
		results.map(async (result) => {
			await expect(result).rejects.toBeInstanceOf(NonRetryableError);
			await expect(result).rejects.toThrow("Snapshot archive is malformed");
		}),
	);
});

it("reuses unavailable snapshot logos and favicons across runs and tries a changed logo URL", async () => {
	const missingLogo = "https://source.example/first/logo.png";
	const newLogo = "https://source.example/next/logo.svg";
	const favicon =
		"https://www.google.com/s2/favicons?domain=app.example&sz=256";
	const fetchAsset = vi.fn(async (url: string) => {
		if (url === missingLogo) return new Response(null, { status: 403 });
		if (url === favicon) return new Response(null, { status: 404 });
		return new Response(new Uint8Array(64), {
			headers: { "content-type": "image/svg+xml" },
		});
	});
	vi.stubGlobal("fetch", fetchAsset);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const objects = new Map<string, Record<string, string> | undefined>();
	const env = {
		ASSETS_URL: "https://assets.example",
		R2_BUCKET: {
			async list({ prefix }: { prefix: string }) {
				return {
					objects: Array.from(objects, ([key, customMetadata]) => ({
						key,
						customMetadata,
					})).filter(({ key }) => key.startsWith(prefix)),
				};
			},
			async put(key: string, _body: unknown, options: R2PutOptions) {
				objects.set(key, options.customMetadata);
			},
		},
	} as unknown as CloudflareEnv;
	const app = {
		source: "claude",
		sourceAppId: "example",
		name: "Example",
		connectorType: "mcp",
		website: "https://app.example",
		logoUrl: missingLogo,
	} satisfies SyncCatalogAppInput;
	const normalize = (input: SyncCatalogAppInput) =>
		normalizeCatalogAssetsForInput(env, input);

	expect((await normalize(app)).logoUrl).toBeNull();
	expect((await normalize(app)).logoUrl).toBeNull();
	expect((await normalize({ ...app, logoUrl: newLogo })).logoUrl).toBe(
		"https://assets.example/app_catalog/claude/example/logo.svg",
	);
	expect(fetchAsset.mock.calls.map(([url]) => url)).toEqual([
		missingLogo,
		favicon,
		newLogo,
	]);
	expect(warn).not.toHaveBeenCalled();
});

it("reports normalized when all four selected screenshots are copied from six URLs", async () => {
	const fetchAsset = vi.fn(async () => new Response(new Uint8Array(64)));
	vi.stubGlobal("fetch", fetchAsset);
	const env = {
		ASSETS_URL: "https://assets.example",
		R2_BUCKET: {
			list: async () => ({ objects: [] }),
			put: vi.fn(),
		},
	} as unknown as CloudflareEnv;
	const screenshots = Array.from(
		{ length: 6 },
		(_, index) => `https://source.example/${index + 1}.png`,
	);

	const result = await normalizeCatalogAssetsForInput(env, {
		source: "claude",
		sourceAppId: "example",
		name: "Example",
		connectorType: "mcp",
		screenshots,
	});

	expect(fetchAsset).toHaveBeenCalledTimes(4);
	expect(result.screenshots).toHaveLength(4);
	expect(result.rawData?.quality).toMatchObject({
		screenshotStatus: "normalized",
		screenshotCount: 4,
	});
});

it.each([
	{ contentLength: "50000000", expectedReads: 0 },
	{ contentLength: "1000000", expectedReads: 9 },
	{ contentLength: null, expectedReads: 9 },
])(
	"rejects a 50 MB logo with Content-Length $contentLength after $expectedReads reads",
	async ({ contentLength, expectedReads }) => {
		const chunk = new Uint8Array(1_000_000);
		let reads = 0;
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					controller.enqueue(chunk);
					if (++reads === 50) controller.close();
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
		const headers = new Headers({ "content-type": "image/png" });
		if (contentLength !== null) headers.set("content-length", contentLength);
		vi.stubGlobal("fetch", async () => new Response(body, { headers }));
		const put = vi.fn();
		const env = {
			ASSETS_URL: "https://assets.example",
			R2_BUCKET: { list: async () => ({ objects: [] }), put },
		} as unknown as CloudflareEnv;

		const result = await normalizeCatalogAssetsForInput(env, {
			source: "claude",
			sourceAppId: "example",
			name: "Example",
			connectorType: "mcp",
			logoUrl: "https://source.example/logo.png",
		});

		expect(result.logoUrl).toBeNull();
		expect(result.rawData?.quality).toMatchObject({ logoStatus: "invalid" });
		expect(reads).toBe(expectedReads);
		expect(cancel).toHaveBeenCalledOnce();
		expect(put).not.toHaveBeenCalled();
	},
);
