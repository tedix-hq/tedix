import * as queries from "@tedix/db/queries/kernel-tool-results";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { retainKernelToolResult } from "./kernel-tool-result-retention";

vi.mock("@tedix/db/queries/kernel-tool-results", () => ({
	KERNEL_TOOL_RESULT_MAX_BYTES: 1024 * 1024,
	deleteEvictedKernelToolResult: vi.fn(),
	getKernelToolResultById: vi.fn(),
	getReadableKernelToolResult: vi.fn(),
	getReadableKernelToolResultBySource: vi.fn(),
	insertKernelToolResultWithRetention: vi.fn(),
	listKernelToolResultsForCleanup: vi.fn(),
}));

const canonical = {
	id: "4a057a3c-1e35-46d5-8909-320aa6cfbd55",
	organizationId: "org",
	conversationId: "home:one",
	runId: "run",
	sourceKind: "approved_write" as const,
	sourceId: "approval",
	objectKey: "home-tool-results/org/canonical",
	sha256: "a".repeat(64),
	byteSize: 12,
	contentType: "application/json",
	createdAt: "2026-09-22T00:00:00.000Z",
	expiresAt: "2026-09-23T00:00:00.000Z",
	evictedAt: null,
	evictionReason: null,
};

function input(bucket: R2Bucket) {
	return {
		db: {} as never,
		bucket,
		organizationId: "org",
		conversationId: "home:one",
		runId: "run",
		sourceKind: "approved_write" as const,
		sourceId: "approval",
		value: { ok: true },
		now: new Date("2026-09-22T00:00:00.000Z"),
	};
}

afterEach(() => {
	vi.resetAllMocks();
});

describe("retainKernelToolResult", () => {
	it("returns no reference when deletion wins before the conditional insert", async () => {
		vi.mocked(queries.getReadableKernelToolResultBySource).mockResolvedValue(
			null,
		);
		vi.mocked(queries.insertKernelToolResultWithRetention).mockRejectedValue(
			new Error("conversation is unavailable"),
		);
		vi.mocked(queries.getKernelToolResultById).mockResolvedValue(null);
		expect(
			await retainKernelToolResult(
				input({ put: vi.fn(async () => ({})) } as never),
			),
		).toBeNull();
	});

	it("does not return a reference when the new row evicts itself", async () => {
		vi.mocked(queries.getReadableKernelToolResultBySource).mockResolvedValue(
			null,
		);
		vi.mocked(queries.insertKernelToolResultWithRetention).mockImplementation(
			async (_db, value) => ({
				result: { ...canonical, ...value },
				evicted: [
					{
						id: value.id,
						objectKey: value.objectKey,
						sha256: value.sha256,
						evictedAt: value.now,
					},
				],
			}),
		);
		vi.mocked(queries.deleteEvictedKernelToolResult).mockResolvedValue(true);
		const bucket = {
			put: vi.fn(async () => ({})),
			delete: vi.fn(async () => undefined),
		};
		expect(
			await retainKernelToolResult(input(bucket as unknown as R2Bucket)),
		).toBeNull();
		expect(bucket.delete).toHaveBeenCalledOnce();
	});
});
