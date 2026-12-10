import { describe, expect, it } from "vite-plus/test";
import {
	isAgentAuthoredBytePath,
	isUntrustedContentPath,
	resolveUntrustedContentOrigin,
	untrustedContentBaseUrl,
} from "./untrusted-origin";

const PROD = {
	API_URL: "https://api.tedix.dev",
	OS_URL: "https://os.tedix.dev",
	MCP_UI_URL: "https://mcp-ui.tedix.dev",
	MCP_URL: "https://mcp.tedix.dev",
};

const OK = "https://artifacts.tedix-usercontent.example";

describe("resolveUntrustedContentOrigin", () => {
	it("accepts a domain outside every authenticated cookie jar", () => {
		expect(
			resolveUntrustedContentOrigin({
				...PROD,
				UNTRUSTED_CONTENT_ORIGIN: `${OK}/`,
			}),
		).toEqual({ state: "configured", origin: OK });
	});

	it.each([
		"https://artifacts.tedix.dev",
		"https://tedix.dev",
		"https://artifacts.os.tedix.dev",
		"https://artifacts.tedix.tech",
	])("refuses %s, which shares a cookie jar with the dashboard", (host) => {
		const resolution = resolveUntrustedContentOrigin({
			...PROD,
			UNTRUSTED_CONTENT_ORIGIN: host,
		});
		expect(resolution.state).toBe("invalid");
		if (resolution.state !== "invalid") throw new Error("unreachable");
		expect(resolution.reason).toContain("shares a cookie jar");
	});

	it("refuses a self-hosted installation's own surface domain, an allowed CORS origin, and another port on the same host", () => {
		expect(
			resolveUntrustedContentOrigin({
				API_URL: "https://api.acme-internal.test",
				OS_URL: "https://console.acme-internal.test",
				UNTRUSTED_CONTENT_ORIGIN: "https://artifacts.acme-internal.test",
			}).state,
		).toBe("invalid");
		expect(
			resolveUntrustedContentOrigin({
				API_URL: "https://api.acme-internal.test",
				CORS_ALLOWED_ORIGINS: "https://os.example-tenant.test",
				UNTRUSTED_CONTENT_ORIGIN: "https://artifacts.example-tenant.test",
			}).state,
		).toBe("invalid");
		expect(
			resolveUntrustedContentOrigin({
				API_URL: "http://localhost:8787",
				UNTRUSTED_CONTENT_ORIGIN: "http://localhost:8788",
			}).state,
		).toBe("invalid");
	});

	it("refuses plaintext http on a non-loopback host and values with a path", () => {
		for (const value of [
			"http://artifacts.tedix-usercontent.example",
			`${OK}/artifacts`,
		]) {
			expect(
				resolveUntrustedContentOrigin({
					...PROD,
					UNTRUSTED_CONTENT_ORIGIN: value,
				}).state,
			).toBe("invalid");
		}
	});
});

describe("untrustedContentBaseUrl", () => {
	it("throws on an invalid origin instead of minting onto the shared one", () => {
		expect(() =>
			untrustedContentBaseUrl(
				{ ...PROD, UNTRUSTED_CONTENT_ORIGIN: "https://artifacts.tedix.dev" },
				PROD.API_URL,
			),
		).toThrow(/shares a cookie jar/);
	});
});

describe("path classification", () => {
	it("serves only signed lanes on the untrusted origin, never session lanes", () => {
		expect(isUntrustedContentPath("/artifacts/s/tedi-1/art-1")).toBe(true);
		expect(isUntrustedContentPath("/skill-media/run-1/outputs/a.json")).toBe(
			true,
		);
		expect(
			isUntrustedContentPath("/catalog-assets/os-output-revisions/private.gz"),
		).toBe(false);
		expect(isUntrustedContentPath("/artifacts/tedi-1/art-1")).toBe(false);
		expect(isUntrustedContentPath("/skill-runs/run-1/media/a.png")).toBe(false);
		expect(isUntrustedContentPath("/rpc/tedis/list")).toBe(false);
	});

	it('rejects the `tediId === "s"` shape collision', () => {
		expect(isUntrustedContentPath("/artifacts/s/art-1")).toBe(false);
		expect(isUntrustedContentPath("/skill-media/run-1")).toBe(false);
	});

	it("classifies every agent-authored byte path on the trusted origin", () => {
		expect(isAgentAuthoredBytePath("/artifacts/s/tedi-1/art-1")).toBe(true);
		expect(isAgentAuthoredBytePath("/artifacts/tedi-1/art-1")).toBe(true);
		expect(isAgentAuthoredBytePath("/skill-media/run-1/a.json")).toBe(true);
		expect(isAgentAuthoredBytePath("/skill-runs/run-1/media/a.png")).toBe(true);
	});
});
