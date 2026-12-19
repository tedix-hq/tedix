import type { DbClient } from "@tedix/db/client";
import {
	listHomeOperatorDecisionAuditEvents,
	listHomePlanDecisionEvents,
} from "@tedix/db/queries/home-reflection";
import { createFact } from "@tedix/db/queries/memory-graph/facts";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/fact-change-recorder";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { mineHomeOperatorDecisions } from "./home-reflection-producer";

vi.mock("@tedix/db/queries/home-reflection", () => ({
	hasActiveMemoryFactSource: vi.fn(async () => false),
	listHomeOperatorDecisionAuditEvents: vi.fn(),
	listHomePlanDecisionEvents: vi.fn(),
}));
vi.mock("@tedix/db/queries/memory-graph/domains", () => ({
	getOrCreateDomain: vi.fn(async () => ({ id: "domain-ops" })),
}));
vi.mock("@tedix/db/queries/memory-graph/facts", () => ({
	createFact: vi.fn(),
	findFactBySourceHash: vi.fn(async () => undefined),
}));

const db = {} as DbClient;
const orgId = "org-1";

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(listHomeOperatorDecisionAuditEvents).mockResolvedValue([]);
	vi.mocked(listHomePlanDecisionEvents).mockResolvedValue(
		["plan-1", "plan-2"].map((id) => ({
			id,
			organizationId: orgId,
			kind: "decision.recorded",
			conversationId: "conversation-1",
			runId: null,
			messageId: null,
			causeEventId: null,
			delegatedTediId: null,
			childRunId: null,
			sequence: null,
			delta: null,
			payload: { action: "home.plan.approved" },
			runtimeBackend: "custom",
			runtimeExternalId: null,
			runtimeExternalUrl: null,
			runtimeMetadata: null,
			traceId: null,
			createdAt: new Date().toISOString(),
		})),
	);
	vi.mocked(createFact).mockRejectedValueOnce(
		new FactChangeBudgetExceeded(orgId),
	);
});

it("stops both sources when an audit decision hits the budget", async () => {
	vi.mocked(listHomeOperatorDecisionAuditEvents).mockResolvedValue(
		["audit-1", "audit-2"].map((id) => ({
			id,
			organizationId: orgId,
			actorId: "user-1",
			actorType: "user",
			action: "kernel.run.canceled",
			resourceType: "kernel_run",
			resourceId: id,
			metadata: null,
			ipAddress: null,
			userAgent: null,
			timestamp: new Date().toISOString(),
			traceId: null,
		})),
	);

	const result = await mineHomeOperatorDecisions(db, { orgId });

	expect(result).toMatchObject({ budgetHit: true, factsWritten: 0 });
	expect(createFact).toHaveBeenCalledTimes(1);
	expect(listHomePlanDecisionEvents).not.toHaveBeenCalled();
});

it("stops processing plan decisions when one hits the budget", async () => {
	const result = await mineHomeOperatorDecisions(db, { orgId });

	expect(result).toMatchObject({ budgetHit: true, factsWritten: 0 });
	expect(createFact).toHaveBeenCalledTimes(1);
});
