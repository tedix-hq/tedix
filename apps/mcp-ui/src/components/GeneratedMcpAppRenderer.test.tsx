import { describe, expect, it } from "vite-plus/test";
import {
	generatedMcpAppDocument,
	generatedMcpAppPayloadFrom,
} from "./GeneratedMcpAppRenderer";

describe("GeneratedMcpAppRenderer", () => {
	it("injects a fail-closed CSP before model-authored markup", () => {
		const markup = "<html><head><title>View</title></head></html>";
		const [before, after] = generatedMcpAppDocument(markup).split(markup);
		expect(after).toBeDefined();
		const policy = before.match(
			/<meta [^>]*http-equiv="Content-Security-Policy"[^>]*>/i,
		)?.[0];
		expect(policy).toContain("default-src 'none'");
		expect(policy).toContain("connect-src 'none'");
	});

	it("keeps historical and interactive payloads on their own renderer paths", () => {
		const historical = {
			resultProjection: { generatedMcpApp: { html: "<main>History</main>" } },
		};
		const interactive = {
			generatedInteractivePreview: { html: "<form></form>" },
		};
		expect(generatedMcpAppPayloadFrom(historical)?.html).toBe(
			"<main>History</main>",
		);
		expect(generatedMcpAppPayloadFrom(interactive)).toBeNull();
		expect(generatedMcpAppPayloadFrom(historical, 0, true)).toBeNull();
		expect(generatedMcpAppPayloadFrom(interactive, 0, true)?.html).toBe(
			"<form></form>",
		);
	});
});
