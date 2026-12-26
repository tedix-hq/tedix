import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { recordLearningInteraction } = vi.hoisted(() => ({
	recordLearningInteraction: vi.fn(),
}));

vi.mock("@tedix/db/queries/learning-interactions", () => ({
	recordLearningInteraction,
}));

import { recordObservedLearningInteraction } from "./learning-interaction-recorder";

describe("observed learning interaction recorder", () => {
	beforeEach(() => {
		recordLearningInteraction.mockReset();
		recordLearningInteraction.mockResolvedValue({ duplicate: false });
	});

	it("derives a personal scope for a human approval", async () => {
		const recorded = await recordObservedLearningInteraction(
			{
				db: {} as never,
				authType: "user",
				user: { sub: "user-1" } as never,
			},
			{
				organizationId: "org-1",
				clientEventId: "approval:req-1:approved",
				eventKind: "accepted",
				surface: "tedi-approvals",
				tediId: "tedi-1",
				targetType: "approval_request",
				targetId: "req-1",
				metadata: { answeredInTedixOs: true, serverObserved: false },
			},
		);

		expect(recorded).toBe(true);
		expect(recordLearningInteraction).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				actorType: "user",
				actorId: "user-1",
				tediId: "tedi-1",
				scopeKind: "personal",
				scopeId: "user-1",
				metadata: { answeredInTedixOs: false, serverObserved: true },
			}),
		);
	});

	it("derives tedi and organization scopes without trusting caller ids", async () => {
		await recordObservedLearningInteraction(
			{ db: {} as never, authType: "tedi", tediId: "tedi-1" },
			{
				organizationId: "org-1",
				clientEventId: "retry:run-1",
				eventKind: "retried",
				surface: "kernel",
			},
		);
		await recordObservedLearningInteraction(
			{ db: {} as never, authType: "service-binding" },
			{
				organizationId: "org-1",
				clientEventId: "retry:run-2",
				eventKind: "retried",
				surface: "kernel",
			},
		);

		expect(recordLearningInteraction.mock.calls[0]?.[1]).toMatchObject({
			actorType: "tedi",
			actorId: "tedi-1",
			scopeKind: "tedi",
			scopeId: "tedi-1",
		});
		expect(recordLearningInteraction.mock.calls[1]?.[1]).toMatchObject({
			actorType: "service",
			actorId: null,
			scopeKind: "organization",
			scopeId: "org-1",
		});
	});
});
