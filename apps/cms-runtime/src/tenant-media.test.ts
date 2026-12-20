import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { Env } from "./env";
import { imageTransformResponse } from "./tenant-media";

afterEach(() => vi.restoreAllMocks());

const org = {
	slug: "acme",
	publicPathPrefix: null,
	r2BucketName: "fictional-media",
};
const imageUrl = new URL(
	"https://site.test/_image?href=/_emdash/api/media/file/hero.png&w=64&f=webp",
);

describe("native image transform proof", () => {
	it("attests output from the real Images binding chain", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("source", { headers: { "content-type": "image/png" } }),
		);
		const output = vi.fn(async () => ({
			response: () =>
				new Response("transformed", {
					headers: { "content-type": "image/webp" },
				}),
		}));
		const transform = vi.fn(() => ({ output }));
		const input = vi.fn(() => ({ transform }));
		const env = { IMAGES: { input } } as unknown as Env;
		const response = await imageTransformResponse(
			env,
			org,
			"fictional-account",
			"fictional-token",
			imageUrl,
		);
		expect(transform).toHaveBeenCalledWith({ width: 64 });
		expect(output).toHaveBeenCalledWith(
			expect.objectContaining({ format: "image/webp" }),
		);
		expect(response?.headers.get("X-Tedix-Image-Transform")).toBe("images");
		expect(await response?.text()).toBe("transformed");
	});

	it.each([
		["image/AVIF; charset=binary", false],
		["image/svg+xml", false],
		["image/png", true],
	])(
		"falls back quietly for unsupported %s (binding attempted: %s)",
		async (contentType, attemptsTransform) => {
			const cancel = vi.fn();
			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(new ReadableStream({ cancel }), {
					headers: { "content-type": contentType },
				}),
			);
			const error = Object.assign(new Error("Images rejected the input"), {
				code: 9520,
			});
			const output = vi.fn().mockRejectedValue(error);
			const input = vi.fn(() => ({ transform: () => ({ output }) }));
			const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
			const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
			const response = await imageTransformResponse(
				{ IMAGES: { input } } as unknown as Env,
				org,
				"fictional-account",
				"fictional-token",
				imageUrl,
			);
			expect(response).toBeNull();
			expect(input).toHaveBeenCalledTimes(attemptsTransform ? 1 : 0);
			expect(cancel).toHaveBeenCalledOnce();
			expect(errorLog).not.toHaveBeenCalled();
			expect(warning).not.toHaveBeenCalled();
		},
	);

	it("warns once when the cached transform and uncached retry both fail", async () => {
		const cancel = vi.fn();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(new ReadableStream({ cancel }), {
					headers: { "content-type": "image/png", etag: '"current"' },
				}),
		);
		const error = Object.assign(new Error("Images transform failed"), {
			code: 9424,
		});
		const output = vi.fn().mockRejectedValue(error);
		const input = vi.fn(() => ({ transform: () => ({ output }) }));
		const env = { IMAGES: { input } } as unknown as Env;
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

		const tryTransform = (etag?: string) =>
			imageTransformResponse(
				env,
				org,
				"fictional-account",
				"fictional-token",
				imageUrl,
				etag,
			);

		expect(await tryTransform('"current"')).toBeNull();
		expect(warning).not.toHaveBeenCalled();
		expect(await tryTransform()).toBeNull();
		expect(output).toHaveBeenCalledTimes(2);
		expect(cancel).toHaveBeenCalledTimes(2);
		expect(errorLog).not.toHaveBeenCalled();
		expect(warning).toHaveBeenCalledExactlyOnceWith(expect.any(String), error);
	});

	it.each([404, 503])(
		"handles an R2 %s without invoking Images",
		async (status) => {
			const cancel = vi.fn();
			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(new ReadableStream({ cancel }), { status }),
			);
			const input = vi.fn();
			const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
			const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
			const response = await imageTransformResponse(
				{ IMAGES: { input } } as unknown as Env,
				org,
				"fictional-account",
				"fictional-token",
				imageUrl,
			);
			if (status === 404) {
				expect(response?.status).toBe(404);
				expect(errorLog).not.toHaveBeenCalled();
			} else {
				expect(response).toBeNull();
				expect(errorLog).toHaveBeenCalledOnce();
			}
			expect(input).not.toHaveBeenCalled();
			expect(cancel).toHaveBeenCalledOnce();
			expect(warning).not.toHaveBeenCalled();
		},
	);
});
