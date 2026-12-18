import { describe, it, expect, vi } from "vite-plus/test";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { presentationImageDimensions } from "./ooxml/presentation-image";
import { prepareOsPptxImages } from "./os-pptx-images";
const webp = "data:image/webp;base64,UklGRgAAAABXRUJQ";
const content = OsOutputContentSchema.parse({
	kind: "presentation",
	slides: [],
	deck: {
		activeSlideId: "s",
		slides: [
			{
				id: "s",
				name: "Slide",
				backgroundImage: webp,
				elements: [
					{
						id: "logo",
						type: "image",
						src: webp,
						x: 100,
						y: 100,
						width: 240,
						height: 60,
						style: {},
					},
					{
						id: "copy",
						type: "image",
						src: webp,
						x: 400,
						y: 100,
						width: 240,
						height: 60,
						style: {},
					},
				],
			},
		],
	},
});

describe("PPTX image sizing", () => {
	it("reads dimensions from non-base64 SVG data URLs", () => {
		const svg = '<svg width="10" height="20"/>';
		expect(
			presentationImageDimensions(`data:image/svg+xml;utf8,${svg}`),
		).toEqual({ width: 10, height: 20 });
		expect(
			presentationImageDimensions(
				`data:image/svg+xml,${encodeURIComponent(svg)}`,
			),
		).toEqual({ width: 10, height: 20 });
		expect(
			presentationImageDimensions(
				'data:image/svg+xml,<svg viewBox="0,0,10,20"/>',
			),
		).toEqual({ width: 10, height: 20 });
	});

	it("falls back to unknown dimensions for undecodable data URLs", () => {
		expect(
			presentationImageDimensions("data:image/png;base64,%%%"),
		).toBeUndefined();
		expect(
			presentationImageDimensions("data:image/svg+xml,%FF"),
		).toBeUndefined();
	});
});

describe("PPTX WebP conversion", () => {
	it("rejects failed rasterization instead of dropping the logo", async () => {
		const quickAction = vi.fn().mockResolvedValue(
			new Response("not an image", {
				headers: { "content-type": "text/html" },
			}),
		);
		await expect(prepareOsPptxImages(content, { quickAction })).rejects.toThrow(
			"invalid PNG",
		);
	});
});
