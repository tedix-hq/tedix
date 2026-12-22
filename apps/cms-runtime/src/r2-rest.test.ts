import { describe, expect, it } from "vite-plus/test";
import { r2RestHeaders } from "./r2-rest";

describe("r2RestHeaders", () => {
	it("names the bucket jurisdiction so EU buckets are found", () => {
		const headers = new Headers(r2RestHeaders("eu-token", "eu"));
		expect(headers.get("Authorization")).toBe("Bearer eu-token");
		expect(headers.get("cf-r2-jurisdiction")).toBe("eu");
	});

	it("sends no jurisdiction header for default-jurisdiction buckets", () => {
		const headers = new Headers(
			r2RestHeaders("t", undefined, { "Content-Type": "image/png" }),
		);
		expect(headers.has("cf-r2-jurisdiction")).toBe(false);
		expect(headers.get("Authorization")).toBe("Bearer t");
		expect(headers.get("Content-Type")).toBe("image/png");
	});
});
