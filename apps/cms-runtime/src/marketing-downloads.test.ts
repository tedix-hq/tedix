import { describe, expect, it } from "vite-plus/test";
import { serveCliDownload } from "./marketing-downloads";

function bucket(entries: Record<string, string>): R2Bucket {
	const read = async (key: string, options?: R2GetOptions) => {
		const text = entries[key];
		if (text === undefined) return null;
		const bytes = new TextEncoder().encode(text);
		const range = options?.range;
		const start = range && "offset" in range ? (range.offset ?? 0) : 0;
		const length = range && "length" in range ? range.length : undefined;
		return {
			size: bytes.length,
			httpEtag: '"etag-1"',
			writeHttpMetadata() {},
			body: new Response(bytes.slice(start, start + (length ?? bytes.length)))
				.body,
			json: async () => JSON.parse(text),
		};
	};
	return {
		head: read,
		get: read,
	} as unknown as R2Bucket;
}

function download(store: R2Bucket, path: string, init?: RequestInit) {
	return serveCliDownload(
		new Request(`https://downloads.tedix.dev/${path}`, init),
		store,
		"downloads.tedix.dev",
	);
}

describe("serveCliDownload", () => {
	it("ignores non-download hosts", async () => {
		const response = await serveCliDownload(
			new Request("https://tedix.dev/latest.json"),
			bucket({}),
			"downloads.tedix.dev",
		);
		expect(response).toBeNull();
	});

	it("serves immutable release objects with integrity-friendly headers", async () => {
		const key = "releases/0.1.0/tedix-0.1.0-darwin-arm64";
		const response = await download(bucket({ [key]: "payload" }), key);
		expect(response?.status).toBe(200);
		expect(response?.headers.get("Cache-Control")).toContain("immutable");
		expect(response?.headers.get("ETag")).toBe('"etag-1"');
		expect(response?.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(await response?.text()).toBe("payload");
	});

	it("keeps stable and beta pointers mutable and omits the body on HEAD", async () => {
		const latest = '{"version":"0.1.0"}';
		const beta = '{"version":"0.3.0-beta.1"}';
		const store = bucket({ "latest.json": latest, "beta.json": beta });
		const head = await download(store, "latest.json", { method: "HEAD" });
		const get = await download(store, "beta.json");
		for (const response of [head, get]) {
			expect(response?.status).toBe(200);
			expect(response?.headers.get("Cache-Control")).toContain(
				"must-revalidate",
			);
		}
		expect(head?.headers.get("Content-Length")).toBe(String(latest.length));
		expect(head?.body).toBeNull();
		expect(await get?.text()).toBe(beta);
	});

	it("serves valid byte ranges and rejects invalid ranges", async () => {
		const key = "releases/0.1.0/tedix-0.1.0-linux-x64";
		const store = bucket({ [key]: "payload" });
		const partial = await download(store, key, {
			headers: { Range: "bytes=2-5" },
		});
		expect(partial?.status).toBe(206);
		expect(partial?.headers.get("Content-Range")).toBe("bytes 2-5/7");
		expect(await partial?.text()).toBe("yloa");

		const invalid = await download(store, key, {
			headers: { Range: "bytes=99-100" },
		});
		expect(invalid?.status).toBe(416);
		expect(invalid?.headers.get("Content-Range")).toBe("bytes */7");
	});

	it("redirects the stable desktop links to the release latest.json names", async () => {
		const files = bucket({
			"desktop/latest.json": '{"version":"0.1.33"}',
			"desktop/releases/0.1.33/Tedix-0.1.33-darwin-arm64.dmg": "installer",
			"desktop/releases/0.1.33/Tedix-0.1.33-darwin-x64.zip": "archive",
		});
		for (const [arch, extension] of [
			["arm64", "dmg"],
			["x64", "zip"],
		]) {
			const response = await download(
				files,
				`desktop/latest/Tedix-darwin-${arch}.${extension}`,
			);
			expect(response?.status).toBe(302);
			expect(response?.headers.get("Location")).toBe(
				`https://downloads.tedix.dev/desktop/releases/0.1.33/Tedix-0.1.33-darwin-${arch}.${extension}`,
			);
			expect(response?.headers.get("Cache-Control")).toBe("no-store");
		}
	});

	it("answers 404 for a stable desktop link without a valid published release", async () => {
		const path = "desktop/latest/Tedix-darwin-arm64.zip";
		const unpublished = bucket({
			"desktop/latest.json": '{"version":"0.1.33"}',
			"desktop/releases/0.1.33/Tedix-0.1.33-darwin-x64.zip": "archive",
		});
		const unsafe = bucket({
			"desktop/latest.json": '{"version":"../0.1.33"}',
			"desktop/releases/../0.1.33/Tedix-../0.1.33-darwin-arm64.zip": "archive",
		});
		for (const store of [bucket({}), unsafe, unpublished]) {
			expect((await download(store, path))?.status).toBe(404);
		}
		expect(
			(await download(unpublished, "desktop/latest/Tedix-linux-x64.zip"))
				?.status,
		).toBe(404);
	});

	it("rejects listing, traversal, writes, and missing objects", async () => {
		const store = bucket({
			private: "secret",
			"releases/..%2Fprivate": "secret",
		});
		for (const path of [
			"",
			"private",
			"releases/..%2Fprivate",
			"releases/missing",
		]) {
			expect((await download(store, path))?.status).toBe(404);
		}
		expect(
			(await download(store, "latest.json", { method: "POST" }))?.status,
		).toBe(405);
	});
});
