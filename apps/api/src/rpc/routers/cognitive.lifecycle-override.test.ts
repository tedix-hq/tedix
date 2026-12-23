import { describe, expect, it } from "vite-plus/test";
import { isSkillContentMutation } from "./skill-governance-checks";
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

	const forbidden = expect.objectContaining({ code: "FORBIDDEN" });
	const scheduleDenied = expect.objectContaining({
		code: "FORBIDDEN",
		cause: expect.objectContaining({ code: "SKILL_SCHEDULE_OWNER_ONLY" }),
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
		expect(() => skillProposalApplyAuthority(context, proposal)).toThrow(
			forbidden,
		);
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
			).toThrow(forbidden);
			expect(
				() => assertScheduleEditAuthority(context, entry),
				authType,
			).toThrow(scheduleDenied);
		}
	});

	it.each(["tedi", "service-binding"] as const)(
		"prevents self-approval and edits to another owner's schedule via %s",
		(authType) => {
			const context = { authType, user: undefined, tediId: "tedi-author" };
			expect(() => skillProposalApplyAuthority(context, proposal)).toThrow(
				forbidden,
			);
			expect(() => assertScheduleEditAuthority(context, entry)).toThrow(
				scheduleDenied,
			);
		},
	);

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
		).toThrow(forbidden);
	});

	it("rejects the author even when the proposal is scoped to another tedi", () => {
		// Scope-swap loophole: A authors a proposal scoped to B, then tries to
		// apply it itself. Authorship, not scope, is the gated identity.
		expect(() =>
			skillProposalApplyAuthority(
				{ authType: "tedi", user: undefined, tediId: "tedi-author" },
				{ tediId: "tedi-other", proposedByTediId: "tedi-author" },
			),
		).toThrow(forbidden);
	});

	it("allows the owner to edit its schedule", () => {
		assertScheduleEditAuthority(
			{ authType: "tedi", user: undefined, tediId: "t-owner" },
			entry,
		);
	});

	it("rejects a tedi editing an ownerless skill's schedule", () => {
		expect(() =>
			assertScheduleEditAuthority(
				{ authType: "tedi", user: undefined, tediId: "t-any" },
				{ id: "skill-2", owningTediId: null },
			),
		).toThrow(scheduleDenied);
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

	it("ignores prose edits outside the schedule", () => {
		expect(
			skillSchedulePolicyChanged(
				SCHEDULED,
				SCHEDULED.replace("body prose", "totally different prose"),
			),
		).toBe(false);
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
