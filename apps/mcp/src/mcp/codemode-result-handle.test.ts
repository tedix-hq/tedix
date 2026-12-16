import { describe, expect, it, vi } from "vite-plus/test";
import { buildCatalogProvider } from "./codemode-catalog-provider";
import {
	codeModeResultOwner,
	createCodeModeResultStore,
} from "./codemode-result-store";
import { shapeCodeModeResultWithHandle } from "./codemode-results";
import type { ServerContext } from "./server-context";

const EXECUTION_ID = "2f6c1e6e-6b1e-4b7e-9c6e-3f1a2b3c4d5e";
const R2_INTERNAL_ERROR = "put: Internal error (10043)";

class FakeBucket {
	objects = new Map<
		string,
		{ body: string; customMetadata?: Record<string, string> }
	>();
	async put(
		key: string,
		body: string,
		options?: { customMetadata?: Record<string, string> },
	) {
		this.objects.set(key, { body, customMetadata: options?.customMetadata });
	}
	async get(key: string) {
		const stored = this.objects.get(key);
		if (!stored) return null;
		return {
			customMetadata: stored.customMetadata,
			text: async () => stored.body,
		};
	}
	async delete(key: string) {
		this.objects.delete(key);
	}
}

function serverCtx(input: {
	bucket: FakeBucket | null;
	organizationId: string;
	userId?: string;
	tediId?: string;
}): ServerContext {
	return {
		loadedTools: new Map(),
		app: { organizationId: input.organizationId },
		env: input.bucket ? { AGGREGATE_CACHE: input.bucket } : {},
		callerIdentity: {
			authType: "user",
			organizationId: input.organizationId,
			...(input.userId ? { userId: input.userId } : {}),
			...(input.tediId ? { tediId: input.tediId } : {}),
		},
	} as unknown as ServerContext;
}

function oversizedPage(rows = 400): { data: Record<string, unknown>[] } {
	return {
		data: Array.from({ length: rows }, (_, i) => ({
			id: `31090c72-e6eb-4bc1-b3a1-4d799845${String(i).padStart(4, "0")}`,
			title: `work item ${i} with a long descriptive title carrying detail`,
			description: "long description body ".repeat(12),
		})),
	};
}

async function readResult(
	ctx: ServerContext,
	input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const tools = buildCatalogProvider(ctx, undefined).tools as Record<
		string,
		{ execute: (input: unknown) => Promise<unknown> }
	>;
	return (await tools.read_result!.execute(input)) as Record<string, unknown>;
}

describe("Code Mode result handles", () => {
	it("returns a readable handle after retrying a transient R2 write failure", async () => {
		const bucket = new FakeBucket();
		const put = vi
			.spyOn(bucket, "put")
			.mockRejectedValueOnce(new Error(R2_INTERNAL_ERROR));
		const producer = serverCtx({
			bucket,
			organizationId: "org_a",
			userId: "u1",
		});
		const result = oversizedPage();

		expect(
			await shapeCodeModeResultWithHandle(result, {
				store: createCodeModeResultStore(
					producer.env,
					codeModeResultOwner(producer),
				),
				executionId: EXECUTION_ID,
			}),
		).toMatchObject({ __tedix_result_handle: true, handle: EXECUTION_ID });
		expect(put).toHaveBeenCalledTimes(2);
		expect(put.mock.calls[1]).toEqual(put.mock.calls[0]);
		expect(
			await readResult(producer, { handle: EXECUTION_ID, path: "data[399]" }),
		).toMatchObject({ complete: true, value: result.data[399] });
	});

	it("returns the truncation envelope and logs the error code if the retry fails", async () => {
		const bucket = new FakeBucket();
		const put = vi
			.spyOn(bucket, "put")
			.mockRejectedValue(new Error(R2_INTERNAL_ERROR));
		const producer = serverCtx({
			bucket,
			organizationId: "org_a",
			userId: "u1",
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		try {
			expect(
				await shapeCodeModeResultWithHandle(oversizedPage(), {
					store: createCodeModeResultStore(
						producer.env,
						codeModeResultOwner(producer),
					),
					executionId: EXECUTION_ID,
				}),
			).toMatchObject({ __tedix_truncated: true });
			expect(put).toHaveBeenCalledTimes(2);
			expect(warn).toHaveBeenCalledWith(
				expect.objectContaining({ errorCode: 10043 }),
			);
		} finally {
			warn.mockRestore();
		}
	});

	it("refuses a handle from another organization or another user", async () => {
		const bucket = new FakeBucket();
		const producer = serverCtx({
			bucket,
			organizationId: "org_a",
			userId: "u1",
		});
		await shapeCodeModeResultWithHandle(oversizedPage(), {
			store: createCodeModeResultStore(
				producer.env,
				codeModeResultOwner(producer),
			),
			executionId: EXECUTION_ID,
		});

		const otherOrg = serverCtx({
			bucket,
			organizationId: "org_b",
			userId: "u1",
		});
		await expect(
			readResult(otherOrg, { handle: EXECUTION_ID }),
		).rejects.toThrow(/unknown, expired, or was produced for another/);

		const otherUser = serverCtx({
			bucket,
			organizationId: "org_a",
			userId: "u2",
		});
		await expect(
			readResult(otherUser, { handle: EXECUTION_ID }),
		).rejects.toThrow(/unknown, expired, or was produced for another/);

		const tedi = serverCtx({ bucket, organizationId: "org_a", tediId: "u1" });
		await expect(readResult(tedi, { handle: EXECUTION_ID })).rejects.toThrow();

		// The producer still reads it; a malformed handle never reaches the bucket.
		expect(await readResult(producer, { handle: EXECUTION_ID })).toMatchObject({
			handle: EXECUTION_ID,
		});
		await expect(
			readResult(producer, { handle: "../org_b/anything" }),
		).rejects.toThrow(/unknown, expired/);
		await expect(readResult(producer, {})).rejects.toThrow(/requires/);
	});
});
