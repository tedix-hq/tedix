import { externalAgentPrincipals } from "@tedix/db/schema-pg/tables/external-agents";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../../../test/core-postgres";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import type { BaseContext } from "../../orpc";
import { settleAttemptProcedure } from "./attempt-heartbeat-settle";

const { session, enqueueMessage } = vi.hoisted(() => ({
	session: vi.fn(),
	enqueueMessage: vi.fn(),
}));
vi.mock(
	"@tedix/db/queries/external-agent-identity/mcp-credentials",
	async (original) => ({
		...(await original<
			typeof import("@tedix/db/queries/external-agent-identity/mcp-credentials")
		>()),
		resolveAuthorizedExternalAgentMcpSession: session,
	}),
);
vi.mock("../../../services/feed-outcome-summary", () => ({
	summarizeFeedOutcome: async () => null,
}));
vi.mock("../cognitive-runtime", () => ({ cognitiveRuntimeContractRouter: {} }));
vi.mock("@orpc/server", async (original) => ({
	...(await original<typeof import("@orpc/server")>()),
	createRouterClient: () => ({ enqueueMessage }),
}));

const id = "11111111-1111-4111-8111-111111111111";
afterEach(() => {
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

async function fixture(
	sourceSessionKey: string,
	source = "tedi.start_agent_run",
) {
	const core = await migratedCoreFixture();
	const db = core.db;
	await seedCoreOrganizations(db, "org");
	const now = Date.now();
	await db.insert(externalAgentPrincipals).values({
		id: "bot",
		organizationId: "org",
		key: "codex",
		displayName: "Coding agent",
		status: "active",
		credentialBindingType: "github_actions_oidc",
		credentialBindingId: "repo:example/repo:environment:run",
		createdByType: "user",
		createdById: "owner",
		createdAt: new Date(now).toISOString(),
		updatedAt: new Date(now).toISOString(),
	});
	await createWorkItem(db, {
		id,
		orgId: "org",
		title: "Rename the button",
		sourceSessionKey,
		provenance: {
			source,
			sessionKey: sourceSessionKey,
		},
		stewardType: "tedi",
		stewardId: "tedi-1",
		createdAt: new Date(now).toISOString(),
	});
	await core.engine.query(
		"UPDATE work_items SET disposition='accepted', work_kind='coding', acceptance_contract=$1 WHERE id=$2",
		[JSON.stringify({ version: 1, doneLooksLike: "Renamed." }), id],
	);
	// Seed the running Attempt directly; admission is outside this suite.
	const at = (ms: number) => `'${new Date(ms).toISOString()}'`;
	await seedUnchecked(
		core.engine,
		`INSERT INTO work_attempts (id, admission_id, org_id, work_item_id, executor_type,
			executor_id, executor_session_id, external_session_key, attempt_number,
			started_at, heartbeat_at, expires_at)
		VALUES ('attempt-1', 'admission-1', 'org', '${id}', 'external_agent', 'bot',
			'session', 'codex:run', 1, ${at(now)}, ${at(now)}, ${at(now + 300000)})`,
	);
	session.mockResolvedValue({
		session: {
			externalSessionKey: "codex:run",
			harness: "codex",
			modelId: "fictional-model",
			modelVersion: "fictional-version",
			creditEligible: false,
		},
	});
	const context = {
		db,
		env: {},
		organizationId: "org",
		authType: "service-binding",
		headers: new Headers(),
		externalAgentPrincipalId: "bot",
		externalAgentSessionId: "session",
		externalAgentClientRecordId: "client",
	} as BaseContext;
	const settle = (outcome: "succeeded" | "failed" | "cancelled") =>
		settleAttemptProcedure["~orpc"].handler!({
			context,
			input: {
				id,
				attemptId: "attempt-1",
				outcome,
				summary: "Stopped by the person",
				metadata: {
					runnerTelemetry: {
						executor: "codex",
						model: "fictional-model",
						provider: "openai",
						reasoningEffort: null,
						brief: "",
						finalMessage: "",
						tools: {},
						usage: { input: 12, cached: 0, output: 3, reasoning: 0 },
						startedAt: new Date(now).toISOString(),
						finishedAt: new Date(now).toISOString(),
						heartbeatAt: new Date(now).toISOString(),
						outcome: "stopped",
						shas: [],
						workItems: [],
						corrections: [],
						source: "wrapper",
					},
				},
			},
			path: [],
			procedure: settleAttemptProcedure,
			signal: undefined,
			lastEventId: undefined,
		});
	const settleEvents = async () =>
		(await core.engine.query("SELECT id FROM work_events ORDER BY id")).rows;
	return { settle, settleEvents };
}

describe("settling an agent run started from a tedi chat", () => {
	it.each([
		["agent:main:chat-1", "tedi.start_agent_run"],
		["message-api-chat", "tedi.start_agent_run"],
		["agent:main:chat-1", "tedi.open_work_item"],
	])(
		"messages %s once for Work from %s, and a repeated settle does not send again",
		async (sessionKey, source) => {
			enqueueMessage.mockResolvedValue({ status: "queued" });
			const { settle, settleEvents } = await fixture(sessionKey, source);
			const settled = await settle("cancelled");
			expect(settled).toMatchObject({ attempt: { outcome: "cancelled" } });
			expect(enqueueMessage).toHaveBeenCalledTimes(1);
			expect(enqueueMessage).toHaveBeenCalledWith({
				tediId: "tedi-1",
				conversationId: sessionKey,
				idempotencyKey: "agent-run-ended:attempt-1",
				content: expect.stringContaining(
					`The run for "Rename the button" ended: cancelled. Stopped by the person. Task: /work/items/${id}`,
				),
				metadata: { source: "agent-run-ended", dispatchMode: "async" },
			});
			const events = await settleEvents();
			expect((await settle("cancelled")).attempt).toEqual(settled.attempt);
			await expect(settle("succeeded")).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect(await settleEvents()).toEqual(events);
			expect(enqueueMessage).toHaveBeenCalledTimes(1);
		},
	);

	it("still settles when the message cannot be sent", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		enqueueMessage.mockRejectedValue(new Error("runtime down"));
		const { settle } = await fixture("agent:main:chat-1");
		await expect(settle("failed")).resolves.toMatchObject({
			attempt: { outcome: "failed" },
		});
		expect(enqueueMessage).toHaveBeenCalledTimes(1);
	});
});
