import { describe, expect, it } from "vite-plus/test";
import {
	hostedImageSrcSet,
	hostedImageVariantUrl,
	imageRenditionUrl,
	isRenditionableRaster,
	parseImageRenditionRequest,
} from "@tedix/api-contract/utils/image-renditions";
import {
	getImagesBinding,
	renditionDerivativeKey,
	transformRendition,
} from "./image-renditions";

describe("parseImageRenditionRequest", () => {
	it("accepts a preset width and defaults to webp", () => {
		expect(
			parseImageRenditionRequest("https://x.test/f/media?w=640&sig=abc"),
		).toEqual({ width: 640, format: "image/webp" });
	});

	it("honours an explicit preset format", () => {
		expect(parseImageRenditionRequest("https://x.test/f?w=96&f=avif")).toEqual({
			width: 96,
			format: "image/avif",
		});
	});

	it("rejects non-preset widths so the transform meter stays bounded", () => {
		expect(parseImageRenditionRequest("https://x.test/f?w=333")).toBeNull();
		expect(parseImageRenditionRequest("https://x.test/f")).toBeNull();
	});

	it("rejects a bad format with a valid width still kept at default", () => {
		expect(parseImageRenditionRequest("https://x.test/f?w=320&f=bmp")).toEqual({
			width: 320,
			format: "image/webp",
		});
	});
});

describe("imageRenditionUrl", () => {
	it("appends w to a signed relative URL without dropping the signature", () => {
		expect(imageRenditionUrl("/api/f/x/media?exp=1&sig=abc", 640)).toBe(
			"/api/f/x/media?exp=1&sig=abc&w=640",
		);
	});

	it("leaves local blob and data URLs untouched", () => {
		expect(imageRenditionUrl("blob:https://x.test/uuid", 640)).toBe(
			"blob:https://x.test/uuid",
		);
	});
});

describe("hostedImageVariantUrl / hostedImageSrcSet", () => {
	const url = "https://imagedelivery.net/hash123/image-1/public";

	it("replaces the variant segment with a flexible sized variant", () => {
		expect(hostedImageVariantUrl(url, 48)).toBe(
			"https://imagedelivery.net/hash123/image-1/w=48,h=48,fit=contain,format=auto",
		);
		expect(hostedImageVariantUrl(url, 96, "cover")).toBe(
			"https://imagedelivery.net/hash123/image-1/w=96,h=96,fit=cover,format=auto",
		);
	});

	it("emits density descriptors across the preset widths", () => {
		expect(hostedImageSrcSet(url)).toBe(
			"https://imagedelivery.net/hash123/image-1/w=48,h=48,fit=contain,format=auto 1x, " +
				"https://imagedelivery.net/hash123/image-1/w=96,h=96,fit=contain,format=auto 2x, " +
				"https://imagedelivery.net/hash123/image-1/w=192,h=192,fit=contain,format=auto 3x",
		);
	});

	it("returns null for non-hosted URLs", () => {
		expect(
			hostedImageVariantUrl("https://cdn.example.com/logo.png", 48),
		).toBeNull();
		expect(hostedImageSrcSet("https://cdn.example.com/logo.png")).toBeNull();
	});
});

describe("isRenditionableRaster", () => {
	it("covers the raster types and keeps svg out", () => {
		expect(isRenditionableRaster("image/png")).toBe(true);
		expect(isRenditionableRaster("image/jpeg")).toBe(true);
		expect(isRenditionableRaster("image/gif")).toBe(true);
		expect(isRenditionableRaster("image/svg+xml")).toBe(false);
		expect(isRenditionableRaster("application/pdf")).toBe(false);
	});
});

describe("renditionDerivativeKey", () => {
	it("binds the derivative to the source key, etag and preset", () => {
		expect(
			renditionDerivativeKey("tenant/ws/res/file.png", "abc123etag", {
				width: 640,
				format: "image/webp",
			}),
		).toBe("tenant/ws/res/file.png.renditions/640w-abc123etag.webp");
	});
});

describe("getImagesBinding", () => {
	it("is absent until the binding ships", () => {
		expect(getImagesBinding({})).toBeNull();
	});
});

describe("transformRendition", () => {
	const fakeImages = {
		input: () => ({
			transform: () => ({
				output: async (o: { format: string }) => ({
					response: () =>
						new Response(new Uint8Array([1, 2, 3]), {
							headers: { "Content-Type": o.format },
						}),
				}),
			}),
		}),
	} as unknown as ImagesBinding;

	it("returns transformed bytes and the negotiated content type", async () => {
		const out = await transformRendition(
			fakeImages,
			new Response(new Uint8Array([9])).body!,
			{
				width: 640,
				format: "image/webp",
			},
		);
		expect(out?.contentType).toBe("image/webp");
		expect(new Uint8Array(out!.bytes)).toEqual(new Uint8Array([1, 2, 3]));
	});
});
