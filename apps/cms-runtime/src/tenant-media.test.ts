import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { Env } from "./env";
import { imageTransformResponse } from "./tenant-media";

afterEach(() => vi.restoreAllMocks());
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
			{ slug: "acme", publicPathPrefix: null, r2BucketName: "fictional-media" },
			"fictional-account",
			"fictional-token",
			new URL(
				"https://site.test/_image?href=%2F_emdash%2Fapi%2Fmedia%2Ffile%2Fhero.png&w=64&f=webp",
			),
		);
		expect(transform).toHaveBeenCalledWith({ width: 64 });
		expect(output).toHaveBeenCalledWith(
			expect.objectContaining({ format: "image/webp" }),
		);
		expect(response?.headers.get("X-Tedix-Image-Transform")).toBe("images");
		expect(await response?.text()).toBe("transformed");
	});

	it.each([
		["image/AVIF; charset=binary", false, false],
		["image/svg+xml", false, false],
		["image/png", true, false],
		["image/png", true, true],
	])(
		"cleans up %s when binding attempted=%s and unexpected failure=%s",
		async (contentType, attemptsTransform, unexpected) => {
			const cancel = vi.fn();
			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(new ReadableStream({ cancel }), {
					headers: { "content-type": contentType },
				}),
			);
			const error = Object.assign(new Error("Images rejected the input"), {
				code: unexpected ? 9424 : 9520,
			});
			const output = vi.fn().mockRejectedValue(error);
			const input = vi.fn(() => ({ transform: () => ({ output }) }));
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			const key = contentType.startsWith("image/AVIF") ? "hero.avif" : "hero";
			const response = await imageTransformResponse(
				{ IMAGES: { input } } as unknown as Env,
				{
					slug: "acme",
					publicPathPrefix: null,
					r2BucketName: "fictional-media",
				},
				"fictional-account",
				"fictional-token",
				new URL(
					`https://site.test/_image?href=/_emdash/api/media/file/${key}&w=64&f=webp`,
				),
			);
			expect(response).toBeNull();
			expect(input).toHaveBeenCalledTimes(attemptsTransform ? 1 : 0);
			expect(cancel).toHaveBeenCalledOnce();
			expect(log).toHaveBeenCalledTimes(unexpected ? 1 : 0);
		},
	);
});
