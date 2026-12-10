import { describe, expect, it } from "vite-plus/test";
import { DecisionLearningConfigSchema } from "../schemas/decision-learning";
import type { LearningInteractionEvent } from "../schemas/learning-feedback";
import { learnDecisions } from "./decision-learning";

const now = new Date("2026-06-10T10:00:00Z");
const config = DecisionLearningConfigSchema.parse({
	enabled: true,
	auditSampleRate: 0,
});
function event(
	i: number,
	patch: Partial<LearningInteractionEvent> = {},
): LearningInteractionEvent {
	return {
		id: `signal-${i}`,
		organizationId: "fictional-lighthouse",
		actorType: "user",
		actorId: "person-river",
		tediId: null,
		clientEventId: `client-${i}`,
		signalClass: "quality",
		eventKind: "accepted",
		scopeKind: "personal",
		scopeId: "person-river",
		issueKey: null,
		surface: "decision_capture",
		targetType: "work_interaction",
		targetId: `card-${i}`,
		threadId: null,
		runId: null,
		metadata: {
			decisionClass: "investor-email",
			decisionChoice: "approve",
			feedbackSignal: "approve-as-is",
			serverObserved: true,
			projectId: "project-seed",
			elapsedMs: 1500,
		},
		occurredAt: new Date(now.getTime() - 60000 * (35 - i)).toISOString(),
		createdAt: now.toISOString(),
		...patch,
	};
}
const learn = (events: LearningInteractionEvent[], overrides = {}) =>
	learnDecisions({
		organizationId: "fictional-lighthouse",
		personId: "person-river",
		config,
		events,
		now,
		...overrides,
	});

describe("decision learning replay", () => {
	it("isolates tenants and personal context, deduplicates, and rejects another person's correction", () => {
		const e = event(1);
		expect(
			learn([
				e,
				e,
				event(2, { organizationId: "other-org" }),
				event(3, { scopeId: "other-person" }),
			]).eventCount,
		).toBe(1);
		expect(
			learn([
				e,
				event(4, {
					actorId: "other-person",
					metadata: { learningCorrection: true, correctsEventId: e.id },
					eventKind: "undone",
				}),
			]).eventCount,
		).toBe(1);
	});
});
