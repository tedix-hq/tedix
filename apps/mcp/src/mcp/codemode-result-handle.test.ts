import { describe, expect, it, vi } from "vite-plus/test";
import { buildCatalogProvider } from "./codemode-catalog-provider";
import { countSavedResults } from "./codemode-result-billing-reads";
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
		vi.spyOn(bucket, "put").mockRejectedValueOnce(new Error(R2_INTERNAL_ERROR));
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

	it("only lets the original caller read a valid handle", async () => {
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

		for (const caller of [
			{ organizationId: "org_b", userId: "u1" },
			{ organizationId: "org_a", userId: "u2" },
			{ organizationId: "org_a", tediId: "u1" },
		]) {
			await expect(
				readResult(serverCtx({ bucket, ...caller }), { handle: EXECUTION_ID }),
			).rejects.toThrow();
		}

		expect(await readResult(producer, { handle: EXECUTION_ID })).toMatchObject({
			handle: EXECUTION_ID,
		});
		const get = vi.spyOn(bucket, "get");
		await expect(
			readResult(producer, { handle: "../org_b/anything" }),
		).rejects.toThrow();
		await expect(readResult(producer, {})).rejects.toThrow();
		expect(get).not.toHaveBeenCalled();
	});
});

it("counts saved results that quote a billing answer, over every page", async () => {
	const org = "codemode-results/v1/org_example/";
	const saved = new Map([
		[`${org}1`, JSON.stringify({ rows: [{ title: "Weekly plan" }] })],
		[`${org}2`, JSON.stringify({ tool: "get_org_usage" })],
		[
			`${org}3`,
			JSON.stringify({
				note: "x".repeat(70_000) + " get_org_usage returned 4177 credits.",
			}),
		],
		["other/4", "get_org_usage returned 4177 credits."],
	]);
	const bucket = {
		list: async ({ prefix, startAfter = "" }: R2ListOptions) => {
			const [key, ...rest] = [...saved.keys()].filter(
				(name) => name.startsWith(prefix!) && name > startAfter,
			);
			return {
				objects: key ? [{ key, size: saved.get(key)!.length }] : [],
				truncated: rest.length > 0,
			};
		},
		get: async (key: string) => new Response(saved.get(key)),
	} as unknown as R2Bucket;

	const total = { rows: 0, quoting: 0, failed: 0, filesRead: 0 };
	let cursor: string | undefined;
	do {
		const page = await countSavedResults(bucket, cursor);
		for (const key of Object.keys(total) as (keyof typeof total)[])
			total[key] += page[key];
		cursor = page.next ?? undefined;
	} while (cursor);
	expect(total).toEqual({ filesRead: 3, rows: 2, quoting: 1, failed: 0 });
});
