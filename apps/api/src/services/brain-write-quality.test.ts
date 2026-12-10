import { describe, expect, test } from "vite-plus/test";
import {
	buildBrainWriteQualityEnvelope,
	isAgentAuthenticatedBrainWrite,
	shouldEnforceFactAdmission,
} from "./brain-write-quality";

describe("admission enforcement keying (caller class, not payload labels)", () => {
	test("an agent relabelling its write as doc:// is STILL enforced", () => {
		// sourceKind is derived from caller-controlled strings — a tedi that
		// labels an observation `doc://…` classifies as source-backed, which
		// pre-fix skipped the graph-linkage gate entirely.
		const envelope = buildBrainWriteQualityEnvelope({
			content: "A relabelled afterTurn observation dressed up as a doc.",
			domain: "ops",
			source: "doc://docs/anything.md",
			sourceHash: "abc123abc123abc123abc123abc12312",
		});
		expect(envelope.sourceKind).toBe("source-backed");
		expect(
			shouldEnforceFactAdmission(
				{ authType: "tedi", contextTediId: "tedi-1" },
				envelope.sourceKind,
			),
		).toBe(true);
	});

	test("agent-authenticated caller classes are enforced regardless of labels", () => {
		expect(isAgentAuthenticatedBrainWrite({ authType: "tedi" })).toBe(true);
		expect(isAgentAuthenticatedBrainWrite({ authType: "m2m" })).toBe(true);
		// Middleware-resolved tedi id counts even without an explicit authType.
		expect(isAgentAuthenticatedBrainWrite({ contextTediId: "tedi-1" })).toBe(
			true,
		);
		// Service binding is only agent-class when it forwards a tedi identity.
		expect(
			isAgentAuthenticatedBrainWrite({
				authType: "service-binding",
				forwardedTediId: "tedi-1",
			}),
		).toBe(true);
		expect(
			isAgentAuthenticatedBrainWrite({ authType: "service-binding" }),
		).toBe(false);
		for (const sourceKind of ["manual", "source-backed", "cron"] as const) {
			expect(shouldEnforceFactAdmission({ authType: "m2m" }, sourceKind)).toBe(
				true,
			);
		}
	});

	test("afterTurn stays enforced for EVERY caller class", () => {
		for (const authType of [
			"user",
			"apikey",
			"service",
			"service-binding",
		] as const) {
			expect(shouldEnforceFactAdmission({ authType }, "afterTurn")).toBe(true);
		}
		expect(shouldEnforceFactAdmission({}, "afterTurn")).toBe(true);
	});
});
