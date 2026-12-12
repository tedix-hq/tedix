import { afterEach, expect, it, vi } from "vite-plus/test";
import type { SyncCatalogAppInput } from "@tedix/db/queries/catalog/upsert-sync";
import { CatalogSyncWorkflow } from "./catalog-sync-workflow";

vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class NonRetryableError extends Error {},
}));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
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
		new CatalogSyncWorkflow({} as ExecutionContext, env)[
			"normalizeCatalogAssetsForInput"
		](input);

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
