import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	assertSourceMediaMatches,
	copyAndVerifyMediaObject,
	inventoryMedia,
	listMediaPage,
	restoreSourceMediaObject,
} from "./tenant-media-backup";

const source = { accountId: "a", token: "t", slug: "site" };
const listingUrl =
	"https://api.cloudflare.com/client/v4/accounts/a/r2/buckets/tedix-cms-media-site/objects";
const objectUrl = `${listingUrl}/photos%2Fimage.png`;
const backupKey = "recovery/site/capture/media/photos%2Fimage.png";
const bytes = new Uint8Array([1, 2, 3]);
const changed = new Uint8Array([1, 2, 4]);
const object = { key: "photos/image.png", size: bytes.length, etag: "source" };
const metadata = {
	contentType: "image/png",
	cacheControl: "public, max-age=60",
	contentDisposition: 'inline; filename="image.png"',
	contentEncoding: "identity",
	contentLanguage: "en",
};
const headers = {
	"content-type": "image/png",
	"cache-control": "public, max-age=60",
	"content-disposition": 'inline; filename="image.png"',
	"content-encoding": "identity",
	"content-language": "en",
};

function restoreFixture(contents: Uint8Array<ArrayBuffer> = bytes) {
	const record = {
		...object,
		size: contents.length,
		...metadata,
		sha256: createHash("sha256").update(contents).digest("hex"),
	};
	const savedObject = (body = contents, etag = "backup") => ({
		size: body.length,
		etag,
		httpMetadata: metadata,
		body: new Response(body).body,
	});
	const get = vi.fn(async (key: string) =>
		key === backupKey ? savedObject() : null,
	);
	const args = {
		...source,
		record,
		backup: { get } as unknown as R2Bucket,
		backupKey,
	};
	return { args, get, savedObject };
}

function listing(result = [object], cursor?: string) {
	return Response.json({
		success: true,
		result,
		result_info: { is_truncated: cursor !== undefined, cursor },
	});
}

