import { describe, expect, it } from "vite-plus/test";
import { authoredDiscoveryResponse } from "../templates/tedix/src/lib/authored-discovery";

describe("authored discovery", () => {
	it("serves authored text verbatim and keeps an absent or blank override on the native index", async () => {
		const text = "# Example site\n\n[Docs](https://docs.example.test/)\n";
		const response = authoredDiscoveryResponse(text)!;
		expect(await response.text()).toBe(text);
		expect(response.headers.get("content-type")).toBe(
			"text/markdown; charset=utf-8",
		);
		expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
		expect(authoredDiscoveryResponse(undefined)).toBeNull();
		expect(authoredDiscoveryResponse(" \n")).toBeNull();
	});
});
