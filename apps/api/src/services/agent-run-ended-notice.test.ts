import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { workAttempts } from "@tedix/db/schema/work-items";
import { createWorkItem } from "@tedix/db/queries/work-items/crud";
import type { BaseContext } from "../rpc/orpc";
import {
	agentRunEndedHomeMessage,
	agentRunEndedMessage,
	agentRunQuestionMessage,
	notifyAgentRunEnded,
	notifyAgentRunQuestion,
} from "./agent-run-ended-notice";

const workItemId = "11111111-1111-4111-8111-111111111111";
afterEach(() => {
	vi.restoreAllMocks();
});

async function fixture({
	sourceSessionKey = "agent:main:chat-1" as string | null,
	outcome = "succeeded" as
		| "succeeded"
		| "landed_unverified"
		| "failed"
		| "cancelled"
		| "rejected",
	executorType = "external_agent" as "external_agent" | "tedi",
	steward = true,
	summary = "Changed the label.\nTests pass." as string | null,
} = {}) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// The notice reads finished Attempts; admission is not under test.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	sqlite.exec(
		"INSERT INTO organizations(id,name,slug) VALUES('org','Org','org')",
	);
	const db = createDbClient(createD1Facade(sqlite));
	const now = new Date().toISOString();
	const work = await createWorkItem(db, {
		id: workItemId,
		orgId: "org",
		title: "Rename the button",
		sourceSessionKey: sourceSessionKey ?? undefined,
		...(steward ? { stewardType: "tedi" as const, stewardId: "tedi-1" } : {}),
		createdAt: now,
	});
	const [attempt] = await db
		.insert(workAttempts)
		.values({
			id: "attempt-1",
			orgId: "org",
			workItemId,
			executorType,
			executorId: "codex",
			...(executorType === "external_agent"
				? { executorSessionId: "session-1", externalSessionKey: "codex:1" }
				: {}),
			attemptNumber: 1,
			runtimeState: outcome === "succeeded" ? "finished" : "failed",
			outcome,
			summary,
			startedAt: now,
			heartbeatAt: now,
			finishedAt: now,
		})
		.returning();
	const context = {
		db,
		organizationId: "org",
		authType: "oidc",
		userId: "runner-owner",
		headers: new Headers(),
	} as BaseContext;
	const enqueue = vi.fn(async () => ({ status: "queued" }));
	return { db, work, attempt: attempt!, context, enqueue };
}