function stubFetch(
	handler: (url: string | URL, init?: RequestInit) => Promise<Response>,
) {
	const fetchMock = vi.fn(handler);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

describe("private CMS media backup", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("sends the requested cursor and enforces the caller's page limit", async () => {
		const fetchMock = stubFetch(async () =>
			listing([object, { ...object, key: "other.png" }]),
		);
		await expect(listMediaPage({ ...source, pageSize: 101 })).rejects.toThrow(
			"page size invalid",
		);
		expect(fetchMock).not.toHaveBeenCalled();
		await expect(
			listMediaPage({ ...source, cursor: "next", pageSize: 1 }),
		).rejects.toThrow("exceeded requested size");
		const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
		expect(url.searchParams.get("per_page")).toBe("1");
		expect(url.searchParams.get("cursor")).toBe("next");
	});

	it("aborts a stalled listing at its deadline", async () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(10));
		stubFetch(async (_url, init) => {
			const signal = init?.signal;
			return new Promise<Response>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			});
		});
		await expect(listMediaPage(source)).rejects.toMatchObject({
			name: "TimeoutError",
		});
	});

	it("rejects duplicate source keys across inventory pages", async () => {
		stubFetch(async () => listing()).mockImplementationOnce(async () =>
			listing([object], "next"),
		);
		await expect(inventoryMedia(source)).rejects.toThrow("duplicate keys");
	});

	it("rejects a repeated cursor during full source parity", async () => {
		stubFetch(async () => listing([object], "same"));
		await expect(
			assertSourceMediaMatches({ ...source, records: [] }),
		).rejects.toThrow("cursor did not advance");
	});

	it("streams a large restore into the tenant bucket with its original metadata", async () => {
		const contents = new Uint8Array(2 * 1024 * 1024 + 17);
		contents.set(bytes, contents.length - bytes.length);
		const { args } = restoreFixture(contents);
		let stored: ArrayBuffer | undefined;
		let storedHeaders: Headers | undefined;
		stubFetch(async (url, init) => {
			if (String(url) !== objectUrl) return new Response(null, { status: 404 });
			if (init?.method === "PUT") {
				expect(init.body).toBeInstanceOf(ReadableStream);
				stored = await new Response(init.body).arrayBuffer();
				storedHeaders = new Headers(init.headers);
				return new Response(null);
			}
			return new Response(stored, { headers: storedHeaders });
		});
		await restoreSourceMediaObject(args);
		for (const [name, value] of Object.entries(headers)) {
			expect(storedHeaders?.get(name)).toBe(value);
		}
	});

	it.each([
		{
			contents: changed,
			etag: "backup",
			error: "backup object digest mismatch",
		},
		{
			contents: bytes,
			etag: "replacement",
			error: "backup changed before restore",
		},
	])("does not upload after a $error", async ({ contents, etag, error }) => {
		const { args, get, savedObject } = restoreFixture();
		get
			.mockResolvedValueOnce(savedObject(contents))
			.mockResolvedValueOnce(savedObject(contents, etag));
		const fetchMock = stubFetch(async () => new Response(null));
		await expect(restoreSourceMediaObject(args)).rejects.toThrow(error);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("stops streaming when the source rejects PUT without reading", async () => {
		const { args } = restoreFixture(new Uint8Array(2 * 1024 * 1024));
		stubFetch(async () => new Response(null, { status: 503 }));
		await expect(restoreSourceMediaObject(args)).rejects.toThrow(
			"media restore failed: 503",
		);
	});

	it("reports a lost PUT response and lets the caller verify the committed object", async () => {
		const { args } = restoreFixture();
		let stored: ArrayBuffer | undefined;
		let storedHeaders: Headers | undefined;
		stubFetch(async (url, init) => {
			if (init?.method === "PUT") {
				expect(stored).toBeUndefined();
				stored = await new Response(init.body).arrayBuffer();
				storedHeaders = new Headers(init.headers);
				throw new Error("connection lost after commit");
			}
			if (new URL(url).pathname === new URL(listingUrl).pathname) {
				return listing(stored ? [{ ...object, etag: "restored" }] : []);
			}
			return new Response(stored, { headers: storedHeaders });
		});
		await expect(restoreSourceMediaObject(args)).rejects.toThrow(
			"connection lost after commit",
		);
		await assertSourceMediaMatches({ ...source, records: [args.record] });
	});

	it("rejects a restored object with changed HTTP metadata", async () => {
		const { args } = restoreFixture();
		stubFetch(async (_url, init) => {
			if (init?.method === "PUT") {
				await new Response(init.body).arrayBuffer();
				return new Response(null);
			}
			return new Response(bytes, {
				headers: { ...headers, "cache-control": "private" },
			});
		});
		await expect(restoreSourceMediaObject(args)).rejects.toThrow(
			"restored media metadata mismatch",
		);
	});

	it("rejects a same-size source replacement after a verified copy", async () => {
		const fetchMock = stubFetch(async (url) =>
			String(url) === objectUrl
				? new Response(bytes, { headers })
				: new Response(null, { status: 404 }),
		);
		const stored = new Map<string, ArrayBuffer>();
		const destination = {
			async put(key: string, stream: ReadableStream) {
				const data = await new Response(stream).arrayBuffer();
				stored.set(key, data);
				return { size: data.byteLength };
			},
			async get(key: string) {
				const data = stored.get(key);
				return data && { size: data.byteLength, body: new Response(data).body };
			},
		};
		const record = await copyAndVerifyMediaObject({
			...source,
			object,
			destination: destination as unknown as R2Bucket,
			destinationKey: backupKey,
		});
		expect(stored.has(backupKey)).toBe(true);
		expect(record.sha256).toBe(
			createHash("sha256").update(bytes).digest("hex"),
		);
		fetchMock
			.mockResolvedValueOnce(listing())
			.mockResolvedValueOnce(new Response(changed, { headers }));
		await expect(
			assertSourceMediaMatches({ ...source, records: [record] }),
		).rejects.toThrow("media bytes drifted");
	});

	it("waits for the backup write to settle after the source stream fails", async () => {
		const sourceError = new Error("source connection lost");
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(sourceError);
			},
		});
		stubFetch(async () => new Response(body));
		let writeSettled = false;
		const destination = {
			async put(_key: string, stream: ReadableStream) {
				try {
					await new Response(stream).arrayBuffer();
				} finally {
					// Let the pipe reject before the destination finishes unwinding.
					await new Promise((resolve) => setTimeout(resolve, 0));
					writeSettled = true;
				}
			},
		};
		await expect(
			copyAndVerifyMediaObject({
				...source,
				object,
				destination: destination as unknown as R2Bucket,
				destinationKey: backupKey,
			}),
		).rejects.toBe(sourceError);
		expect(writeSettled).toBe(true);
	});
});
