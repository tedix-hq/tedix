import type { DbClient } from "@tedix/db/client";
import { listHomeOperatorDecisionAuditEvents } from "@tedix/db/queries/home-reflection";
import { createFact } from "@tedix/db/queries/memory-graph/facts";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/fact-change-recorder";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { mineHomeOperatorDecisions } from "./home-reflection-producer";

vi.mock("@tedix/db/queries/home-reflection", () => ({
	hasActiveMemoryFactSource: vi.fn(async () => false),
	listHomeOperatorDecisionAuditEvents: vi.fn(),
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

function auditDecision(
	id: string,
	action: string,
	metadata: { resolution: string } | null = null,
) {
	return {
		id,
		organizationId: orgId,
		actorId: "user-1",
		actorType: "user",
		action,
		resourceType: "approval_request",
		resourceId: id,
		metadata: metadata && { actionType: "mcp.tool_call", ...metadata },
		ipAddress: null,
		userAgent: null,
		timestamp: new Date().toISOString(),
		traceId: null,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(listHomeOperatorDecisionAuditEvents).mockResolvedValue([]);
});

it("stops processing decisions when a write hits the budget", async () => {
	vi.mocked(createFact).mockRejectedValueOnce(
		new FactChangeBudgetExceeded(orgId),
	);
	vi.mocked(listHomeOperatorDecisionAuditEvents).mockResolvedValue(
		["audit-1", "audit-2"].map((id) =>
			auditDecision(id, "kernel.run.canceled"),
		),
	);

	const result = await mineHomeOperatorDecisions(db, { orgId });

	expect(result).toMatchObject({ budgetHit: true, factsWritten: 0 });
	expect(createFact).toHaveBeenCalledTimes(1);
});

it("keeps explicitly durable reasons without learning approval receipts", async () => {
	vi.mocked(createFact).mockImplementationOnce(
		async (_db, fact) => fact as Awaited<ReturnType<typeof createFact>>,
	);
	vi.mocked(listHomeOperatorDecisionAuditEvents).mockResolvedValue([
		auditDecision("approval", "approval.approved", {
			resolution: "This time only",
		}),
		auditDecision("rejection", "approval.rejected", {
			resolution: "Wrong date",
		}),
		auditDecision("reason", "approval.rejected", {
			resolution:
				"Remember for future approvals: Check that the release date is in the request.",
		}),
	]);

	const result = await mineHomeOperatorDecisions(db, { orgId });

	expect(result).toMatchObject({ factsWritten: 1, factsSkipped: 2 });
	expect(createFact).toHaveBeenCalledTimes(1);
	expect(createFact).toHaveBeenCalledWith(
		db,
		expect.objectContaining({
			content: "Check that the release date is in the request.",
		}),
		expect.anything(),
	);
});