describe("agent run ended notice", () => {
	it("reports the end of a run to the workspace conversation that started it", async () => {
		const workspaceId = "22222222-2222-4222-8222-222222222222";
		const conversationId = "33333333-3333-4333-8333-333333333333";
		const sourceSessionKey = `workspace:${workspaceId}:${conversationId}`;
		const { work, attempt, context, enqueue } = await fixture({
			sourceSessionKey,
			steward: false,
			outcome: "rejected",
		});
		const reportAgentRun = vi.fn(async () => null);
		const workspaceContext = {
			...context,
			env: { WORKSPACE_RUNTIME: { reportAgentRun } },
		} as unknown as BaseContext;
		const started = {
			...work,
			sourceIntentId: `${sourceSessionKey}:turn-1`,
			executorId: "codex",
		};
		const sha = "c".repeat(40);
		await expect(
			notifyAgentRunEnded(
				workspaceContext,
				started,
				{
					...attempt,
					metadata: {
						settlement: { mode: "commit", commitShas: [sha] },
						laneResult: { unverified: "Not tried on a phone" },
					},
				},
				enqueue,
			),
		).resolves.toBe("sent");
		expect(enqueue).not.toHaveBeenCalled();
		expect(reportAgentRun).toHaveBeenCalledExactlyOnceWith(
			{ organizationId: "org", workspaceId },
			expect.objectContaining({
				kind: "ended",
				conversationId,
				sourceTurnId: "turn-1",
				workItemId,
				attemptId: attempt.id,
				outcome: "failed",
				commits: [sha],
				unverified: "Not tried on a phone",
			}),
		);
	});

	it("tells the workspace conversation when its run asks a question", async () => {
		const workspaceId = "22222222-2222-4222-8222-222222222222";
		const conversationId = "33333333-3333-4333-8333-333333333333";
		const { work, context, enqueue } = await fixture({
			sourceSessionKey: `workspace:${workspaceId}:${conversationId}`,
			steward: false,
		});
		const reportAgentRun = vi.fn(async () => null);
		const workspaceContext = {
			...context,
			env: { WORKSPACE_RUNTIME: { reportAgentRun } },
		} as unknown as BaseContext;
		await expect(
			notifyAgentRunQuestion(
				workspaceContext,
				{ ...work, executorId: "codex" },
				{ attemptId: "attempt-1", seq: 4 },
				enqueue,
			),
		).resolves.toBe("sent");
		expect(enqueue).not.toHaveBeenCalled();
		expect(reportAgentRun).toHaveBeenCalledExactlyOnceWith(
			{ organizationId: "org", workspaceId },
			expect.objectContaining({
				kind: "question",
				conversationId,
				attemptId: "attempt-1",
				seq: 4,
				executor: "codex",
			}),
		);
	});

	it("sends the result and Work link to the originating tedi chat", async () => {
		const { work, attempt, context, enqueue } = await fixture();
		await expect(
			notifyAgentRunEnded(context, work, attempt, enqueue),
		).resolves.toBe("sent");
		expect(enqueue).toHaveBeenCalledTimes(1);
		const [sentContext, message] = enqueue.mock.calls[0] as unknown as [
			BaseContext,
			{ content: string },
		];
		expect(message).toMatchObject({
			tediId: "tedi-1",
			conversationId: "agent:main:chat-1",
			idempotencyKey: "agent-run-ended:attempt-1",
		});
		expect(message.content).toContain("Changed the label.");
		expect(message.content).toContain(`/work/items/${workItemId}`);
		expect(sentContext).toMatchObject({
			authType: "service-binding",
			organizationId: "org",
		});
		expect(sentContext.userId).toBeUndefined();
	});

	it.each([
		["no source conversation", { sourceSessionKey: null }],
		["a session that is not a tedi chat", { sourceSessionKey: "codex:abc" }],
		["no tedi steward", { steward: false }],
		["a tedi executor", { executorType: "tedi" as const }],
	])("sends nothing for Work with %s", async (_name, options) => {
		const { db, work, attempt, context, enqueue } = await fixture(options);
		await expect(
			notifyAgentRunEnded(context, work, attempt, enqueue),
		).resolves.toBe("skipped");
		expect(enqueue).not.toHaveBeenCalled();
		const [row] = await db.select().from(workAttempts);
		expect(row!.metadata).toEqual({});
	});

	it.each([
		[
			"throws",
			async () => {
				throw new Error("runtime down");
			},
		],
		["is refused", async () => ({ status: "failed", error: "unreachable" })],
	])(
		"does not throw when the message %s, and a later report can send",
		async (_name, failing) => {
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			const { work, attempt, context, enqueue } = await fixture();
			await expect(
				notifyAgentRunEnded(context, work, attempt, failing),
			).resolves.toBe("failed");
			await expect(
				notifyAgentRunEnded(context, work, attempt, enqueue),
			).resolves.toBe("sent");
		},
	);

	it("reports to the tedi that started the run in the person's chat", async () => {
		const { work, attempt, context, enqueue } = await fixture({
			sourceSessionKey: "home:os:chat-7",
		});
		const enqueueHome = vi.fn(async () => ({ status: "queued" }));
		await expect(
			notifyAgentRunEnded(context, work, attempt, enqueue, enqueueHome),
		).resolves.toBe("sent");
		expect(enqueue).not.toHaveBeenCalled();
		expect(enqueueHome).toHaveBeenCalledTimes(1);
		const [sentContext, message] = enqueueHome.mock.calls[0] as unknown as [
			BaseContext,
			unknown,
		];
		expect(message).toMatchObject({
			organizationId: "org",
			conversationId: "home:os:chat-7",
			delegateToTediId: "tedi-1",
			idempotencyKey: "agent-run-ended-attempt-1",
		});
		expect(sentContext).toMatchObject({
			authType: "service-binding",
			organizationId: "org",
		});
		expect(sentContext.userId).toBeUndefined();
	});

	it.each([
		["no tedi steward", { steward: false }],
		["a tedi executor", { executorType: "tedi" as const }],
	])(
		"sends nothing to the person's chat for Work with %s",
		async (_name, options) => {
			const { work, attempt, context, enqueue } = await fixture({
				sourceSessionKey: "home:os:chat-7",
				...options,
			});
			const enqueueHome = vi.fn(async () => ({ status: "queued" }));
			expect(agentRunEndedHomeMessage(work, attempt)).toBeNull();
			await expect(
				notifyAgentRunEnded(context, work, attempt, enqueue, enqueueHome),
			).resolves.toBe("skipped");
			expect(enqueueHome).not.toHaveBeenCalled();
		},
	);

	it("does not throw when Home refuses the message, and a later report can send", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const { work, attempt, context, enqueue } = await fixture({
			sourceSessionKey: "home:os:chat-7",
		});
		const enqueueHome = vi.fn(async () => ({ status: "queued" }));
		await expect(
			notifyAgentRunEnded(context, work, attempt, enqueue, async () => {
				throw new Error("Access denied to Home conversation");
			}),
		).resolves.toBe("failed");
		await expect(
			notifyAgentRunEnded(context, work, attempt, enqueue, enqueueHome),
		).resolves.toBe("sent");
		expect(enqueue).not.toHaveBeenCalled();
	});

	it("bounds the note without losing the Work link", async () => {
		const { work, attempt } = await fixture();
		const long = agentRunEndedMessage(work, {
			...attempt,
			summary: "x".repeat(900),
		})!;
		expect(long.content.match(/x+/)?.[0]).toHaveLength(500);
		expect(long.content).toContain(`/work/items/${workItemId}`);
	});

	it("wakes the launching tedi once per question and only for tedi chats", async () => {
		const { work } = await fixture();
		const message = agentRunQuestionMessage(work, "attempt-1", 7)!;
		expect(message).toMatchObject({
			tediId: "tedi-1",
			conversationId: "agent:main:chat-1",
			idempotencyKey: "agent-run-question:attempt-1:7",
		});
		expect(message.content).toContain(`/work/items/${workItemId}`);
		const other = await fixture({ sourceSessionKey: "workspace:x" });
		expect(agentRunQuestionMessage(other.work, "attempt-1", 7)).toBeNull();
	});
});
