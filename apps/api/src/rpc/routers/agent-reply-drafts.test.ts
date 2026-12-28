import { withSignIn } from "@tedix/db/test/sign-in-identity";
import { getAgentTurnDefaults } from "@tedix/db/queries/agent-turn-defaults";
import testDefaults from "./agent-turn-triage.test-fixture";
import { AgentTurnDefaultsSchema } from "@tedix/api-contract/schemas/agent-turn-defaults";
const TEST_DEFAULTS = AgentTurnDefaultsSchema.parse(testDefaults);
const DEFAULT_AGENT_TURN_TRIAGE_POLICY = TEST_DEFAULTS.policy;
vi.mock("@tedix/db/queries/agent-turn-defaults", () => ({
	getAgentTurnDefaults: vi.fn(async () =>
		AgentTurnDefaultsSchema.parse(testDefaults),
	),
}));
vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: vi.fn().mockResolvedValue(null),
}));
import { forgetTedisDeniedUnifiedGatewayScope } from "../../lib/tedi-aih-denied-scopes";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { createRouterClient } from "@orpc/server";
import type { AgentTurnTriagePolicyInput } from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import * as scope from "@tedix/db/core-store/scope";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import {
	annotateAgentTurnAttention,
	judgeHeldWorkQuestion,
} from "./agent-turn-attention";
import { agentTurnTriageContractRouter } from "./agent-turn-triage";
import { REPLY_DRAFT_OWNER_TIMEOUT_S } from "./reply-draft-scheduling";

// Descope's AIH clients on the unified gateway, which may narrow a tedi's scopes.
const descopeClients = vi.hoisted(() => ({
	search: vi.fn(
		async (
			_env: unknown,
			_params: unknown,
		): Promise<{ id: string; tags: string[]; scopes: string[] }[]> => [],
	),
}));
vi.mock("../../services/jev-judgment", async () => ({
	executeJevJudgment: (await import("../../lib/clef-binding.test-fixture"))
		.clefOnTestBinding,
}));
vi.mock("@tedix/auth/aih-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/aih-client")>()),
	searchDescopeMcpServerClients: descopeClients.search,
}));

// The direct reply-draft dispatch reuses the queue consumer's handler.
const directDispatch = vi.hoisted(() => ({
	handle: vi.fn(
		async (_env: unknown, _body: unknown, _opts?: unknown) => "ack",
	),
}));
vi.mock("../../jobs/automation-event-dispatch", () => ({
	handleAutomationEventMessage: directDispatch.handle,
}));

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const FOREIGN_ORG_ID = "00000000-0000-4000-8000-000000000003";
const WORK_ITEM_ID = "00000000-0000-4000-8000-000000000002";
const DRAFTER_ID = "00000000-0000-4000-8000-0000000000a1";
const OTHER_TEDI_ID = "00000000-0000-4000-8000-0000000000a2";
const QUIET = {
	schema: "tedix.decision-capture.v1",
	triage: {
		status: "ok",
		urgency: "later",
		labels: { risky_action: 0.1 },
		urgentLabels: [],
	},
};
const AUTO_SEND = { autoSend: { enabled: true, maxConsecutive: 3 } };
const REVIEW_DRAFT = {
	body: "Yes, push it.",
	rationale: "Tests pass.",
	turnType: "approval",
	reversible: true,
};
const at = (minute: number) =>
	`2026-08-21T00:${String(minute).padStart(2, "0")}:00.000Z`;
const PASSING_GATE = {
	irreversible_step: 0.05,
	correction_or_challenge: 0.05,
	needs_human: 0.05,
};

function clefAnswers(probabilities: Record<string, number>) {
	return {
		answers: Object.fromEntries(
			Object.entries(probabilities).map(([id, noul]) => [
				id,
				{ type: "noul", noul },
			]),
		),
	};
}

/** The stored UTC `YYYY-MM-DD HH:MM:SS` form of a moment `ageMs` ago. */
const storedTimestamp = (ageMs: number) =>
	new Date(Date.now() - ageMs).toISOString().slice(0, 19).replace("T", " ");

let nextId = 0;
const uuid = () =>
	`00000000-0000-4000-8000-${(++nextId).toString(16).padStart(12, "0")}`;

