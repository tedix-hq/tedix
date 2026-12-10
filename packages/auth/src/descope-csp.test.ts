import { describe, expect, it } from "vite-plus/test";
import { descopeFlowContentSecurityPolicy } from "./descope-csp.ts";

function directives(policy: string): Record<string, string> {
	return Object.fromEntries(
		policy.split("; ").map((part) => {
			const [name, ...rest] = part.split(" ");
			return [name, rest.join(" ")];
		}),
	);
}

describe("descopeFlowContentSecurityPolicy", () => {
	it("carries the nonce instead of 'unsafe-inline' for scripts", () => {
		const d = directives(
			descopeFlowContentSecurityPolicy("https://auth.tedix.dev", "N0NCE"),
		);
		expect(d["script-src"]).toContain("'nonce-N0NCE'");
		// The whole point of the nonce — 'unsafe-inline' would defeat it.
		expect(d["script-src"]).not.toContain("'unsafe-inline'");
	});
});
