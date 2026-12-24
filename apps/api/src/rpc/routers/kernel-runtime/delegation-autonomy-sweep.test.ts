import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
	rows: [] as Array<{
		id: string;
		status: string;
		organizationId: string;
		createdAt: string;
		metadata?: unknown;
	}>,
	release: vi.fn(),
	audit: vi.fn(),
	member: vi.fn(),
	settle: vi.fn(),
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: mocks.member,
}));
vi.mock("@tedix/db/queries/kernel-run-reads", () => ({
	listPendingDelegationRuns: vi.fn(async () => mocks.rows),
}));
vi.mock("@tedix/db/queries/audit/write", () => ({
	insertAuditEvent: mocks.audit,
}));
vi.mock("./delegation-autonomy-review", () => ({
	reviewDelegationAutonomy: vi.fn(async (_context, run) => ({
		allowed: run.id === "research",
		executionBlocked: run.id === "blocked",
		reason:
			run.id === "blocked"
				? "capability gap: email.draft"
				: run.id === "research"
					? "autonomy v1: medium risk"
					: "human-reserved: external_message",
	})),
}));
vi.mock("./delegation-recommendation-approval", () => ({
	respondKernelDelegationRecommendationApprovalCore: mocks.release,
}));
vi.mock("./delegation-autonomy-workstation", () => ({
	releaseWorkstationDelegationAutonomy: vi.fn(),
}));
vi.mock("../kernel/kernel-event-writes", async (importOriginal) => ({
	...(await importOriginal<typeof import("../kernel/kernel-event-writes")>()),
	persistKernelTurnSettlement: mocks.settle,
}));

import { sweepDelegationAutonomyRoute } from "./delegation-autonomy-sweep";

describe("pending delegation policy sweep", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.rows = ["research", "critical"].map((id) => ({
			id,
			status: "requires_approval",
			organizationId: "org",
			createdAt: "2026-10-19T12:00:00.000Z",
		}));
		mocks.audit.mockResolvedValue(undefined);
		mocks.settle.mockResolvedValue({ runTransitioned: true });
		mocks.member.mockResolvedValue({ role: "owner", status: "active" });
		mocks.release.mockResolvedValue({});
	});
	const client = () =>
		createRouterClient(
			{ sweep: sweepDelegationAutonomyRoute },
			{
				context: {
					authType: "service-binding",
					descopeUserId: "owner",
					organizationId: "org",
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Scopes": "mcp:tedis.write",
					}),
					env: { ENVIRONMENT: "test" },
					db: {},
					rateLimiter: { limit: async () => ({ success: true }) },
					url: new URL("https://api/rpc/kernelRuntime"),
				} as BaseContext,
			},
		);
	it("releases eligible work, keeps critical holds, and audits the policy resolution", async () => {
		const result = await client().sweep({ limit: 10 });
		expect(result.dispatched).toEqual(["research"]);
		expect(result.held).toEqual([
			{ runId: "critical", reason: "human-reserved: external_message" },
		]);
		expect(mocks.release.mock.calls[0][1].resolvedBy).toEqual({
			type: "policy",
			id: "delegation-autonomy.v1",
		});
		expect(
			mocks.audit.mock.calls.map((call) => call[1].metadata),
		).toMatchObject([
			{ phase: "started", sweepId: result.sweepId },
			{
				phase: "completed",
				sweepId: result.sweepId,
				dispatched: ["research"],
			},
		]);
	});
	it("defaults to one item so short transports can keep the continuation cursor", async () => {
		const result = await client().sweep({});
		expect(result.dispatched).toEqual(["research"]);
		expect(result.nextCursor?.id).toBe("research");
	});
	it("closes non-critical execution blockers without dispatch", async () => {
		mocks.rows[0].id = "blocked";
		const result = await client().sweep({ limit: 10 });
		expect(result.blocked).toEqual([
			{ runId: "blocked", reason: "capability gap: email.draft" },
		]);
		expect(mocks.settle).toHaveBeenCalledTimes(1);
		expect(mocks.release).not.toHaveBeenCalled();
	});
	it("preserves a changed execution blocker and stops before an unaudited dispatch", async () => {
		mocks.rows[0].id = "blocked";
		mocks.settle.mockResolvedValueOnce({ runTransitioned: false });
		const result = await client().sweep({ limit: 10 });
		expect(result.blocked).toEqual([]);
		expect(result.held[0].reason).toContain("changed");
		mocks.rows[0].id = "research";
		mocks.audit.mockRejectedValueOnce(new Error("audit unavailable"));
		await expect(client().sweep({ limit: 10 })).rejects.toThrow(
			"audit unavailable",
		);
		expect(mocks.release).not.toHaveBeenCalled();
	});
	it("continues the sweep and records a completed audit after a blocked settlement fails", async () => {
		mocks.rows[0].id = "blocked";
		mocks.rows[1].id = "research";
		mocks.settle.mockRejectedValueOnce(new Error("D1 unavailable"));
		const result = await client().sweep({ limit: 10 });
		expect(result.held).toContainEqual({
			runId: "blocked",
			reason: "D1 unavailable",
		});
		expect(result.dispatched).toEqual(["research"]);
		expect(mocks.audit.mock.calls[1][1].metadata).toMatchObject({
			phase: "completed",
			held: result.held,
		});
	});
	it("retains operator-excluded resources and records the constraint", async () => {
		mocks.rows[0].metadata = {
			workOrder: { resourceId: "protected-resource-0001" },
		};
		const result = await client().sweep({
			limit: 10,
			excludeReferences: ["protected-resource-0001"],
		});
		expect(result.dispatched).toEqual([]);
		expect(result.held).toContainEqual({
			runId: "research",
			reason: "operator-excluded reference",
		});
		expect(mocks.release).not.toHaveBeenCalled();
		expect(mocks.audit.mock.calls[0][1].metadata.excludeReferences).toEqual([
			"protected-resource-0001",
		]);
	});
	it("rejects a non-owner", async () => {
		mocks.member.mockResolvedValueOnce({ role: "member", status: "active" });
		await expect(client().sweep({ limit: 10 })).rejects.toThrow("owner/admin");
		expect(mocks.release).not.toHaveBeenCalled();
	});
});