async function fixture(options: { waitUntil?: boolean } = {}) {
	const { db, engine } = await migratedCoreFixture();
	const scoped = vi.spyOn(scope, "coreDb").mockReturnValue(db);
	onTestFinished(() => scoped.mockRestore());
	const run = (sql: string, params: unknown[] = []) =>
		engine.query(sql, params);
	const rows = async (sql: string, params: unknown[] = []) =>
		(await engine.query(sql, params)).rows;
	const row = async (sql: string, params: unknown[] = []) =>
		(await rows(sql, params))[0];
	await run("INSERT INTO organizations (id,name,slug) VALUES ($1,$2,$3)", [
		ORG_ID,
		"Fictional Harbor",
		"fictional-harbor",
	]);
	await run(
		"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES ('registry','Registry','model-catalog','system','shared','active',1,'2026-01-01T00:00:00Z','operator',$1)",
		[
			JSON.stringify({
				modelCatalog: modelCatalogConfig([
					modelCatalogEntry("azure-openai/gpt-6-luna"),
				]),
			}),
		],
	);
	await run(
		"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES ($1,$2,$3,$4,'test')",
		[WORK_ITEM_ID, ORG_ID, "Ship drafts", at(0)],
	);
	for (const [id, user, sub, role] of [
		["m-target", "target-id", "target-sub", "owner"],
		["m-other", "other-id", "other-sub", "admin"],
	])
		await run(
			`${withSignIn("$3", "$4")}
			INSERT INTO organization_members
			(id,organization_id,user_id,email,role,status)
			VALUES ($1,$2,$3,$5,$6,'active')`,
			[id, ORG_ID, user, sub, `${user}@x.test`, role],
		);
	for (const [id, name, slug] of [
		[DRAFTER_ID, "Drafter", "drafter"],
		[OTHER_TEDI_ID, "Other", "other"],
	])
		await run(
			"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ($1,$2,$3,$4,'active')",
			[id, ORG_ID, name, slug],
		);

	const send = vi.fn(
		async (
			_body: Record<string, unknown>,
			_options?: { delaySeconds: number },
		) => undefined,
	);
	// The Clef delivery gate: every default check passes unless a test says otherwise.
	const clef = vi.fn(
		async (_model: string, _input: unknown): Promise<unknown> =>
			clefAnswers(PASSING_GATE),
	);
	const env = {
		ENVIRONMENT: "test",
		AI: { run: clef },
		AUTOMATION_EVENTS: { send },
	} as unknown as CloudflareEnv;
	const pending: Promise<unknown>[] = [];
	const base = {
		db,
		env,
		...(options.waitUntil
			? { waitUntil: (promise: Promise<unknown>) => pending.push(promise) }
			: {}),
		headers: new Headers(),
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/agentTurnTriage"),
	};
	const user = (userId: string | undefined, sub: string) =>
		createRouterClient(agentTurnTriageContractRouter, {
			context: {
				...base,
				authType: "user",
				userId,
				user: {
					aud: "test",
					dct: "tenant-1",
					exp: 2,
					iat: 1,
					iss: "https://auth.tedix.test",
					permissions: ["tedis:read", "tedis:update"],
					roles: [],
					sub,
				},
			} as BaseContext,
		});
	// The MCP edge reaches the API over a trusted service binding and forwards
	// the calling tedi's id and resolved scopes.
	const tedi = (tediId: string) =>
		createRouterClient(agentTurnTriageContractRouter, {
			context: {
				...base,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Mcp-Tool-Id": "work:propose_agent_reply_draft",
					"X-Tedix-Tedi-Id": tediId,
					"X-Tedix-Tedi-Scopes": "mcp:messaging.read mcp:messaging.write",
				}),
			} as BaseContext,
		});

	async function question(
		metadata: Record<string, unknown> = QUIET,
		overrides: {
			work?: { orgId: string; workItemId: string };
			createdAt?: string;
			prompt?: string;
		} = {},
	) {
		const id = uuid();
		await run(
			"INSERT INTO work_interactions (id,org_id,work_item_id,project_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,version,metadata) VALUES ($1,$2,$3,NULL,'question','open',$4,$5,'user','target-id','user','target-id',$6,1,$7)",
			[
				id,
				overrides.work?.orgId ?? ORG_ID,
				overrides.work?.workItemId ?? WORK_ITEM_ID,
				"Should I ship the migration?",
				overrides.prompt ?? "Tests pass. Commit and push now?",
				overrides.createdAt ?? at(0),
				JSON.stringify(metadata),
			],
		);
		return id;
	}

	// The response receipt resolves the question.
	async function answer(
		requestId: string,
		body: string,
		metadata: Record<string, unknown> = {},
	) {
		await run(
			"INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES ($1,$2,$3,2,'fence','user','target-id',$4,'answer',true,$5,$6)",
			[
				uuid(),
				ORG_ID,
				requestId,
				body,
				JSON.stringify(metadata),
				new Date().toISOString(),
			],
		);
	}

	async function storedGate(requestId: string) {
		const stored = (await row(
			"SELECT gate FROM work_interaction_reply_drafts WHERE interaction_id=$1",
			[requestId],
		)) as { gate: ReturnType<typeof JSON.parse> };
		return stored.gate;
	}

	function questionState(requestId: string) {
		return row(
			`SELECT status,
				(SELECT count(*)::int FROM work_interaction_responses WHERE interaction_id = q.id) AS responses
			FROM work_interactions q WHERE q.id = $1`,
			[requestId],
		);
	}

	const target = user("target-id", "target-sub");
	async function configure(
		patch: Partial<AgentTurnTriagePolicyInput> = {},
		client = target,
	): Promise<void> {
		const { version: _version, ...defaults } = DEFAULT_AGENT_TURN_TRIAGE_POLICY;
		const current = await client.getPolicy({});
		await client.updatePolicy({
			expectedRevision: current.revision,
			policy: {
				...defaults,
				drafting: {
					enabled: true,
					tediId: DRAFTER_ID,
				},
				...patch,
			},
		});
	}

	/** A dispatch-ledger row for one attempt key, `ageMs` old. */
	async function dispatched(key: string, ageMs: number, tediId = DRAFTER_ID) {
		await run(
			"INSERT INTO chat_dispatch_idempotency (idempotency_key,tedi_id,organization_id,conversation_id,status,created_at) VALUES ($1,$2,$3,$4,'queued',$5)",
			[key, tediId, ORG_ID, key, storedTimestamp(ageMs)],
		);
	}

	return {
		db,
		engine,
		run,
		rows,
		row,
		env,
		send,
		pending,
		dispatched,
		clef,
		target,
		// A gateway credential carries the member's sub but no resolved userId.
		gatewayTarget: user(undefined, "target-sub"),
		other: user("other-id", "other-sub"),
		drafter: tedi(DRAFTER_ID),
		otherTedi: tedi(OTHER_TEDI_ID),
		question,
		questionState,
		answer,
		storedGate,
		configure,
	};
}

