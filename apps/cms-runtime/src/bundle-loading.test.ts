import { describe, expect, test, vi } from "vite-plus/test";
import { loadBundleModules } from "./tenant-bundles";

const prefix = "acme/v1/";
const key = `${prefix}__tedix_packed_bundle.json.gz`;
const bundle = {
	mainModule: "entry.mjs",
	modules: {
		"entry.mjs": { js: "export default 1;" },
		"chunks/a.mjs": { js: "export const a = 2;" },
	},
};

async function gzip(text: string) {
	return new Response(
		new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
	).arrayBuffer();
}

function store(compressed: ArrayBuffer | null) {
	const get = vi.fn(async () =>
		compressed === null ? null : new Response(compressed),
	);
	const put = vi.fn();
	return { env: { TENANT_BUNDLES: { get, put } }, get, put };
}

async function expectRejected(bytes: ArrayBuffer | null, reason: RegExp) {
	const { env, get, put } = store(bytes);
	await expect(loadBundleModules(env as never, prefix)).rejects.toThrow(reason);
	expect(get).toHaveBeenCalledExactlyOnceWith(key);
	expect(put).not.toHaveBeenCalled();
}

describe("CMS compressed bundle loading", () => {
	test("loads all modules from one compressed object without writing", async () => {
		const { env, get, put } = store(await gzip(JSON.stringify(bundle)));
		expect(await loadBundleModules(env as never, prefix)).toEqual(bundle);
		expect(get).toHaveBeenCalledExactlyOnceWith(key);
		expect(put).not.toHaveBeenCalled();
	});

	test("fails explicitly when the compressed object is missing", async () => {
		await expectRejected(null, /missing/);
	});

	test("rejects invalid gzip", async () => {
		await expectRejected(new Uint8Array([0, 1, 2]).buffer, /unreadable/);
	});

	test("rejects invalid JSON inside valid gzip", async () => {
		await expectRejected(await gzip("{"), /unreadable/);
	});

	test.each([
		{ ...bundle, mainModule: "missing.mjs" },
		{ mainModule: "entry.mjs", modules: { "entry.mjs": { js: 1 } } },
		{ ...bundle, modules: { ...bundle.modules, "chunks/a.mjs": null } },
	])("rejects a malformed bundle: %j", async (value) => {
		await expectRejected(await gzip(JSON.stringify(value)), /malformed/);
	});
});
