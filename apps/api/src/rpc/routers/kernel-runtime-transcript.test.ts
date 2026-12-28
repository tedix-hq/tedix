import {
	kernelRuntimeEvents,
	kernelRuntimeRuns,
} from "@tedix/db/schema-pg/tables/kernel";
import { tediRuntimeEvents } from "@tedix/db/schema-pg/tables/tedis";
import "./__tests__/kernel-runtime-work-mocks";
import { recordOwnKeyFallback } from "../../services/own-key-fallback-event";
import { describe, expect, it } from "vite-plus/test";
import {
	ORG_ID,
	childRuntimeEvent,
	createContext,
	createKernelRuntimeClient,
	createKernelRuntimeDb,
	normalizeKernelRuntimeEventInsert,
	normalizeKernelRuntimeRunInsert,
} from "./__tests__/kernel-runtime-db";

const conversationId = "home:test";
const delegation = {
	runId: "home-run",
	delegatedTediId: "tedi-cpo",
	childRunId: "child-run",
};
const d1NetworkError =
	"D1_ERROR: Failed to parse body as JSON, got: Error: Network connection lost.";

async function transcriptFixture() {
	const db = await createKernelRuntimeDb();
	const client = createKernelRuntimeClient(createContext(db));
	return {
		db,
		client,
		read: (input: { limit?: number; cursor?: string } = {}) =>
			client.readMessages({ conversationId, ...input }),
		addEvent: async (
			event: { id: string } & Partial<
				Parameters<typeof normalizeKernelRuntimeEventInsert>[0]
			>,
		) =>
			await db.seed(kernelRuntimeEvents, [
				normalizeKernelRuntimeEventInsert({
					conversationId,
					organizationId: ORG_ID,
					kind: "message.completed",
					...event,
				}),
			]),
		finishChild: async () =>
			await db.seed(tediRuntimeEvents, [
				childRuntimeEvent({
					id: "child-completed",
					kind: "run.completed",
					runId: delegation.childRunId,
					tediId: delegation.delegatedTediId,
					payload: { status: "completed", content: "Child finished." },
					createdAt: "2026-06-06T08:02:00.000Z",
				}),
			]),
	};
}