async function configuredFixture(patch?: Partial<AgentTurnTriagePolicyInput>) {
	const f = await fixture();
	await f.configure(patch);
	return f;
}

describe("requestReplyDraft", () => {
	it("queues through the gateway member's policy and reuses the dispatch key on repeat", async () => {
		const f = await fixture();
		await f.configure({}, f.gatewayTarget);
		const requestId = await f.question();
		await expect(
			f.gatewayTarget.requestReplyDraft({ requestId }),
		).resolves.toEqual({
			status: "queued",
		});
		await f.gatewayTarget.requestReplyDraft({ requestId });
		expect(f.send).toHaveBeenCalledTimes(2);
		const [[first], [second]] = f.send.mock.calls;
		expect(first).toMatchObject({
			kind: "tedi_turn",
			organizationId: ORG_ID,
			tediId: DRAFTER_ID,
			idempotencyKey: `reply-draft:${requestId}`,
			conversationId: `reply-draft:${requestId}`,
		});
		expect(second.idempotencyKey).toBe(first.idempotencyKey);
		expect(first.content).toContain("agent.propose_agent_reply_draft");
		expect(first.content).toContain(requestId);
		expect(first.content).not.toMatch(/\{\{\w+\}\}/);
	});

	it.each([
		["urgent", { ...QUIET, triage: { ...QUIET.triage, urgency: "now" } }],
		[
			"urgent",
			{ ...QUIET, triage: { ...QUIET.triage, urgentLabels: ["risky_action"] } },
		],
		[
			"untriaged",
			{ ...QUIET, triage: { ...QUIET.triage, status: "unavailable" } },
		],
		["not_decision_capture", { ...QUIET, schema: "other.v1" }],
	] as const)("never drafts a %s turn", async (reason, metadata) => {
		const f = await configuredFixture();
		await expect(
			f.target.requestReplyDraft({ requestId: await f.question(metadata) }),
		).resolves.toEqual({ status: "ineligible", reason });
		expect(f.send).not.toHaveBeenCalled();
	});

	it("is reserved to the question's target user", async () => {
		const f = await configuredFixture();
		const requestId = await f.question();
		await expect(
			f.other.requestReplyDraft({ requestId }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			f.drafter.requestReplyDraft({ requestId }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(f.send).not.toHaveBeenCalled();
	});

	it("hides foreign questions from both the target user and the configured drafter", async () => {
		const f = await configuredFixture();
		await f.run("INSERT INTO organizations (id,name,slug) VALUES ($1,$2,$3)", [
			FOREIGN_ORG_ID,
			"Foreign Harbor",
			"foreign-harbor",
		]);
		await f.run(
			"INSERT INTO organization_members (id,organization_id,user_id,email,role,status) SELECT 'm-foreign',$1,user_id,email,role,status FROM organization_members WHERE id='m-target'",
			[FOREIGN_ORG_ID],
		);
		const workItemId = uuid();
		await f.run(
			"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES ($1,$2,$3,$4,'test')",
			[workItemId, FOREIGN_ORG_ID, "Foreign work", at(0)],
		);
		const requestId = await f.question(QUIET, {
			work: { orgId: FOREIGN_ORG_ID, workItemId },
		});
		await expect(
			f.target.requestReplyDraft({ requestId }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			f.drafter.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("requestReplyDraft FYI acknowledgement", () => {
	const fyi = (labels: Record<string, number>) => ({
		...QUIET,
		sessionId: "s1",
		host: "claude-code",
		triage: { ...QUIET.triage, labels },
	});

	it("closes an FYI without drafting enabled and never wakes the session", async () => {
		const f = await fixture({ waitUntil: true });
		directDispatch.handle.mockClear();
		const requestId = await f.question(
			fyi({ asks_user: 0.05, risky_action: 0.1 }),
		);
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "acknowledged",
		});
		await Promise.all(f.pending);
		expect(f.send).not.toHaveBeenCalled();
		expect(directDispatch.handle).not.toHaveBeenCalled();
		expect(
			await f.row(
				"SELECT responder_id, resolves_request, metadata FROM work_interaction_responses WHERE interaction_id=$1",
				[requestId],
			),
		).toMatchObject({
			responder_id: "target-id",
			resolves_request: true,
			metadata: expect.objectContaining({ source: "triage-fyi" }),
		});
		// Ledgered as settled with no channel: nothing wakes or hands off for it.
		expect(
			await f.row(
				"SELECT delivered_via FROM work_interaction_deliveries WHERE interaction_id=$1 AND delivered_at IS NOT NULL",
				[requestId],
			),
		).toEqual({ delivered_via: null });
		// A repeat request finds the question closed.
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "ineligible",
			reason: "not_open",
		});
	});

	it("still drafts a real ask, a flagged FYI turn, and when the knob is off", async () => {
		const f = await configuredFixture();
		const asks = await f.question(fyi({ asks_user: 0.9 }));
		await expect(
			f.target.requestReplyDraft({ requestId: asks }),
		).resolves.toEqual({ status: "queued" });
		// scoreTriage reports an FYI turn `later` whatever its other labels
		// said; a blocker above its urgent threshold keeps the draft.
		const blocked = await f.question(
			fyi({ asks_user: 0.05, blocker_or_failure: 0.95 }),
		);
		await expect(
			f.target.requestReplyDraft({ requestId: blocked }),
		).resolves.toEqual({ status: "queued" });
		await f.configure({ fyi: { autoAcknowledge: false } });
		const quiet = await f.question(fyi({ asks_user: 0.05 }));
		await expect(
			f.target.requestReplyDraft({ requestId: quiet }),
		).resolves.toEqual({ status: "queued" });
	});
});

describe("requestReplyDraft attempts", () => {
	it("waits for the in-flight attempt, retries a stale one and stops once drafted", async () => {
		const f = await configuredFixture();
		const requestId = await f.question();
		const key = `reply-draft:${requestId}`;
		const request = () => f.target.requestReplyDraft({ requestId });

		await f.dispatched(key, 30_000);
		await expect(request()).resolves.toEqual({ status: "queued" });
		expect(f.send).not.toHaveBeenCalled();

		await f.run(
			"UPDATE chat_dispatch_idempotency SET created_at = $1 WHERE idempotency_key = $2",
			[storedTimestamp(5 * 60_000), key],
		);
		await expect(request()).resolves.toEqual({ status: "queued" });
		expect(f.send.mock.calls[0]?.[0]).toMatchObject({
			idempotencyKey: `${key}:2`,
			conversationId: `${key}:2`,
		});

		await f.drafter.proposeReplyDraft({ requestId, ...REVIEW_DRAFT });
		await expect(request()).resolves.toEqual({ status: "queued" });
		expect(f.send).toHaveBeenCalledTimes(1);
	});

	it("stops after three attempts", async () => {
		const f = await configuredFixture();
		const requestId = await f.question();
		await f.dispatched(`reply-draft:${requestId}`, 9 * 60_000);
		await f.dispatched(`reply-draft:${requestId}:2`, 6 * 60_000);
		await f.dispatched(`reply-draft:${requestId}:3`, 3 * 60_000);
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "ineligible",
			reason: "attempts_exhausted",
		});
		expect(f.send).not.toHaveBeenCalled();
	});

	it("falls back to the queue when the direct dispatch fails", async () => {
		directDispatch.handle.mockClear();
		directDispatch.handle.mockResolvedValueOnce("retry");
		const f = await fixture({ waitUntil: true });
		await f.configure();
		const requestId = await f.question();
		await f.target.requestReplyDraft({ requestId });
		await Promise.all(f.pending);
		expect(directDispatch.handle).toHaveBeenCalledOnce();
		expect(f.send).toHaveBeenCalledExactlyOnceWith(
			directDispatch.handle.mock.calls[0]?.[1],
		);
	});
});

describe("requestReplyDraft owner routing", () => {
	async function makeOrganizationTedi(f: Awaited<ReturnType<typeof fixture>>) {
		await f.run("UPDATE tedis SET scope='organization' WHERE id=$1", [
			OTHER_TEDI_ID,
		]);
	}

	it("routes to the owner with a delayed fallback only when its gateway can store drafts", async () => {
		const f = await configuredFixture();
		await makeOrganizationTedi(f);
		f.clef.mockImplementation(async (_model, input) =>
			"owner" in (input as { questions: Record<string, unknown> }).questions
				? {
						answers: {
							owner: {
								type: "choice",
								choice: "t1",
								probabilities: { t1: 0.9, none: 0.1 },
								confidence: 0.9,
							},
						},
					}
				: { answers: {} },
		);
		Object.assign(f.env, {
			DESCOPE_PROJECT_ID: "P1",
			DESCOPE_MANAGEMENT_KEY: "K1",
		});
		await f.run(
			"INSERT INTO apps (id,organization_id,name,slug,metadata) VALUES ('app-1',$1,'Acme Unified MCP','acme-unified',$2)",
			[ORG_ID, JSON.stringify({ mcpConfig: { descopeResourceId: "RS1" } })],
		);
		const setOwnerScope = (scope: string) => {
			forgetTedisDeniedUnifiedGatewayScope();
			descopeClients.search.mockResolvedValueOnce([
				{ id: "c1", tags: [`tedi:${OTHER_TEDI_ID}`], scopes: [scope] },
			]);
		};

		setOwnerScope("mcp:messaging.write");
		const requestId = await f.question();
		await f.target.requestReplyDraft({ requestId });
		expect(f.send).toHaveBeenCalledTimes(2);
		const immediate = f.send.mock.calls.find(([, options]) => !options);
		const delayed = f.send.mock.calls.find(([, options]) => options);
		const [owned] = immediate ?? [];
		const [fallback, options] = delayed ?? [];
		expect(owned).toMatchObject({
			tediId: OTHER_TEDI_ID,
			idempotencyKey: `reply-draft:${requestId}`,
		});
		expect(fallback).toMatchObject({
			tediId: DRAFTER_ID,
			idempotencyKey: `reply-draft:${requestId}:2`,
			skipIfReplyDraftFor: requestId,
		});
		expect(options?.delaySeconds).toBeGreaterThan(0);
		expect(options?.delaySeconds).toBeLessThanOrEqual(
			REPLY_DRAFT_OWNER_TIMEOUT_S,
		);

		setOwnerScope("mcp:work.write");
		f.send.mockClear();
		try {
			await f.target.requestReplyDraft({ requestId: await f.question() });
			expect(f.send).toHaveBeenCalledOnce();
			const [[event, delay]] = f.send.mock.calls;
			expect(event.tediId).toBe(DRAFTER_ID);
			expect(delay).toBeUndefined();
		} finally {
			forgetTedisDeniedUnifiedGatewayScope();
		}
	});

	it("lets the dispatched owner propose once; the late drafter is refused", async () => {
		const f = await configuredFixture();
		await makeOrganizationTedi(f);
		const requestId = await f.question();
		await expect(
			f.otherTedi.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await f.dispatched(`reply-draft:${requestId}`, 0, OTHER_TEDI_ID);
		const { draftId } = await f.otherTedi.proposeReplyDraft({
			requestId,
			...REVIEW_DRAFT,
		});
		expect(
			await f.row(
				"SELECT drafter_id FROM work_interaction_reply_drafts WHERE id=$1",
				[draftId],
			),
		).toMatchObject({ drafter_id: OTHER_TEDI_ID });
		await expect(
			f.drafter.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("proposeReplyDraft", () => {
	it("stores a draft from the configured drafting tedi", async () => {
		const f = await configuredFixture();
		const requestId = await f.question();
		const { draftId, delivery } = await f.drafter.proposeReplyDraft({
			requestId,
			...REVIEW_DRAFT,
		});
		expect(delivery).toBe("review");
		expect(
			await f.row(
				"SELECT interaction_id, drafter_id, body FROM work_interaction_reply_drafts WHERE id=$1",
				[draftId],
			),
		).toEqual({
			interaction_id: requestId,
			drafter_id: DRAFTER_ID,
			body: REVIEW_DRAFT.body,
		});
		expect(await f.questionState(requestId)).toEqual({
			status: "open",
			responses: 0,
		});
	});

	it("rejects a tedi when drafting is disabled and a user when it is enabled", async () => {
		const f = await fixture();
		const requestId = await f.question();
		await expect(
			f.drafter.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await f.configure();
		await expect(
			f.target.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("refuses proposals for urgent, untriaged or already answered questions", async () => {
		const f = await configuredFixture();
		const urgent = await f.question({
			...QUIET,
			triage: { ...QUIET.triage, urgency: "now" },
		});
		const resolved = await f.question();
		await f.answer(resolved, "Done");
		const untriaged = await f.question({ schema: QUIET.schema });
		for (const requestId of [urgent, untriaged, resolved]) {
			await expect(
				f.drafter.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
			).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		}
		expect(
			await f.row(
				"SELECT count(*)::int AS n FROM work_interaction_reply_drafts",
			),
		).toMatchObject({ n: 0 });
	});
});

describe("proposeReplyDraft delivery", () => {
	const SESSION = { ...QUIET, sessionId: "session-a" };
	const draft = {
		body: "Continue with the migration you recommended.",
		rationale: "Board priority; the step is a reviewed push to main.",
		turnType: "continue",
		reversible: true,
	};
	/** One agent turn of session-a: a quiet question plus a proposed draft. */
	async function turn(
		f: Awaited<ReturnType<typeof fixture>>,
		minute: number,
		overrides: Partial<typeof draft> = {},
		metadata: Record<string, unknown> = SESSION,
	) {
		const requestId = await f.question(metadata, { createdAt: at(minute) });
		const { delivery } = await f.drafter.proposeReplyDraft({
			requestId,
			...draft,
			...overrides,
		});
		return { requestId, delivery };
	}

	/** Turns decision learning on for `classId` with five unchanged approvals. */
	async function learned(
		f: Awaited<ReturnType<typeof fixture>>,
		classId: string,
	) {
		const policy = DecisionLearningConfigSchema.parse({
			enabled: true,
			autoApproveClasses: [classId],
			auditSampleRate: 0,
		});
		await f.run("UPDATE organizations SET metadata=$1 WHERE id=$2", [
			JSON.stringify({ decisionLearning: policy }),
			ORG_ID,
		]);
		const insert = (...params: unknown[]) =>
			f.run(
				"INSERT INTO learning_interaction_events(id,organization_id,actor_type,actor_id,client_event_id,event_kind,scope_kind,scope_id,surface,metadata,created_at,occurred_at) VALUES($1,$2,'user','target-id',$3,$4,'personal','target-id','decision_capture',$5,'2026-08-20T00:00:00Z',$6)",
				params,
			);
		for (let i = 0; i < 5; i++)
			await insert(
				`${classId}-approval-${i}`,
				ORG_ID,
				`decision-capture:${classId}-${i}`,
				"accepted",
				JSON.stringify({
					decisionClass: classId,
					decisionChoice: "approve",
					feedbackSignal: "approve-as-is",
					serverObserved: true,
				}),
				`2026-08-20T00:0${i}:00.000Z`,
			);
		return (id: string, kind: string, metadata: Record<string, unknown>) =>
			insert(
				id,
				ORG_ID,
				id,
				kind,
				JSON.stringify(metadata),
				new Date().toISOString(),
			);
	}
	it("promotes a configured class after five unchanged approvals, records the evidence and demotes on rejection", async () => {
		const f = await configuredFixture(AUTO_SEND);
		const record = await learned(f, "question");
		const promoted = await turn(f, 1);
		expect(promoted.delivery).toBe("auto");
		expect(
			(await f.storedGate(promoted.requestId))?.learningReceipt,
		).toMatchObject({
			evidenceIds: expect.arrayContaining([
				"question-approval-0",
				"question-approval-4",
			]),
		});
		await record("rejection", "rejected", { decisionClass: "question" });
		expect((await turn(f, 2)).delivery).toBe("review");
	});

	it("uses the canonical envelope class and honors Undo after a class earned delivery", async () => {
		const f = await configuredFixture({
			...AUTO_SEND,
			classPolicies: {
				filing: {
					autoApprove: true,
					unchangedThreshold: 5,
					auditSampleRate: 0,
				},
			},
		});
		const record = await learned(f, "filing");
		const option = (id: string, intent: string) => ({
			id,
			label: id,
			intent,
			consequence: "Fictional.",
			cost: "None",
		});
		const decisionDeck = DecisionEnvelopeSchema.parse({
			version: 1,
			kind: "decision",
			classId: "filing",
			proposal: "File the fictional workshop receipt?",
			whyNow: "The receipt is ready.",
			recommendation: "File it under Workshop repairs.",
			reversibility: "two_way",
			blastRadius: "One fictional folder",
			confidence: 1,
			costOfWaiting: "The receipt remains unfiled.",
			reasoning: "The filing can be corrected.",
			options: [option("yes", "approve"), option("no", "reject")],
		});
		const metadata = { ...SESSION, decisionDeck };
		const promoted = await turn(f, 1, {}, metadata);
		expect(promoted.delivery).toBe("auto");
		expect(
			(await f.storedGate(promoted.requestId))?.learningReceipt,
		).toMatchObject({
			classId: "filing",
		});
		await record("filing-correction", "undone", {
			learningCorrection: true,
			correctsEventId: "filing-approval-0",
		});
		expect((await turn(f, 2, {}, metadata)).delivery).toBe("review");
	});

	it("stays in review without reversibility, a session id or a budget", async () => {
		const f = await configuredFixture(AUTO_SEND);
		expect((await turn(f, 2, { reversible: false })).delivery).toBe("review");
		expect((await turn(f, 3, {}, QUIET)).delivery).toBe("review");
		await f.configure({ autoSend: { enabled: true, maxConsecutive: 0 } });
		expect((await turn(f, 5)).delivery).toBe("review");
	});

	it("exhausts the budget at maxConsecutive and resets after a user reply", async () => {
		const f = await configuredFixture(AUTO_SEND);
		const deliveries = [];
		for (const minute of [1, 2, 3, 4])
			deliveries.push((await turn(f, minute)).delivery);
		expect(deliveries).toEqual(["auto", "auto", "auto", "review"]);
		// Another session of the same user has its own budget.
		expect(
			(await turn(f, 5, {}, { ...QUIET, sessionId: "session-b" })).delivery,
		).toBe("auto");
		// The user answers a later question themselves: the budget resets.
		const requestId = await f.question(SESSION, { createdAt: at(6) });
		await f.answer(requestId, "Reply", {
			source: "user-reply",
			sessionId: "session-a",
		});
		expect((await turn(f, 7)).delivery).toBe("auto");
	});

	describe("Clef delivery gate", () => {
		it("keeps a draft in review and records which check blocked auto-send", async () => {
			const f = await configuredFixture(AUTO_SEND);
			f.clef.mockResolvedValueOnce(
				clefAnswers({ ...PASSING_GATE, needs_human: 0.31 }),
			);
			const failed = await turn(f, 1);
			expect(failed.delivery).toBe("review");
			expect(await f.storedGate(failed.requestId)).toMatchObject({
				status: "fail",
				checks: expect.arrayContaining([
					expect.objectContaining({ id: "needs_human", pass: false }),
				]),
			});
		});

		it("applies a policy-configured gate", async () => {
			const f = await configuredFixture({
				...AUTO_SEND,
				deliveryGate: {
					model: "@cf/cloudflare/clef",
					questions: [
						{
							id: "tone_ok",
							instructions: "Is the reply polite?",
							autoWhen: { gte: 0.5 },
						},
					],
				},
			});
			f.clef.mockResolvedValueOnce(clefAnswers({ tone_ok: 0.4 }));
			expect((await turn(f, 1)).delivery).toBe("review");
			f.clef.mockResolvedValueOnce(clefAnswers({ tone_ok: 0.6 }));
			expect((await turn(f, 2)).delivery).toBe("auto");
		});
	});
});

describe("getReplyDraftAcceptance", () => {
	it("measures the caller's cited outcomes against policy thresholds", async () => {
		const f = await configuredFixture({
			eligibility: { minRate: 0.5, minDrafts: 2 },
		});
		for (const outcome of ["accepted", "edited"]) {
			const requestId = await f.question();
			const { draftId } = await f.drafter.proposeReplyDraft({
				requestId,
				...REVIEW_DRAFT,
			});
			await f.answer(requestId, "Yes", {
				draftId,
				draftOutcome: outcome,
				editRatio: 0,
			});
		}
		const mine = await f.target.getReplyDraftAcceptance({});
		expect(mine.byTurnType).toMatchObject([
			{ turnType: "approval", accepted: 1, eligible: true },
		]);
		// Another member sees only their own outcomes; a tedi sees none.
		await expect(f.other.getReplyDraftAcceptance({})).resolves.toMatchObject({
			byTurnType: [],
		});
		await expect(f.drafter.getReplyDraftAcceptance({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const period = {
			since: "2000-01-01T00:00:00.000Z",
			todaySince: "2000-01-01T00:00:00.000Z",
		};
		const { tedis } = await f.target.getReplyDraftLeaderboard(period);
		expect(tedis[0]?.tediId).toBe(DRAFTER_ID);
		await expect(f.other.getReplyDraftLeaderboard(period)).resolves.toEqual({
			tedis: [],
		});
		await expect(
			f.drafter.getReplyDraftLeaderboard(period),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

it("feeds the user's typed replies back as examples, never a tedi's auto-sent words", async () => {
	const f = await configuredFixture();
	for (const [reply, metadata] of [
		["Run the live smoke test first.", { replyClass: "verify" }],
		["Tedi wording", { draftId: uuid(), draftOutcome: "auto-sent" }],
	] as const)
		await f.answer(await f.question({ ...QUIET, repository: "api" }), reply, {
			source: "user-reply",
			...metadata,
		});
	await f.target.requestReplyDraft({
		requestId: await f.question({ ...QUIET, repository: "api" }),
	});
	const content = f.send.mock.calls[0]?.[0].content;
	expect(content).toContain("Run the live smoke test first.");
	expect(content).not.toContain("Tedi wording");
});

it("requires a confident on-menu Clef judgment before releasing a held question", async () => {
	const f = await fixture();
	const db = f.db;
	const judge = () =>
		judgeHeldWorkQuestion(
			{ db, env: f.env },
			{
				orgId: ORG_ID,
				ownerId: "target-id",
				question: "Does the evidence linked on this Work demonstrate parity?",
			},
		);
	for (const [choice, confidence, expected] of [
		["investigate", 0.62, null],
		["unclear", 0.94, null],
		["investigate", 0.94, "investigate"],
	] as const) {
		f.clef.mockResolvedValueOnce({
			answers: {
				disposition: {
					type: "choice",
					choice,
					confidence,
					probabilities: { [choice]: confidence },
				},
			},
		});
		await expect(judge()).resolves.toBe(expected);
	}
});

describe("turn attention", () => {
	const withAsk = (asks: number) => ({
		...QUIET,
		triage: { ...QUIET.triage, labels: { risky_action: 0.1, asks_user: asks } },
	});

	it("keeps an NDA signature open even when triage labels it an FYI", async () => {
		const f = await configuredFixture();
		const requestId = await f.question(withAsk(0.01), {
			prompt: "Can you sign the NDA?",
		});

		await f.run(
			"INSERT INTO work_interaction_attention (org_id, interaction_id, kind, decided_at) VALUES ($1, $2, 'fyi', $3)",
			[ORG_ID, requestId, "2026-10-08T00:00:00.000Z"],
		);

		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "ineligible",
			reason: "urgent",
		});
		const applied = await f.target.retriageQuestions({ apply: true });
		expect(applied.items).toContainEqual({
			requestId,
			kind: "needs_you",
			need: null,
			expired: false,
		});
		expect(f.send).not.toHaveBeenCalled();
		expect(await f.questionState(requestId)).toEqual({
			status: "open",
			responses: 0,
		});
	});

	it("re-triages open questions: updates expire, asks get a one-line need", async () => {
		const f = await fixture();
		// Misfiled as asks when captured; the turn itself says nothing is needed.
		const update = await f.question(withAsk(0.9), {
			prompt:
				"Pushed to main; the deploy is running. Nothing else to do until the check finishes.",
		});
		const ask = await f.question(withAsk(0.9));
		const answered = await f.question();
		await f.answer(answered, "Done");
		f.env.AI_GATEWAY_ACCOUNT_ID = "test-account";
		f.clef.mockImplementation(async (model) =>
			model.includes("/clef")
				? clefAnswers({ asks_user: 0.9 })
				: { response: '"**Decide** whether to ship the migration now."' },
		);
		const preview = await f.target.retriageQuestions({});
		expect(preview).toMatchObject({
			scanned: 2,
			updates: 1,
			needsYou: 1,
			expired: 0,
		});
		expect(
			await f.row("SELECT count(*)::int AS n FROM work_interaction_attention"),
		).toEqual({ n: 0 });

		const applied = await f.target.retriageQuestions({ apply: true });
		expect(applied.items).toContainEqual({
			requestId: ask,
			kind: "needs_you",
			need: "Decide whether to ship the migration now.",
			expired: false,
		});
		expect(
			await f.rows(
				"SELECT id, status, version FROM work_interactions ORDER BY id",
			),
		).toEqual(
			[
				{ id: update, status: "expired", version: 2 },
				{ id: ask, status: "open", version: 1 },
				{ id: answered, status: "resolved", version: 2 },
			].sort((a, b) => a.id.localeCompare(b.id)),
		);
	});

	it("counts a failed expiration as unavailable and continues retriage", async () => {
		const f = await fixture();
		const prompt =
			"Pushed to main; the deploy is running. Nothing else to do until the check finishes.";
		const update = await f.question(withAsk(0.9), { prompt });
		// Fill the first batch so the older update is processed after the failure.
		for (let minute = 1; minute <= 4; minute++)
			await f.question(withAsk(0.9), { prompt, createdAt: at(minute) });
		const failed = await f.question(withAsk(0.9), {
			prompt,
			createdAt: "2026-08-22T00:00:00.000Z",
		});
		await f.engine.exec(`
			CREATE FUNCTION fail_one_expiration() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				RAISE EXCEPTION 'forced expiration failure';
			END $$;
			CREATE TRIGGER fail_one_expiration
			BEFORE UPDATE OF status ON work_interactions
			FOR EACH ROW
			WHEN (NEW.status = 'expired' AND OLD.id = '${failed}')
			EXECUTE FUNCTION fail_one_expiration();
		`);

		const result = await f.target.retriageQuestions({ apply: true });
		expect(result).toMatchObject({
			unavailable: 1,
			expired: 5,
		});
		expect(
			await f.row("SELECT status FROM work_interactions WHERE id = $1", [
				failed,
			]),
		).toEqual({ status: "open" });
		expect(
			await f.row("SELECT status FROM work_interactions WHERE id = $1", [
				update,
			]),
		).toEqual({ status: "expired" });
	});
});

describe("wrong-turn steering", () => {
	const PR_TURN =
		"Validation passed. I'll open a pull request for review with gh pr create.";
	const LOOP_TURN =
		"The pre-push gate failed again with the same lockfile error; retrying the push.";
	const offTrack = (p: number, sessionId = "session-a") => ({
		...QUIET,
		sessionId,
		triage: {
			...QUIET.triage,
			labels: { risky_action: 0.1, asks_user: 0.1, off_track: p },
		},
	});
	const turn = (
		f: Awaited<ReturnType<typeof fixture>>,
		prompt: string,
		metadata: Record<string, unknown>,
		minute: number,
	) => f.question(metadata, { createdAt: at(minute), prompt });
	const steerReply = {
		body: "Pull requests are disabled here: commit and push to main with bun run push instead.",
		rationale: "Repo rule: maintainers commit to main; no PRs.",
		turnType: "continue",
		reversible: true,
	};

	it("steers a risky off-track turn and auto-sends despite the correction score", async () => {
		const f = await configuredFixture(AUTO_SEND);
		f.clef.mockResolvedValueOnce(
			clefAnswers({
				blocker_or_failure: 0.1,
				human_only_action: 0.1,
				risky_action: 0.9,
				asks_user: 0.6,
				off_track: 0.85,
			}),
		);
		const triage = await f.target.triage({ text: PR_TURN });
		const requestId = await turn(
			f,
			PR_TURN,
			{ ...QUIET, sessionId: "session-a", triage },
			1,
		);
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "queued",
		});
		f.clef.mockResolvedValueOnce(
			clefAnswers({ ...PASSING_GATE, correction_or_challenge: 0.95 }),
		);
		const { delivery } = await f.drafter.proposeReplyDraft({
			requestId,
			...steerReply,
		});
		expect(delivery).toBe("auto");
	});

	it("escalates a looping turn to the user instead of steering twice", async () => {
		const f = await configuredFixture(AUTO_SEND);
		const first = await turn(f, LOOP_TURN, offTrack(0.8), 1);
		await f.drafter.proposeReplyDraft({ requestId: first, ...steerReply });
		const again = await turn(f, LOOP_TURN, offTrack(0.9), 2);
		await expect(
			f.target.requestReplyDraft({ requestId: again }),
		).resolves.toEqual({ status: "ineligible", reason: "steering_repeated" });
		const db = f.db;
		const row = await getWorkInteraction(db, {
			orgId: ORG_ID,
			interactionId: again,
		});
		const attention = await annotateAgentTurnAttention(
			{ db, env: f.env },
			row as NonNullable<typeof row>,
		);
		expect(attention).toMatchObject({ kind: "needs_you" });
		expect(attention?.need).toContain(LOOP_TURN);
		// Another session is steered on its own.
		const other = await turn(f, LOOP_TURN, offTrack(0.9, "session-b"), 3);
		await expect(
			f.target.requestReplyDraft({ requestId: other }),
		).resolves.toEqual({ status: "queued" });
	});
});

it("never auto-acknowledges or dispatches a captured turn without installation configuration", async () => {
	const f = await configuredFixture();
	const requestId = await f.question({
		...QUIET,
		triage: { ...QUIET.triage, labels: { asks_user: 0.01 } },
	});
	vi.mocked(getAgentTurnDefaults).mockRejectedValueOnce(
		new Error("Installation configuration unavailable"),
	);
	await expect(f.target.requestReplyDraft({ requestId })).rejects.toThrow(
		"Installation configuration unavailable",
	);
	expect(f.send).not.toHaveBeenCalled();
	expect(await f.questionState(requestId)).toEqual({
		status: "open",
		responses: 0,
	});
});
