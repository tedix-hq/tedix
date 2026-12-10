import { describe, expect, it } from "vite-plus/test";
import { buildDeliveryUrl, extractImageId } from "./cf-images";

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
