import { describe, expect, it } from "vite-plus/test";
import { isSkillContentMutation } from "./cognitive-skill-governance";
import {
	assertScheduleEditAuthority,
	isLifecycleOverrideAuthority,
	skillProposalApplyAuthority,
	skillSchedulePolicyChanged,
} from "./cognitive-shared";

const proposal = { tediId: "tedi-author", proposedByTediId: "tedi-author" };
const entry = { id: "skill-1", owningTediId: "t-owner" };

describe("skill operator authority", () => {
	it.each([
		{ authType: "user", user: { sub: "U123" } as never, tediId: undefined },
		{ authType: "apikey", user: undefined, tediId: undefined },
	] as const)("allows a verified $authType operator", (context) => {
		expect(isLifecycleOverrideAuthority(context)).toBe(true);
		expect(skillProposalApplyAuthority(context, proposal)).toEqual({
			kind: "operator",
		});
		expect(() => assertScheduleEditAuthority(context, entry)).not.toThrow();
	});

	it("rejects a user without a subject", () => {
		const context = {
			authType: "user",
			user: {} as never,
			tediId: undefined,
		} as const;
		expect(isLifecycleOverrideAuthority(context)).toBe(false);
		expect(isLifecycleOverrideAuthority({ ...context, user: undefined })).toBe(
			false,
		);
		expect(() => skillProposalApplyAuthority(context, proposal)).toThrow();
	});

	it("rejects anonymous machines even over a trusted service binding", () => {
		for (const authType of [
			"tedi",
			"m2m",
			"service",
			"service-binding",
			undefined,
		] as const) {
			const context = { authType, user: undefined, tediId: undefined };
			expect(isLifecycleOverrideAuthority(context), authType).toBe(false);
			expect(
				() => skillProposalApplyAuthority(context, proposal),
				authType,
			).toThrowError(/anonymous machine credentials|identified tedi/);
			expect(
				() => assertScheduleEditAuthority(context, entry),
				authType,
			).toThrowError(/SKILL_SCHEDULE_OWNER_ONLY/);
		}
	});
});

describe("skillProposalApplyAuthority", () => {
	it("rejects the authoring tedi applying its own proposal (self-approval)", () => {
		expect(() =>
			skillProposalApplyAuthority(
				{ authType: "tedi", user: undefined, tediId: "tedi-author" },
				proposal,
			),
		).toThrowError(/never approve/);
	});

	it("rejects self-approval even when identity arrives via service binding", () => {
		// The MCP edge forwards X-Tedix-Tedi-Id on trusted service-binding
		// calls; context.tediId is the downgrade signal, not authType.
		expect(() =>
			skillProposalApplyAuthority(
				{
					authType: "service-binding",
					user: undefined,
					tediId: "tedi-author",
				},
				proposal,
			),
		).toThrowError(/never approve/);
	});

	it("allows a DIFFERENT tedi to apply the proposal (cross-tedi disposer)", () => {
		expect(
			skillProposalApplyAuthority(
				{ authType: "tedi", user: undefined, tediId: "tedi-reviewer" },
				proposal,
			),
		).toEqual({ kind: "tedi", tediId: "tedi-reviewer" });
	});

	it("rejects the scoped tedi on older rows with no recorded author (fails closed)", () => {
		expect(() =>
			skillProposalApplyAuthority(
				{ authType: "tedi", user: undefined, tediId: "tedi-author" },
				{ tediId: "tedi-author", proposedByTediId: null },
			),
		).toThrowError(/never approve/);
	});

	it("rejects the author even when the proposal is scoped to another tedi", () => {
		// Scope-swap loophole: A authors a proposal scoped to B, then tries to
		// apply it itself. Authorship, not scope, is the gated identity.
		expect(() =>
			skillProposalApplyAuthority(
				{ authType: "tedi", user: undefined, tediId: "tedi-author" },
				{ tediId: "tedi-other", proposedByTediId: "tedi-author" },
			),
		).toThrowError(/never approve/);
	});
});

