import { expect, it } from "vite-plus/test";
import { normalizeOsClientErrorReport, normalizePageLocation } from "./report";

it("keeps query strings, share-capability fragments and URL credentials out of the page location", () => {
	expect(
		normalizePageLocation("https://acme.os.tedix.dev/outputs?token=secret"),
	).toBe("https://acme.os.tedix.dev/outputs");
	expect(
		normalizePageLocation(
			"https://acme.os.tedix.dev/outputs/9#share=cap_live_abc123",
		),
	).toBe("https://acme.os.tedix.dev/outputs/9");
	expect(
		normalizePageLocation(
			"https://user:secret@acme.os.tedix.dev/workspaces?a=1#b",
		),
	).toBe("https://acme.os.tedix.dev/workspaces");
});

it("rebuilds an allowlisted report and drops unknown keys", () => {
	const report = normalizeOsClientErrorReport({
		schemaVersion: 1,
		failureSite: "browser.window-error",
		severity: "error",
		handled: false,
		captureMechanism: "window.error",
		sessionId: "session-1",
		pageLocation: "https://acme.os.tedix.dev/outputs/9#share=cap_live_abc123",
		exception: { type: "TypeError", message: "x is not a function" },
		apiKey: "sk_live_should_not_survive",
	});
	expect(report).toEqual({
		schemaVersion: 1,
		failureSite: "browser.window-error",
		severity: "error",
		handled: false,
		captureMechanism: "window.error",
		sessionId: "session-1",
		pageLocation: "https://acme.os.tedix.dev/outputs/9",
		exception: { type: "TypeError", message: "x is not a function" },
	});
});