describe("kernel runtime router: transcript", () => {
	it("marks only the replies whose run moved from an own key to Tedix credits", async () => {
		const { db, addEvent, read } = await transcriptFixture();
		const runs = ["at-limit", "failed-call", "own-key-only"];
		await db.seed(
			kernelRuntimeRuns,
			runs.map((id) =>
				normalizeKernelRuntimeRunInsert({
					id,
					organizationId: ORG_ID,
					conversationId,
					status: "running",
				}),
			),
		);
		const move = {
			plane: "organization_kernel" as const,
			request: {
				organizationId: ORG_ID,
				runId: "at-limit",
				source: "kernel" as const,
			},
			ownKeyFallback: {
				kind: "key" as const,
				name: "Azure OpenAI",
				reason: "spend_limit_reached" as const,
			},
		};
		const { db: coreDb } = createContext(db);
		// Every call of the run moves; another organization's run stays untouched.
		await recordOwnKeyFallback(coreDb, move);
		await recordOwnKeyFallback(coreDb, move);
		await recordOwnKeyFallback(coreDb, {
			...move,
			request: {
				...move.request,
				organizationId: "org-other",
				runId: "own-key-only",
			},
		});
		const retry = {
			operation: "model_fallback",
			from: "openai/gpt-6",
			to: "azure-openai/gpt-6-luna",
			reason: "quota_exhausted",
			fromPayer: "tenant",
			ordinal: 1,
			policyVersion: 1,
		};
		await addEvent({
			id: "moved",
			kind: "step.retry",
			runId: "failed-call",
			payload: { ...retry, toPayer: "tedix" },
		});
		await addEvent({
			id: "stayed",
			kind: "step.retry",
			runId: "own-key-only",
			payload: { ...retry, toPayer: "tenant" },
		});
		for (const runId of runs)
			await addEvent({
				id: `reply-${runId}`,
				runId,
				payload: { role: "assistant", content: "Answer" },
			});

		const { messages } = await read();
		expect(
			Object.fromEntries(
				messages.map(({ runId, metadata }) => [
					runId,
					metadata?.ownKeyFallback,
				]),
			),
		).toEqual({
			"at-limit": move.ownKeyFallback,
			"failed-call": {
				kind: "key",
				name: "OpenAI",
				reason: "balance_exhausted",
			},
			"own-key-only": undefined,
		});
	});

	it("keeps Home messages readable when child status enrichment fails", async () => {
		const { db, addEvent, finishChild, read } = await transcriptFixture();
		addEvent({
			...delegation,
			id: "assistant-delegated",
			payload: { role: "assistant", content: "I delegated this Home turn." },
		});
		finishChild();
		expect((await read()).messages).toMatchObject([
			{ metadata: { metadata: { childRunStatus: "completed" } } },
		]);

		db.controls.childRuntimeSelectError = new Error(d1NetworkError);
		expect((await read()).messages).toMatchObject([
			{ id: "assistant-delegated", content: "I delegated this Home turn." },
		]);
	});

	it.each([
		{ cachedStatus: undefined, receiptStatus: "canceled" },
		{ cachedStatus: "running", receiptStatus: "running" },
	])(
		"shows one canceled delegation receipt after a late child completion (cached $cachedStatus)",
		async ({ cachedStatus, receiptStatus }) => {
			const { db, addEvent, finishChild, read } = await transcriptFixture();
			const canceledAt = "2026-06-06T08:01:00.000Z";
			const canceledPreview = "Home run canceled by operator";
			await db.seed(kernelRuntimeRuns, [
				normalizeKernelRuntimeRunInsert({
					id: delegation.runId,
					organizationId: ORG_ID,
					conversationId,
					status: "canceled",
					delegatedTediId: delegation.delegatedTediId,
					childRunId: delegation.childRunId,
					preview: canceledPreview,
					metadata: {
						childRunStatus: cachedStatus,
						childRunPreview: "Child still working",
					},
					completedAt: canceledAt,
					updatedAt: canceledAt,
				}),
			]);
			const { childRunId, delegatedTediId } = delegation;
			addEvent({
				...delegation,
				id: "delegation-ack",
				payload: {
					role: "assistant",
					content: "On it — delegating to CPO now.",
					metadata: {
						childRunId,
						delegatedTediId,
						homeNarration: "delegation_ack",
					},
				},
			});
			addEvent({
				...delegation,
				id: "delegation-canceled",
				messageId: "home-run:async-completion:assistant",
				payload: {
					role: "assistant",
					content: "The delegated tedi assignment was canceled.",
					metadata: {
						asyncCompletion: true,
						childRunId,
						delegatedTediId,
						homeNarration: "delegation_status_only",
					},
				},
				createdAt: canceledAt,
			});
			finishChild();

			expect((await read()).messages).toMatchObject([
				{
					id: "delegation-ack",
					content: "",
					metadata: {
						metadata: {
							childRunId,
							delegatedTediId,
							childRunStatus: receiptStatus,
							delegationStatus: "canceled",
							childRunPreview: canceledPreview,
							progress: { label: "Stopped" },
						},
					},
				},
			]);
		},
	);

	it("keeps the real child answer and drops the older delegation acknowledgment", async () => {
		const { addEvent, read } = await transcriptFixture();
		addEvent({
			...delegation,
			id: "relay-ack",
			payload: {
				role: "assistant",
				content:
					"I delegated this Home turn to the selected tedi and linked the child run back to Home.",
				metadata: { childRunId: delegation.childRunId, homeSubject: true },
			},
		});
		addEvent({
			...delegation,
			id: "relay-completion",
			messageId: "home-run:async-completion:assistant",
			payload: {
				role: "assistant",
				content: "Outcome: succeeded\n\nThe migration shipped.",
			},
			createdAt: "2026-06-06T08:01:00.000Z",
		});

		expect((await read()).messages).toMatchObject([
			{
				id: "home-run:async-completion:assistant",
				content: "The migration shipped.",
			},
		]);
	});

	it("hides the internal inbox-wake prompt while showing the operator message", async () => {
		const { addEvent, read } = await transcriptFixture();
		addEvent({
			id: "wake-input",
			kind: "message.received",
			payload: {
				role: "user",
				content: "[System: A delegated task completed — summarize the result]",
				metadata: { dispatchMode: "kernel-inbox-wake" },
			},
		});
		addEvent({
			id: "operator-input",
			kind: "message.received",
			payload: { role: "user", content: "What workflows do we have?" },
		});

		expect((await read()).messages).toMatchObject([
			{ role: "user", content: "What workflows do we have?" },
		]);
	});

	it("keeps Home reads usable when the shared D1 history query flakes", async () => {
		const { db, client, read } = await transcriptFixture();
		db.controls.kernelRuntimeSelectError = new Error(d1NetworkError);

		await expect(client.listConversations({ limit: 10 })).resolves.toEqual({
			conversations: [],
			nextCursor: null,
		});
		await expect(read()).resolves.toEqual({ messages: [], nextCursor: null });
	});

	it("paginates this tenant's message rows even with interleaved run events", async () => {
		const { addEvent, read } = await transcriptFixture();
		for (const [id, minute, kind, organizationId] of [
			["foreign-message", 6, "message.completed", "org-other"],
			["run-newer", 5, "run.completed", ORG_ID],
			["message-newer", 4, "message.completed", ORG_ID],
			["run-middle", 3, "run.completed", ORG_ID],
			["message-older", 2, "message.received", ORG_ID],
			["message-oldest", 1, "message.completed", ORG_ID],
		] as const) {
			addEvent({
				id,
				runId: id,
				kind,
				organizationId,
				payload: { content: id },
				createdAt: `2026-06-06T08:0${minute}:00.000Z`,
			});
		}

		const page = await read({ limit: 2 });
		expect(page.messages.map(({ id }) => id)).toEqual([
			"message-older",
			"message-newer",
		]);

		const tail = await read({ limit: 2, cursor: page.nextCursor ?? undefined });
		expect(tail.messages.map(({ id }) => id)).toEqual(["message-oldest"]);
		expect(tail.nextCursor).toBeNull();
	});
});