describe("isSkillContentMutation", () => {
	it("arms on content, files, inputSchema, and agentSkillsFormat", () => {
		expect(isSkillContentMutation({ content: "# v2" })).toBe(true);
		expect(
			isSkillContentMutation({ files: { "scripts/workflow.ts": "…" } }),
		).toBe(true);
		expect(isSkillContentMutation({ inputSchema: {} })).toBe(true);
		expect(isSkillContentMutation({ agentSkillsFormat: "…" })).toBe(true);
	});

	it("stays disarmed for metadata-only edits", () => {
		expect(isSkillContentMutation({})).toBe(false);
		expect(
			isSkillContentMutation({
				content: undefined,
				files: undefined,
			}),
		).toBe(false);
	});
});

const doc = (schedule: string) => `---
name: x
capabilities:
${schedule}  mcp:
    tedi:
      - run_tedi_turn
---
# X
body prose
`;

const SCHEDULED = doc(
	`  schedule:\n    cron: "0 5 * * *"\n    enabled: true\n    params:\n      tediId: "t-owner"\n`,
);
const DISABLED = doc(
	`  schedule:\n    cron: "0 5 * * *"\n    enabled: false\n    params:\n      tediId: "t-owner"\n`,
);
const UNSCHEDULED = doc("");

describe("skillSchedulePolicyChanged", () => {
	it("detects enabled flips, cron changes, add and remove", () => {
		expect(skillSchedulePolicyChanged(SCHEDULED, DISABLED)).toBe(true);
		expect(
			skillSchedulePolicyChanged(
				SCHEDULED,
				SCHEDULED.replace("0 5 * * *", "0 6 * * *"),
			),
		).toBe(true);
		expect(skillSchedulePolicyChanged(UNSCHEDULED, SCHEDULED)).toBe(true);
		expect(skillSchedulePolicyChanged(SCHEDULED, UNSCHEDULED)).toBe(true);
	});

	it("ignores prose and formatting churn (structural comparison)", () => {
		expect(
			skillSchedulePolicyChanged(
				SCHEDULED,
				SCHEDULED.replace("body prose", "totally different prose"),
			),
		).toBe(false);
		expect(skillSchedulePolicyChanged(UNSCHEDULED, UNSCHEDULED)).toBe(false);
	});

	it("treats param reordering as unchanged (canonical params)", () => {
		const a = doc(
			`  schedule:\n    cron: "0 5 * * *"\n    enabled: true\n    params:\n      a: "1"\n      b: "2"\n`,
		);
		const b = doc(
			`  schedule:\n    cron: "0 5 * * *"\n    enabled: true\n    params:\n      b: "2"\n      a: "1"\n`,
		);
		expect(skillSchedulePolicyChanged(a, b)).toBe(false);
	});
});

describe("assertScheduleEditAuthority", () => {
	it("allows the OWNING tedi", () => {
		expect(() =>
			assertScheduleEditAuthority(
				{ authType: "tedi", user: undefined, tediId: "t-owner" },
				entry,
			),
		).not.toThrow();
	});

	it("rejects a DIFFERENT tedi (the incident shape)", () => {
		expect(() =>
			assertScheduleEditAuthority(
				{ authType: "tedi", user: undefined, tediId: "t-helpful-stranger" },
				entry,
			),
		).toThrowError(/SKILL_SCHEDULE_OWNER_ONLY/);
	});

	it("rejects a non-owner even via trusted service binding identity", () => {
		expect(() =>
			assertScheduleEditAuthority(
				{
					authType: "service-binding",
					user: undefined,
					tediId: "t-helpful-stranger",
				},
				entry,
			),
		).toThrowError(/SKILL_SCHEDULE_OWNER_ONLY/);
	});

	it("rejects a tedi touching an ownerless skill's schedule (no owner to match)", () => {
		expect(() =>
			assertScheduleEditAuthority(
				{ authType: "tedi", user: undefined, tediId: "t-any" },
				{ id: "skill-2", owningTediId: null },
			),
		).toThrowError(/SKILL_SCHEDULE_OWNER_ONLY/);
	});
});
