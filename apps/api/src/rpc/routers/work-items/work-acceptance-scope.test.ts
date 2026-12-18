import { describe, expect, it } from "vite-plus/test";
import {
	hasWorkAcceptanceScope,
	WORK_ACCEPT_SCOPE,
} from "./work-authorization";

type ScopeContext = Parameters<typeof hasWorkAcceptanceScope>[0];

function scopeContext(scopes?: string[], tediScopes?: string[]): ScopeContext {
	return {
		apiKey: scopes ? ({ scopes } as ScopeContext["apiKey"]) : undefined,
		tediScopes,
	};
}

describe("work acceptance scope", () => {
	it("refuses a credential carrying no scopes at all", () => {
		expect(hasWorkAcceptanceScope(scopeContext())).toBe(false);
		expect(hasWorkAcceptanceScope(scopeContext([]))).toBe(false);
	});

	// Platform administration does not substitute for Work administration.
	it("does not accept platform:admin alone", () => {
		expect(hasWorkAcceptanceScope(scopeContext(["platform:admin"]))).toBe(
			false,
		);
		expect(
			hasWorkAcceptanceScope(scopeContext(undefined, ["platform:admin"])),
		).toBe(false);
	});

	it("accepts the dedicated scope, however the credential carries it", () => {
		expect(hasWorkAcceptanceScope(scopeContext([WORK_ACCEPT_SCOPE]))).toBe(
			true,
		);
		expect(
			hasWorkAcceptanceScope(scopeContext(undefined, [WORK_ACCEPT_SCOPE])),
		).toBe(true);
		expect(
			hasWorkAcceptanceScope(
				scopeContext(["platform:admin", WORK_ACCEPT_SCOPE]),
			),
		).toBe(true);
	});

	it("requires the dedicated capability even for broad credentials", () => {
		expect(hasWorkAcceptanceScope(scopeContext(["*"]))).toBe(false);
		expect(hasWorkAcceptanceScope(scopeContext(["platform:admin"]))).toBe(
			false,
		);
	});

	// A near-miss must not pass: scope checks are exact membership, never prefix
	// or substring matching.
	it("refuses near-miss scope names", () => {
		for (const near of [
			"work",
			"work:",
			"work:accept:all",
			"workaccept",
			"accept",
			"work:acceptance",
		]) {
			expect(hasWorkAcceptanceScope(scopeContext([near])), near).toBe(false);
		}
	});
});
