import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	buildDeliveryUrl,
	deleteCfImage,
	extractImageId,
	getCfImage,
	importImageFromUrl,
	requestDirectUpload,
	uploadImageBytes,
} from "./cf-images";

const IMAGE_ID = "12345678-abcd-4abc-8def-1234567890ab";
const PATH = `/fake-account-hash/${IMAGE_ID}/public`;

describe("extractImageId", () => {
	it("accepts a Cloudflare Images delivery URL", () => {
		expect(
			extractImageId(buildDeliveryUrl("fake-account-hash", IMAGE_ID)),
		).toBe(IMAGE_ID);
	});

	it.each([
		["suffix lookalike", `https://imagedelivery.net.example.test${PATH}`],
		["prefix lookalike", `https://fakeimagedelivery.net${PATH}`],
		["hostname in userinfo", `https://imagedelivery.net@example.test${PATH}`],
		[
			"query-only match",
			`https://example.test/?image=https://imagedelivery.net${PATH}`,
		],
		["HTTP", `http://imagedelivery.net${PATH}`],
		["extra path prefix", `https://imagedelivery.net/extra${PATH}`],
		[
			"non-hex ID",
			buildDeliveryUrl("fake-account-hash", "not-a-cloudflare-image-id"),
		],
	])("rejects %s", (_label, url) => {
		expect(extractImageId(url)).toBeNull();
	});
});

describe("Images API requests", () => {
	const env = {
		CF_ACCOUNT_ID: "account",
		CF_IMAGES_TOKEN: "token",
		CF_ACCOUNT_HASH: "hash",
	};

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each([getCfImage, deleteCfImage])(
		"%s rejects IDs with path separators before fetching",
		async (call) => {
			const fetchMock = vi.fn();
			vi.stubGlobal("fetch", fetchMock);

			await expect(call(env, "folder/image")).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			expect(fetchMock).not.toHaveBeenCalled();
		},
	);

	it.each([
		["direct_upload", () => requestDirectUpload(env)],
		[
			"upload",
			() =>
				uploadImageBytes(env, new ArrayBuffer(1), {
					filename: "a.png",
					contentType: "image/png",
				}),
		],
		[
			"import from url",
			() => importImageFromUrl(env, "https://example.test/a.png"),
		],
		["get image", () => getCfImage(env, IMAGE_ID)],
		["delete image", () => deleteCfImage(env, IMAGE_ID)],
	])(
		"%s fails as SERVICE_UNAVAILABLE when fetch never resolves",
		async (_label, call) => {
			const timeouts: number[] = [];
			vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
				timeouts.push(ms);
				const controller = new AbortController();
				setTimeout(
					() => controller.abort(new DOMException("timed out", "TimeoutError")),
					20,
				);
				return controller.signal;
			});
			vi.stubGlobal(
				"fetch",
				(_url: unknown, init?: RequestInit) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () =>
							reject(init.signal?.reason),
						);
					}),
			);

			const started = Date.now();
			await expect(call()).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
			});
			expect(Date.now() - started).toBeLessThan(1000);
			expect(timeouts).toHaveLength(1);
		},
	);

	it.each([
		["an HTML 502 page", "<html><body>Bad Gateway</body></html>", 502],
		["a JSON null 503", "null", 503],
	])("get image reports the status for %s", async (_label, body, status) => {
		vi.stubGlobal("fetch", async () => new Response(body, { status }));
		await expect(getCfImage(env, IMAGE_ID)).rejects.toThrow(
			`Cloudflare Images get image failed: ${status}`,
		);
	});
});
