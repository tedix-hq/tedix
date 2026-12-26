import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("cloudflare:workers", () => ({
	WorkflowEntrypoint: class {},
}));
vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class NonRetryableError extends Error {},
}));

const mocks = vi.hoisted(() => ({
	cancel: vi.fn(),
	createDb: vi.fn(),
	fail: vi.fn(),
	get: vi.fn(),
	keepFirstError: vi.fn(),
	markRunning: vi.fn(),
	refresh: vi.fn(),
}));

vi.mock("@tedix/db/client", () => ({
	createDbClient: mocks.createDb,
}));
vi.mock("@tedix/db/queries/graph-projection-maintenance", () => ({
	cancelGraphProjectionMaintenance: mocks.cancel,
	failGraphProjectionMaintenance: mocks.fail,
	getGraphProjectionMaintenanceRun: mocks.get,
	keepFirstGraphProjectionMaintenanceError: mocks.keepFirstError,
	markGraphProjectionMaintenanceRunning: mocks.markRunning,
}));
vi.mock("../services/graph-projection-algorithms", () => ({
	GraphProjectionAlgorithmRefreshError: class GraphProjectionAlgorithmRefreshError extends Error {
		reason: string;
		constructor(reason: string, message: string) {
			super(message);
			this.reason = reason;
		}
	},
	refreshGraphProjectionAlgorithms: mocks.refresh,
}));

import { NonRetryableError } from "cloudflare:workflows";
import { GraphProjectionAlgorithmRefreshError } from "../services/graph-projection-algorithms";
import { GraphGdsRefreshWorkflow } from "./graph-gds-refresh-workflow";

const db = {};
const event = {
	instanceId: "graph-gds-1",
	payload: {
		runtimeEnvironment: "production" as const,
		organizationId: "org-1",
		ledgerId: "graph-gds-1",
		source: "mcp" as const,
	},
};

function stepHarness() {
	return {
		step: {
			do: vi.fn(
				async (
					name: string,
					_options: unknown,
					callback: () => Promise<unknown>,
				) => {
					return callback();
				},
			),
		},
	};
}

function workflow() {
	const instance = new GraphGdsRefreshWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	(instance as unknown as { env: CloudflareEnv }).env = {
		DB: {},
		ENVIRONMENT: "production",
	} as CloudflareEnv;
	return instance;
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.createDb.mockReturnValue(db);
	mocks.markRunning.mockResolvedValue({ status: "running" });
	mocks.cancel.mockResolvedValue({ status: "canceled" });
	mocks.fail.mockResolvedValue({ status: "failed" });
	mocks.keepFirstError.mockResolvedValue(undefined);
	mocks.refresh.mockResolvedValue({ watermark: 42, epoch: "epoch-1" });
});

describe("GraphGdsRefreshWorkflow", () => {
	it("records a queued run as failed when marking it running fails", async () => {
		const error = new Error("Ledger write temporarily unavailable");
		mocks.get.mockResolvedValue({
			operation: "gds_refresh",
			workflowId: event.instanceId,
			status: "queued",
		});
		mocks.markRunning.mockRejectedValueOnce(error);
		const { step } = stepHarness();

		await expect(workflow().run(event as never, step as never)).rejects.toBe(
			error,
		);
		expect(mocks.fail).toHaveBeenCalledWith(
			db,
			"production",
			event.payload.organizationId,
			event.payload.ledgerId,
			error.message,
		);
		expect(mocks.refresh).not.toHaveBeenCalled();
	});

	it("reports the first error when a retry fails for another reason", async () => {
		const row = {
			operation: "gds_refresh",
			workflowId: event.instanceId,
			status: "running",
			error: null as string | null,
		};
		mocks.get.mockImplementation(async () => ({ ...row }));
		mocks.keepFirstError.mockImplementation(
			async (_db, _environment, _organizationId, _id, error: string) => {
				row.error ??= error;
			},
		);
		mocks.refresh
			.mockRejectedValueOnce(new Error("GDS session failed"))
			.mockRejectedValueOnce(
				new GraphProjectionAlgorithmRefreshError(
					"projection_not_ready",
					"Cannot refresh graph algorithms: neo4j_unreachable",
				),
			);
		const step = {
			do: async (
				_name: string,
				_options: unknown,
				callback: () => Promise<unknown>,
			) => {
				// The engine retries an ordinary error, not a NonRetryableError.
				try {
					return await callback();
				} catch (error) {
					if (error instanceof NonRetryableError) throw error;
					return callback();
				}
			},
		};

		await expect(workflow().run(event as never, step as never)).rejects.toThrow(
			"neo4j_unreachable",
		);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.fail).toHaveBeenCalledExactlyOnceWith(
			db,
			"production",
			event.payload.organizationId,
			event.payload.ledgerId,
			"GDS session failed (last attempt: Cannot refresh graph algorithms: neo4j_unreachable)",
		);
	});

	it("leaves a different workflow's run untouched after a ledger read fails", async () => {
		const error = new Error("Ledger read temporarily unavailable");
		mocks.get.mockRejectedValueOnce(error).mockResolvedValue({
			operation: "gds_refresh",
			workflowId: "another-workflow",
			status: "queued",
		});
		const { step } = stepHarness();

		await expect(workflow().run(event as never, step as never)).rejects.toBe(
			error,
		);
		expect(mocks.get).toHaveBeenCalledTimes(2);
		expect(mocks.fail).not.toHaveBeenCalled();
	});

	it("skips failure recording when the ledger row is missing", async () => {
		mocks.get.mockResolvedValue(null);
		const { step } = stepHarness();

		await expect(workflow().run(event as never, step as never)).rejects.toThrow(
			"Missing graph GDS workflow ledger row",
		);
		expect(mocks.get).toHaveBeenCalledTimes(1);
		expect(mocks.fail).not.toHaveBeenCalled();
	});

	it("reuses a committed terminal receipt instead of replaying Neo4j mutation", async () => {
		const completed = {
			id: "graph-gds-1",
			organizationId: "org-1",
			operation: "gds_refresh",
			workflowId: "graph-gds-1",
			status: "completed",
			result: {
				operation: "gds_refresh",
				organizationId: "org-1",
				watermark: 42,
				epoch: "epoch-1",
			},
		};
		mocks.get.mockResolvedValue(completed);
		const { step } = stepHarness();

		await expect(
			workflow().run(event as never, step as never),
		).resolves.toEqual(completed.result);
		expect(mocks.refresh).not.toHaveBeenCalled();
	});

	it("settles cancellation before starting the expensive refresh", async () => {
		mocks.get.mockResolvedValue({
			operation: "gds_refresh",
			workflowId: "graph-gds-1",
			status: "cancel_requested",
		});
		const { step } = stepHarness();

		await expect(workflow().run(event as never, step as never)).rejects.toThrow(
			"Graph GDS refresh was canceled",
		);
		expect(mocks.cancel).toHaveBeenCalledWith(
			db,
			"production",
			"org-1",
			"graph-gds-1",
		);
		expect(mocks.refresh).not.toHaveBeenCalled();
	});

	it("rejects a workflow dispatched through the wrong runtime environment", async () => {
		const mismatched = {
			...event,
			payload: { ...event.payload, runtimeEnvironment: "staging" as const },
		};
		const { step } = stepHarness();

		await expect(
			workflow().run(mismatched as never, step as never),
		).rejects.toThrow("runtime environment does not match");
		expect(mocks.get).not.toHaveBeenCalled();
		expect(mocks.refresh).not.toHaveBeenCalled();
	});
});
