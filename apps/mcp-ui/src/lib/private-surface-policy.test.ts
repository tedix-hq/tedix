import { expect, it } from "vite-plus/test";
import { applyPrivateSurfaceRobotsPolicy } from "./private-surface-policy";

it("restricts crawlers without losing the widget's HTML content type", () => {
	const headers = new Headers({ "Content-Type": "text/html" });

	applyPrivateSurfaceRobotsPolicy(headers);

	const directives = headers
		.get("X-Robots-Tag")
		?.toLowerCase()
		.split(/\s*,\s*/);
	expect(directives).toEqual(
		expect.arrayContaining(["noindex", "nofollow", "noarchive"]),
	);
	expect(headers.get("Content-Type")).toBe("text/html");
});
