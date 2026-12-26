import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	GraphProjectionAlgorithmRefreshError,
	refreshGraphProjectionAlgorithms,
} from "./graph-projection-algorithms";

const mocks = vi.hoisted(() => ({
	acquireLease: vi.fn(),
	commitMaintenance: vi.fn(),
	getBacklog: vi.fn(),
	getClient: vi.fn(),
	getReadiness: vi.fn(),
	refresh: vi.fn(),
	releaseLease: vi.fn(),
	renewLease: vi.fn(),
	setReadiness: vi.fn(),
}));

vi.mock("@tedix/db/queries/graph-projection/lease-cursor", () => ({
	acquireGraphProjectionLease: mocks.acquireLease,
	releaseGraphProjectionLease: mocks.releaseLease,
	renewGraphProjectionLease: mocks.renewLease,
}));
vi.mock("@tedix/db/queries/graph-projection/backlog", () => ({
	getGraphProjectionBacklogStats: mocks.getBacklog,
}));
vi.mock("@tedix/db/queries/graph-projection/readiness", () => ({
	getGraphProjectionReadState: mocks.getReadiness,
	setGraphProjectionReadiness: mocks.setReadiness,
}));

vi.mock("@tedix/db/queries/graph-projection-maintenance", () => ({
	commitGraphProjectionMaintenanceGdsSuccess: mocks.commitMaintenance,
}));

vi.mock("../integrations/graph-db/client", () => ({
	getGraphClient: mocks.getClient,
}));

const db = {} as Parameters<typeof refreshGraphProjectionAlgorithms>[0]["db"];
const env = { ENVIRONMENT: "production" } as CloudflareEnv;

function readiness() {
	return {
		state: "ready" as const,
		reason: null,
		persistedWatermark: 12,
		gdsWatermark: 11,
		projectionEpoch: "generation-a",
		gdsEpoch: "generation-old",
		nodeMismatchCount: 0,
		edgeMismatchCount: 0,
		lifecycleMismatchCount: 0,
		repairId: "repair-1",
		repairPhase: "complete" as const,
		repairCursor: null,
		repairHighWater: 12,
		repairStartedAt: "2026-07-27T05:00:00.000Z",
		lastCertifiedAt: new Date().toISOString(),
	};
}

const backlog = {
	cursor: 12,
	highWaterSequence: 12,
	pendingCount: 0,
	retryCount: 0,
	poisonedCount: 0,
	oldestPendingAt: null,
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.acquireLease.mockResolvedValue(true);
	mocks.commitMaintenance.mockResolvedValue(true);
	mocks.getBacklog.mockResolvedValue(backlog);
	mocks.getReadiness.mockResolvedValue(readiness());
	mocks.releaseLease.mockResolvedValue(undefined);
	mocks.renewLease.mockResolvedValue(true);
	mocks.setReadiness.mockResolvedValue(undefined);
	mocks.refresh.mockImplementation(
		async (
			_organizationId: string,
			options?: { beforeStep?: () => Promise<void> },
		) => {
			await options?.beforeStep?.();
			await options?.beforeStep?.();
		},
	);
	mocks.getClient.mockReturnValue({
		isHealthy: vi.fn(async () => true),
		refreshStructuralEmbeddings: mocks.refresh,
	});
});

describe("controlled graph algorithm refresh", () => {
	it("fails before GDS mutation when another projection operation owns the lease", async () => {
		mocks.acquireLease.mockResolvedValue(false);

		await expect(
			refreshGraphProjectionAlgorithms({
				db,
				env,
				organizationId: "org-1",
				operationId: "workflow-1",
				maintenanceRunId: "graph-gds-1",
			}),
		).rejects.toMatchObject<Partial<GraphProjectionAlgorithmRefreshError>>({
			reason: "projection_busy",
		});
		expect(mocks.refresh).not.toHaveBeenCalled();
		expect(mocks.releaseLease).not.toHaveBeenCalled();
	});

	it("records success for its watermark while newer outbox events wait", async () => {
		mocks.getBacklog.mockResolvedValueOnce(backlog).mockResolvedValue({
			...backlog,
			highWaterSequence: 2_582,
			pendingCount: 2_570,
		});
		mocks.getReadiness.mockResolvedValueOnce(readiness()).mockResolvedValue({
			...readiness(),
			state: "catching_up",
			reason: "outbox_backlog_pending",
		});

		await expect(
			refreshGraphProjectionAlgorithms({
				db,
				env,
				organizationId: "org-1",
				operationId: "workflow-1",
				maintenanceRunId: "graph-gds-1",
			}),
		).resolves.toEqual({ watermark: 12, epoch: "generation-a" });
		expect(mocks.commitMaintenance).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				watermark: 12,
				leaseToken: mocks.acquireLease.mock.calls[0]![2],
			}),
		);
	});

	it.each([
		[
			"cursor",
			() =>
				mocks.getBacklog
					.mockResolvedValueOnce(backlog)
					.mockResolvedValue({ ...backlog, cursor: 13 }),
		],
		[
			"epoch",
			() =>
				mocks.getReadiness
					.mockResolvedValueOnce(readiness())
					.mockResolvedValue({
						...readiness(),
						projectionEpoch: "generation-b",
					}),
		],
		[
			"readiness for another reason",
			() =>
				mocks.getReadiness
					.mockResolvedValueOnce(readiness())
					.mockResolvedValue({
						...readiness(),
						state: "catching_up",
						reason: "baseline_repair:repair-2",
					}),
		],
	])("refuses when the %s moves during the refresh", async (_name, move) => {
		move();

		await expect(
			refreshGraphProjectionAlgorithms({
				db,
				env,
				organizationId: "org-1",
				operationId: "workflow-1",
				maintenanceRunId: "graph-gds-1",
			}),
		).rejects.toMatchObject({ reason: "projection_changed_during_refresh" });
		expect(mocks.commitMaintenance).not.toHaveBeenCalled();
	});

	it("keeps GDS admission invalid and releases the lease when refresh fails", async () => {
		mocks.refresh.mockRejectedValueOnce(new Error("GDS unavailable"));

		await expect(
			refreshGraphProjectionAlgorithms({
				db,
				env,
				organizationId: "org-1",
				operationId: "workflow-1",
				maintenanceRunId: "graph-gds-1",
			}),
		).rejects.toThrow("GDS unavailable");

		expect(mocks.setReadiness).toHaveBeenCalledTimes(1);
		expect(mocks.setReadiness).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				gdsWatermark: 0,
				gdsEpoch: null,
			}),
		);
		const leaseToken = mocks.acquireLease.mock.calls[0]![2];
		expect(mocks.releaseLease).toHaveBeenCalledWith(db, "org-1", leaseToken);
	});
});
