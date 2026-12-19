import * as pgTables from "@tedix/db/schema-pg/core";
import "./__tests__/kernel-runtime-work-mocks";
import * as grants from "@tedix/db/queries/kernel-conversation-access";
import * as toolResults from "@tedix/db/queries/kernel-tool-results";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	ORG_ID,
	createContext,
	createKernelRuntimeClient,
	createKernelRuntimeDb,
	grantRow,
	normalizeKernelRuntimeRunInsert,
} from "./__tests__/kernel-runtime-db";

afterEach(() => vi.restoreAllMocks());

it("logs a retained result bucket failure once and returns SERVICE_UNAVAILABLE", async () => {
	const db = await createKernelRuntimeDb();
	const conversationId = "home:overload";
	const runId = "home-overload";
	const resultId = crypto.randomUUID();
	const sha256 = "a".repeat(64);
	await db.seed(pgTables.kernelRuntimeRuns, [
		normalizeKernelRuntimeRunInsert({
			id: runId,
			organizationId: ORG_ID,
			conversationId,
		}),
	]);
	vi.spyOn(toolResults, "getReadableKernelToolResult").mockResolvedValue({
		id: resultId,
		organizationId: ORG_ID,
		conversationId,
		runId,
		sourceKind: "direct_read",
		sourceId: "direct-read",
		objectKey: "test-result",
		sha256,
		byteSize: 1,
		contentType: "application/json",
		createdAt: "2026-01-01T00:00:00.000Z",
		expiresAt: "2099-01-01T00:00:00.000Z",
		evictedAt: null,
		evictionReason: null,
	});
	const get = vi.fn().mockRejectedValue(new Error("private storage details"));
	const client = createKernelRuntimeClient(
		createContext(db, { env: { TEDI_R2_BUCKET: { get } } }),
	);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});

	await expect(
		client.readToolResult({ conversationId, resultId, sha256 }),
	).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
		message: "Retained result read failed",
	});
	expect(get).toHaveBeenCalledWith("test-result");
	expect(log).toHaveBeenCalledExactlyOnceWith(
		"[Kernel Runtime] Retained result read failed",
		{ exception: { type: "Error" } },
	);
});

describe("Home event reads during a grant lookup outage", () => {
	it("returns SERVICE_UNAVAILABLE without settling the Home run or its delegation, then resumes", async () => {
		const db = await createKernelRuntimeDb();
		await db.seed(pgTables.kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "home-overload",
				organizationId: ORG_ID,
				conversationId: "home:overload",
				status: "running",
				delegatedTediId: "tedi-cto",
				childRunId: "child-overload",
			}),
		]);
		const client = createKernelRuntimeClient(createContext(db));
		const before = structuredClone(await db.read(pgTables.kernelRuntimeRuns));
		const lookup = vi
			.spyOn(grants, "listKernelConversationGrants")
			.mockRejectedValue(new Error("D1_ERROR: overloaded"));
		await expect(
			client.readRunEvents({ runId: "home-overload", offset: 0 }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(await db.read(pgTables.kernelRuntimeRuns)).toEqual(before);
		expect(await db.read(pgTables.kernelRuntimeEvents)).toEqual([]);
		lookup.mockRestore();
		await expect(
			client.readRunEvents({ runId: "home-overload", offset: 0 }),
		).resolves.toMatchObject({ stream: { offset: 0, closed: false } });
		expect((await db.read(pgTables.kernelRuntimeRuns))[0]).toMatchObject({
			status: "running",
			childRunId: "child-overload",
		});
	});

	it("keeps a real grant denial FORBIDDEN", async () => {
		const db = await createKernelRuntimeDb({
			grantRows: [
				grantRow({
					conversationId: "home:private",
					userId: "someone-else",
					access: "owner",
				}),
			],
		});
		await db.seed(pgTables.kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "private-run",
				organizationId: ORG_ID,
				conversationId: "home:private",
				status: "running",
			}),
		]);
		const client = createKernelRuntimeClient(createContext(db));
		await expect(
			client.readRunEvents({ runId: "private-run" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
