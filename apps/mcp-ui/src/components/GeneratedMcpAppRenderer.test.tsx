import { describe, expect, it } from "vite-plus/test";
import {
	generatedMcpAppDocument,
	generatedMcpAppPayloadFrom,
} from "./GeneratedMcpAppRenderer";

describe("GeneratedMcpAppRenderer", () => {
	it("finds a bounded generated app payload inside a Code Mode projection", () => {
		expect(
			generatedMcpAppPayloadFrom({
				resultProjection: {
					generatedMcpApp: { html: "<main>Hello</main>" },
				},
			}),
		).toEqual({
			html: "<main>Hello</main>",
			renderMode: "sandboxed-html-css",
		});
	});

	it("injects a fail-closed CSP before model-authored markup", () => {
		const document = generatedMcpAppDocument(
			"<html><head><title>View</title></head><body><script>alert(1)</script></body></html>",
		);
		expect(document).toContain("default-src 'none'");
		expect(document).toContain("connect-src 'none'");
		expect(document.indexOf("Content-Security-Policy")).toBeLessThan(
			document.indexOf("<title>"),
		);
	});

	it("keeps historical and interactive payloads on their own renderer paths", () => {
		const historical = { generatedMcpApp: { html: "<main>History</main>" } };
		const interactive = {
			generatedInteractivePreview: { html: "<form></form>" },
		};
		expect(generatedMcpAppPayloadFrom(interactive)).toBeNull();
		expect(generatedMcpAppPayloadFrom(historical, 0, true)).toBeNull();
		expect(generatedMcpAppPayloadFrom(interactive, 0, true)?.html).toBe(
			"<form></form>",
		);
	});
});
