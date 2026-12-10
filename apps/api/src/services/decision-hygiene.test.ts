import { describe, expect, it } from "vite-plus/test";
import {
	assertSkillPromotionPremortem,
	type SkillPremortemNote,
} from "./decision-hygiene";

const validPremortem: SkillPremortemNote = {
	failureModes: [
		"The workflow silently depends on a tool schema that drifts",
		"Rollback tag is deleted so demotion loses its baseline",
	],
	rollback: "Demote back to proven and restore revision N-1 from history",
};

describe("assertSkillPromotionPremortem", () => {
	const recordExisting = {
		id: "skill-1",
		paceLayer: "record",
		lifecycleState: "crystallized",
	} as const;

	it("blocks an agent record-layer apply without a premortem", () => {
		expect(() =>
			assertSkillPromotionPremortem({
				existing: recordExisting,
				targetLifecycleState: undefined,
				premortem: undefined,
				skipReason: undefined,
				operatorAuthority: false,
			}),
		).toThrowError(/premortem/);
	});

	it("accepts a valid premortem from an agent and returns the audit line", () => {
		const result = assertSkillPromotionPremortem({
			existing: recordExisting,
			targetLifecycleState: "crystallized",
			premortem: validPremortem,
			skipReason: undefined,
			operatorAuthority: false,
		});
		expect(result.required).toBe(true);
		expect(result.provided).toBe(true);
		expect(result.skipped).toBe(false);
		expect(result.auditLine).toContain("Premortem (Klein 2007)");
		expect(result.auditLine).toContain("Rollback:");
	});

	it("rejects an agent trying to use the skip lane", () => {
		expect(() =>
			assertSkillPromotionPremortem({
				existing: recordExisting,
				targetLifecycleState: undefined,
				premortem: undefined,
				skipReason: "I promise this is fine, no premortem needed",
				operatorAuthority: false,
			}),
		).toThrowError(/operator-only/);
	});
});
