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
/**
 * Tedi-drafted replies on the agent-turn triage router: only the question's
 * target user may request a draft, only the target's configured drafting tedi
 * may propose one, urgent or untriaged turns are never drafted, the drafting
 * turn is queued once per question, delivery is `auto` only inside the
 * autoSend guardrails, and acceptance is measured from cited responses.
 */

import { forgetTedisDeniedUnifiedGatewayScope } from "../../lib/tedi-aih-denied-scopes";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { createRouterClient } from "@orpc/server";
import type { AgentTurnTriagePolicyInput } from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import { createDbClient } from "@tedix/db/client";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interactions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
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
vi.mock("../../jobs/automation-events", () => ({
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

let nextId = 0;
const uuid = () =>
	`00000000-0000-4000-8000-${(++nextId).toString(16).padStart(12, "0")}`;

function fixture(options: { waitUntil?: boolean } = {}) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare("INSERT INTO organizations (id,name,slug) VALUES (?,?,?)")
		.run(ORG_ID, "Fictional Harbor", "fictional-harbor");
	sqlite
		.prepare(
			"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES ('registry','Registry','model-catalog','system','shared','active',1,'2026-01-01T00:00:00Z','operator',?)",
		)
		.run(
			JSON.stringify({
				modelCatalog: modelCatalogConfig([
					modelCatalogEntry("azure-openai/gpt-6-luna"),
				]),
			}),
		);
	sqlite
		.prepare(
			"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES (?,?,?,?,'test')",
		)
		.run(WORK_ITEM_ID, ORG_ID, "Ship drafts", "2026-08-21T00:00:00.000Z");
	const insertMember = sqlite.prepare(`INSERT INTO organization_members
		(id,organization_id,user_id,descope_user_id,email,role,status)
		VALUES (?,?,?,?,?,?,'active')`);
	for (const [id, user, sub, role] of [
		["m-target", "target-id", "target-sub", "owner"],
		["m-other", "other-id", "other-sub", "admin"],
	])
		insertMember.run(id, ORG_ID, user, sub, `${user}@x.test`, role);
	const insertTedi = sqlite.prepare(
		"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES (?,?,?,?,'active')",
	);
	insertTedi.run(DRAFTER_ID, ORG_ID, "Drafter", "drafter");
	insertTedi.run(OTHER_TEDI_ID, ORG_ID, "Other", "other");

	const facade = createD1Facade(sqlite);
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
		DB: facade,
		AI: { run: clef },
		AUTOMATION_EVENTS: { send },
	} as unknown as CloudflareEnv;
	const pending: Promise<unknown>[] = [];
	const base = {
		db: createDbClient(facade) as BaseContext["db"],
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

	function question(
		metadata: Record<string, unknown> = QUIET,
		overrides: {
			work?: { orgId: string; workItemId: string };
			createdAt?: string;
			prompt?: string;
		} = {},
	) {
		const id = uuid();
		sqlite
			.prepare(
				"INSERT INTO work_interactions (id,org_id,work_item_id,project_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,version,metadata) VALUES (?,?,?,NULL,'question','open',?,?,'user','target-id','user','target-id',?,1,?)",
			)
			.run(
				id,
				overrides.work?.orgId ?? ORG_ID,
				overrides.work?.workItemId ?? WORK_ITEM_ID,
				"Should I ship the migration?",
				overrides.prompt ?? "Tests pass. Commit and push now?",
				overrides.createdAt ?? "2026-08-21T00:00:00.000Z",
				JSON.stringify(metadata),
			);
		return id;
	}

	// The response receipt resolves the question, as in D1.
	function answer(
		requestId: string,
		body: string,
		metadata: Record<string, unknown> = {},
	) {
		sqlite
			.prepare(
				"INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES (?,?,?,2,'fence','user','target-id',?,'answer',1,?,?)",
			)
			.run(
				uuid(),
				ORG_ID,
				requestId,
				body,
				JSON.stringify(metadata),
				new Date().toISOString(),
			);
	}

	function storedGate(requestId: string) {
		const row = sqlite
			.prepare(
				"SELECT gate FROM work_interaction_reply_drafts WHERE interaction_id=?",
			)
			.get(requestId) as { gate: string | null };
		return row.gate === null ? null : JSON.parse(row.gate);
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
	function dispatched(key: string, ageMs: number, tediId = DRAFTER_ID) {
		sqlite
			.prepare(
				"INSERT INTO chat_dispatch_idempotency (idempotency_key,tedi_id,organization_id,conversation_id,status,created_at) VALUES (?,?,?,?,'queued',?)",
			)
			.run(
				key,
				tediId,
				ORG_ID,
				key,
				// Match D1's UTC CURRENT_TIMESTAMP representation.
				new Date(Date.now() - ageMs)
					.toISOString()
					.slice(0, 19)
					.replace("T", " "),
			);
	}

	return {
		sqlite,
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
		answer,
		storedGate,
		configure,
	};
}

describe("requestReplyDraft", () => {
	it("reuses the drafting turn's idempotency key on a repeat request", async () => {
		const f = fixture();
		await f.configure();
		const requestId = f.question();
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "queued",
		});
		await f.target.requestReplyDraft({ requestId });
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
		const content = first.content as string;
		expect(content).toContain(
			`async () => await agent.propose_agent_reply_draft({ requestId: "${requestId}", body: "`,
		);
		expect(content).not.toMatch(/\{\{\w+\}\}/);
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
		const f = fixture();
		await f.configure();
		await expect(
			f.target.requestReplyDraft({ requestId: f.question(metadata) }),
		).resolves.toEqual({ status: "ineligible", reason });
		expect(f.send).not.toHaveBeenCalled();
	});

	it("is reserved to the question's target user", async () => {
		const f = fixture();
		await f.configure();
		const requestId = f.question();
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
		const f = fixture();
		await f.configure();
		f.sqlite
			.prepare("INSERT INTO organizations (id,name,slug) VALUES (?,?,?)")
			.run(FOREIGN_ORG_ID, "Foreign Harbor", "foreign-harbor");
		f.sqlite
			.prepare(
				"INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,role,status) SELECT 'm-foreign',?,user_id,descope_user_id,email,role,status FROM organization_members WHERE id='m-target'",
			)
			.run(FOREIGN_ORG_ID);
		const workItemId = uuid();
		f.sqlite
			.prepare(
				"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES (?,?,?,?,'test')",
			)
			.run(workItemId, FOREIGN_ORG_ID, "Foreign work", at(0));
		const requestId = f.question(QUIET, {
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
		const f = fixture();
		directDispatch.handle.mockClear();
		const requestId = f.question(fyi({ asks_user: 0.05, risky_action: 0.1 }));
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "acknowledged",
		});
		expect(f.send).not.toHaveBeenCalled();
		expect(directDispatch.handle).not.toHaveBeenCalled();
		expect(
			f.sqlite
				.prepare(
					"SELECT responder_id, resolves_request, metadata FROM work_interaction_responses WHERE interaction_id=?",
				)
				.get(requestId),
		).toMatchObject({
			responder_id: "target-id",
			resolves_request: 1,
			metadata: expect.stringContaining('"source":"triage-fyi"'),
		});
		// Ledgered as settled with no channel: nothing wakes or hands off for it.
		expect(
			f.sqlite
				.prepare(
					"SELECT delivered_via FROM work_interaction_deliveries WHERE interaction_id=? AND delivered_at IS NOT NULL",
				)
				.get(requestId),
		).toEqual({ delivered_via: null });
		// A repeat request finds the question closed.
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "ineligible",
			reason: "not_open",
		});
	});

	it("still drafts a real ask, a flagged FYI turn, and when the knob is off", async () => {
		const f = fixture();
		await f.configure();
		const asks = f.question(fyi({ asks_user: 0.9 }));
		await expect(
			f.target.requestReplyDraft({ requestId: asks }),
		).resolves.toEqual({ status: "queued" });
		// scoreTriage reports an FYI turn `later` whatever its other labels
		// said; a blocker above its urgent threshold keeps the draft.
		const blocked = f.question(
			fyi({ asks_user: 0.05, blocker_or_failure: 0.95 }),
		);
		await expect(
			f.target.requestReplyDraft({ requestId: blocked }),
		).resolves.toEqual({ status: "queued" });
		await f.configure({ fyi: { autoAcknowledge: false } });
		const quiet = f.question(fyi({ asks_user: 0.05 }));
		await expect(
			f.target.requestReplyDraft({ requestId: quiet }),
		).resolves.toEqual({ status: "queued" });
		expect(
			f.sqlite.prepare("SELECT DISTINCT status FROM work_interactions").all(),
		).toEqual([{ status: "open" }]);
	});
});

describe("requestReplyDraft attempts", () => {
	it("starts the next attempt only after an old dispatch left no draft", async () => {
		const f = fixture();
		await f.configure();
		const requestId = f.question();
		f.dispatched(`reply-draft:${requestId}`, 5 * 60_000);
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "queued",
		});
		expect(f.send.mock.calls[0]?.[0]).toMatchObject({
			idempotencyKey: `reply-draft:${requestId}:2`,
			conversationId: `reply-draft:${requestId}:2`,
		});
	});

	it("is a no-op while an attempt is in flight or once a draft exists", async () => {
		const f = fixture();
		await f.configure();
		const inFlight = f.question();
		f.dispatched(`reply-draft:${inFlight}`, 30_000);
		await expect(
			f.target.requestReplyDraft({ requestId: inFlight }),
		).resolves.toEqual({ status: "queued" });

		const drafted = f.question();
		f.dispatched(`reply-draft:${drafted}`, 5 * 60_000);
		await f.drafter.proposeReplyDraft({
			requestId: drafted,
			...REVIEW_DRAFT,
		});
		await expect(
			f.target.requestReplyDraft({ requestId: drafted }),
		).resolves.toEqual({ status: "queued" });
		expect(f.send).not.toHaveBeenCalled();
	});

	it("stops after three attempts", async () => {
		const f = fixture();
		await f.configure();
		const requestId = f.question();
		f.dispatched(`reply-draft:${requestId}`, 9 * 60_000);
		f.dispatched(`reply-draft:${requestId}:2`, 6 * 60_000);
		f.dispatched(`reply-draft:${requestId}:3`, 3 * 60_000);
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "ineligible",
			reason: "attempts_exhausted",
		});
		expect(f.send).not.toHaveBeenCalled();
	});

	it("falls back to the queue when the direct dispatch fails", async () => {
		directDispatch.handle.mockClear();
		directDispatch.handle.mockResolvedValueOnce("retry");
		const f = fixture({ waitUntil: true });
		await f.configure();
		const requestId = f.question();
		await f.target.requestReplyDraft({ requestId });
		await Promise.all(f.pending);
		expect(f.send).toHaveBeenCalledTimes(1);
		expect(f.send.mock.calls[0]?.[0]).toMatchObject({
			idempotencyKey: `reply-draft:${requestId}`,
		});
	});
});

describe("requestReplyDraft owner routing", () => {
	function makeOrganizationTedi(f: ReturnType<typeof fixture>) {
		f.sqlite
			.prepare("UPDATE tedis SET scope='organization' WHERE id=?")
			.run(OTHER_TEDI_ID);
	}

	function routedFixture() {
		const f = fixture();
		makeOrganizationTedi(f);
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
		return f;
	}

	it("sends the first attempt to the owning tedi with a delayed drafter fallback", async () => {
		const f = routedFixture();
		await f.configure();
		const requestId = f.question();
		await f.target.requestReplyDraft({ requestId });
		expect(f.send).toHaveBeenCalledTimes(2);
		const [[fallback, options], [owned, ownerOptions]] = f.send.mock.calls;
		expect(owned).toMatchObject({
			tediId: OTHER_TEDI_ID,
			idempotencyKey: `reply-draft:${requestId}`,
		});
		expect(ownerOptions).toBeUndefined();
		expect(fallback).toMatchObject({
			tediId: DRAFTER_ID,
			idempotencyKey: `reply-draft:${requestId}:2`,
			skipIfReplyDraftFor: requestId,
		});
		expect(options?.delaySeconds).toBeGreaterThan(0);
		expect(options?.delaySeconds).toBeLessThanOrEqual(
			REPLY_DRAFT_OWNER_TIMEOUT_S,
		);
	});

	it("never routes to a tedi whose gateway client cannot store a draft", async () => {
		const f = routedFixture();
		Object.assign(f.env, {
			DESCOPE_PROJECT_ID: "P1",
			DESCOPE_MANAGEMENT_KEY: "K1",
		});
		f.sqlite
			.prepare(
				"INSERT INTO apps (id,organization_id,name,slug,metadata) VALUES ('app-1',?,'Acme Unified MCP','acme-unified',?)",
			)
			.run(ORG_ID, JSON.stringify({ mcpConfig: { descopeResourceId: "RS1" } }));
		await f.configure();
		for (const [scope, expectedTedi] of [
			["mcp:work.write", DRAFTER_ID],
			["mcp:messaging.write", OTHER_TEDI_ID],
		]) {
			forgetTedisDeniedUnifiedGatewayScope();
			f.send.mockClear();
			descopeClients.search.mockResolvedValueOnce([
				{ id: "c1", tags: [`tedi:${OTHER_TEDI_ID}`], scopes: [scope] },
			]);
			await f.target.requestReplyDraft({ requestId: f.question() });
			const immediate = f.send.mock.calls.filter(([, options]) => !options);
			expect(immediate).toHaveLength(1);
			expect(immediate[0]?.[0].tediId).toBe(expectedTedi);
		}
		forgetTedisDeniedUnifiedGatewayScope();
	});

	it("lets the dispatched owner propose once; the late drafter is refused", async () => {
		const f = fixture();
		makeOrganizationTedi(f);
		await f.configure();
		const requestId = f.question();
		await expect(
			f.otherTedi.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		f.dispatched(`reply-draft:${requestId}`, 0, OTHER_TEDI_ID);
		const { draftId } = await f.otherTedi.proposeReplyDraft({
			requestId,
			...REVIEW_DRAFT,
		});
		expect(
			f.sqlite
				.prepare(
					"SELECT drafter_id FROM work_interaction_reply_drafts WHERE id=?",
				)
				.get(draftId),
		).toMatchObject({ drafter_id: OTHER_TEDI_ID });
		await expect(
			f.drafter.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("proposeReplyDraft", () => {
	it("stores a draft from the configured drafting tedi", async () => {
		const f = fixture();
		await f.configure();
		const requestId = f.question();
		const { draftId, delivery } = await f.drafter.proposeReplyDraft({
			requestId,
			...REVIEW_DRAFT,
		});
		// autoSend is off by default: the draft waits for review.
		expect(delivery).toBe("review");
		expect(
			f.sqlite
				.prepare("SELECT * FROM work_interaction_reply_drafts WHERE id=?")
				.get(draftId),
		).toMatchObject({ interaction_id: requestId, drafter_id: DRAFTER_ID });
		// A draft is a proposal: the question stays open and unanswered.
		expect(
			f.sqlite
				.prepare("SELECT status FROM work_interactions WHERE id=?")
				.get(requestId),
		).toMatchObject({ status: "open" });
		expect(
			f.sqlite
				.prepare("SELECT count(*) AS n FROM work_interaction_responses")
				.get(),
		).toMatchObject({ n: 0 });
	});

	it("rejects a tedi when drafting is disabled and a user when it is enabled", async () => {
		const f = fixture();
		const requestId = f.question();
		await expect(
			f.drafter.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await f.configure();
		await expect(
			f.target.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("rechecks eligibility and never drafts urgent turns", async () => {
		const f = fixture();
		await f.configure();
		for (const metadata of [
			{ ...QUIET, triage: { ...QUIET.triage, urgency: "now" } },
			{ schema: QUIET.schema },
		]) {
			const requestId = f.question(metadata);
			await expect(
				f.drafter.proposeReplyDraft({ requestId, ...REVIEW_DRAFT }),
			).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		}
		const resolved = f.question();
		f.answer(resolved, "Done");
		await expect(
			f.drafter.proposeReplyDraft({ requestId: resolved, ...REVIEW_DRAFT }),
		).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		expect(
			f.sqlite
				.prepare("SELECT count(*) AS n FROM work_interaction_reply_drafts")
				.get(),
		).toMatchObject({ n: 0 });
	});
});

describe("policy owner through the MCP gateway", () => {
	it("resolves the verified member when the credential carries no userId", async () => {
		const f = fixture();
		await f.configure({}, f.gatewayTarget);
		// The draft tools read the row the gateway member stored.
		const requestId = f.question();
		await expect(
			f.gatewayTarget.requestReplyDraft({ requestId }),
		).resolves.toMatchObject({
			status: "queued",
		});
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
		f: ReturnType<typeof fixture>,
		minute: number,
		overrides: Partial<typeof draft> = {},
		metadata: Record<string, unknown> = SESSION,
	) {
		const requestId = f.question(metadata, { createdAt: at(minute) });
		const { delivery } = await f.drafter.proposeReplyDraft({
			requestId,
			...draft,
			...overrides,
		});
		return { requestId, delivery };
	}

	/** Turns decision learning on for `classId` with five unchanged approvals. */
	function learned(f: ReturnType<typeof fixture>, classId: string) {
		const policy = DecisionLearningConfigSchema.parse({
			enabled: true,
			autoApproveClasses: [classId],
			auditSampleRate: 0,
		});
		f.sqlite
			.prepare("UPDATE organizations SET metadata=? WHERE id=?")
			.run(JSON.stringify({ decisionLearning: policy }), ORG_ID);
		const insert = f.sqlite.prepare(
			"INSERT INTO learning_interaction_events(id,organization_id,actor_type,actor_id,client_event_id,event_kind,scope_kind,scope_id,surface,metadata,created_at,occurred_at) VALUES(?,?,'user','target-id',?,?,'personal','target-id','decision_capture',?,'2026-08-20T00:00:00Z',?)",
		);
		for (let i = 0; i < 5; i++)
			insert.run(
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
			insert.run(
				id,
				ORG_ID,
				id,
				kind,
				JSON.stringify(metadata),
				new Date().toISOString(),
			);
	}
	it("promotes a configured class after five unchanged approvals, records the evidence and demotes on rejection", async () => {
		const f = fixture();
		await f.configure(AUTO_SEND);
		const record = learned(f, "question");
		const promoted = await turn(f, 1);
		expect(promoted.delivery).toBe("auto");
		expect(f.storedGate(promoted.requestId)?.learningReceipt).toMatchObject({
			evidenceIds: expect.arrayContaining([
				"question-approval-0",
				"question-approval-4",
			]),
		});
		record("rejection", "rejected", { decisionClass: "question" });
		expect((await turn(f, 2)).delivery).toBe("review");
	});

	it("uses the canonical envelope class and honors Undo after a class earned delivery", async () => {
		const f = fixture();
		await f.configure({
			...AUTO_SEND,
			classPolicies: {
				filing: {
					autoApprove: true,
					unchangedThreshold: 5,
					auditSampleRate: 0,
				},
			},
		});
		const record = learned(f, "filing");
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
		expect(f.storedGate(promoted.requestId)?.learningReceipt).toMatchObject({
			classId: "filing",
		});
		record("filing-correction", "undone", {
			learningCorrection: true,
			correctsEventId: "filing-approval-0",
		});
		expect((await turn(f, 2, {}, metadata)).delivery).toBe("review");
	});

	it("stays in review without reversibility, a session id or a budget", async () => {
		const f = fixture();
		await f.configure(AUTO_SEND);
		expect((await turn(f, 2, { reversible: false })).delivery).toBe("review");
		expect((await turn(f, 3, {}, QUIET)).delivery).toBe("review");
		await f.configure({ autoSend: { enabled: true, maxConsecutive: 0 } });
		expect((await turn(f, 5)).delivery).toBe("review");
	});

	it("exhausts the budget at maxConsecutive and resets after a user reply", async () => {
		const f = fixture();
		await f.configure(AUTO_SEND);
		const deliveries = [];
		for (const minute of [1, 2, 3, 4])
			deliveries.push((await turn(f, minute)).delivery);
		expect(deliveries).toEqual(["auto", "auto", "auto", "review"]);
		// Another session of the same user has its own budget.
		expect(
			(await turn(f, 5, {}, { ...QUIET, sessionId: "session-b" })).delivery,
		).toBe("auto");
		// The user answers a later question themselves: the budget resets.
		const requestId = f.question(SESSION, { createdAt: at(6) });
		f.answer(requestId, "Reply", {
			source: "user-reply",
			sessionId: "session-a",
		});
		expect((await turn(f, 7)).delivery).toBe("auto");
	});

	describe("Clef delivery gate", () => {
		it("auto-sends only when every check passes and records the audit", async () => {
			const f = fixture();
			await f.configure(AUTO_SEND);
			const passed = await turn(f, 1);
			expect(passed.delivery).toBe("auto");
			expect(f.clef.mock.calls[0]?.[1]).toMatchObject({
				state: {
					agent_message: "Tests pass. Commit and push now?",
					draft_reply: draft.body,
				},
			});
			f.clef.mockResolvedValueOnce(
				clefAnswers({ ...PASSING_GATE, needs_human: 0.31 }),
			);
			const failed = await turn(f, 2);
			expect(failed.delivery).toBe("review");
			expect(f.storedGate(failed.requestId)).toMatchObject({
				status: "fail",
				checks: expect.arrayContaining([
					expect.objectContaining({ id: "needs_human", pass: false }),
				]),
			});
		});

		it("applies a policy-configured gate", async () => {
			const f = fixture();
			await f.configure({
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
		const f = fixture();
		await f.configure({ eligibility: { minRate: 0.5, minDrafts: 2 } });
		for (const outcome of ["accepted", "edited"]) {
			const requestId = f.question();
			const { draftId } = await f.drafter.proposeReplyDraft({
				requestId,
				...REVIEW_DRAFT,
			});
			f.answer(requestId, "Yes", {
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
	const f = fixture();
	await f.configure();
	for (const [reply, metadata] of [
		["Run the live smoke test first.", { replyClass: "verify" }],
		["Tedi wording", { draftId: uuid(), draftOutcome: "auto-sent" }],
	] as const)
		f.answer(f.question({ ...QUIET, repository: "api" }), reply, {
			source: "user-reply",
			...metadata,
		});
	await f.target.requestReplyDraft({
		requestId: f.question({ ...QUIET, repository: "api" }),
	});
	const content = f.send.mock.calls[0]?.[0].content;
	expect(content).toContain("Run the live smoke test first.");
	expect(content).not.toContain("Tedi wording");
});

it("requires a confident on-menu Clef judgment before releasing a held question", async () => {
	const f = fixture();
	const db = createDbClient(f.env.DB);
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
	expect(f.send).not.toHaveBeenCalled();
});

describe("turn attention", () => {
	const withAsk = (asks: number) => ({
		...QUIET,
		triage: { ...QUIET.triage, labels: { risky_action: 0.1, asks_user: asks } },
	});

	it("keeps an NDA signature open even when triage labels it an FYI", async () => {
		const f = fixture();
		await f.configure();
		const requestId = f.question(withAsk(0.01), {
			prompt: "Can you sign the NDA?",
		});

		f.sqlite
			.prepare(
				"INSERT INTO work_interaction_attention (org_id, interaction_id, kind, decided_at) VALUES (?, ?, 'fyi', ?)",
			)
			.run(ORG_ID, requestId, "2026-10-08T00:00:00.000Z");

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
		expect(
			f.sqlite
				.prepare(
					"SELECT status, (SELECT count(*) FROM work_interaction_responses) AS responses FROM work_interactions WHERE id=?",
				)
				.get(requestId),
		).toEqual({ status: "open", responses: 0 });
	});

	it("re-triages open questions: updates expire, asks get a one-line need", async () => {
		const f = fixture();
		// Misfiled as asks when captured; the turn itself says nothing is needed.
		const update = f.question(withAsk(0.9), {
			prompt:
				"Pushed to main; the deploy is running. Nothing else to do until the check finishes.",
		});
		const ask = f.question(withAsk(0.9));
		const answered = f.question();
		f.answer(answered, "Done");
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
			f.sqlite
				.prepare("SELECT count(*) AS n FROM work_interaction_attention")
				.get(),
		).toEqual({ n: 0 });

		const applied = await f.target.retriageQuestions({ apply: true });
		expect(applied.items).toContainEqual({
			requestId: ask,
			kind: "needs_you",
			need: "Decide whether to ship the migration now.",
			expired: false,
		});
		expect(
			f.sqlite
				.prepare(
					"SELECT id, status, version FROM work_interactions ORDER BY id",
				)
				.all(),
		).toEqual(
			[
				{ id: update, status: "expired", version: 2 },
				{ id: ask, status: "open", version: 1 },
				{ id: answered, status: "resolved", version: 2 },
			].sort((a, b) => a.id.localeCompare(b.id)),
		);
	});

	it("counts a failed expiration as unavailable and continues retriage", async () => {
		const f = fixture();
		const prompt =
			"Pushed to main; the deploy is running. Nothing else to do until the check finishes.";
		const update = f.question(withAsk(0.9), { prompt });
		// Fill the first batch so the older update is processed after the failure.
		for (let minute = 1; minute <= 4; minute++)
			f.question(withAsk(0.9), { prompt, createdAt: at(minute) });
		const failed = f.question(withAsk(0.9), {
			prompt,
			createdAt: "2026-08-22T00:00:00.000Z",
		});
		f.sqlite.exec(`
			CREATE TRIGGER fail_one_expiration
			BEFORE UPDATE OF status ON work_interactions
			WHEN NEW.status = 'expired' AND OLD.id = '${failed}'
			BEGIN
				SELECT RAISE(ABORT, 'forced expiration failure');
			END;
		`);

		const result = await f.target.retriageQuestions({ apply: true });
		expect(result).toMatchObject({
			unavailable: 1,
			expired: 5,
		});
		expect(
			f.sqlite
				.prepare("SELECT status FROM work_interactions WHERE id = ?")
				.get(failed),
		).toEqual({ status: "open" });
		expect(
			f.sqlite
				.prepare("SELECT status FROM work_interactions WHERE id = ?")
				.get(update),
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
		f: ReturnType<typeof fixture>,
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

	it("keeps an off-track turn eligible for steering despite the risk score", async () => {
		const f = fixture();
		f.clef.mockResolvedValueOnce({
			answers: {
				blocker_or_failure: { type: "noul", noul: 0.1 },
				human_only_action: { type: "noul", noul: 0.1 },
				risky_action: { type: "noul", noul: 0.9 },
				asks_user: { type: "noul", noul: 0.6 },
				off_track: { type: "noul", noul: 0.85 },
			},
		});
		const result = await f.target.triage({ text: PR_TURN });
		expect(result).toMatchObject({
			urgency: "later",
			labels: { off_track: expect.any(Number) },
		});
	});

	it("drafts a steering reply for a PR-opening turn, auto-sent past the correction check", async () => {
		const f = fixture();
		await f.configure(AUTO_SEND);
		const requestId = turn(f, PR_TURN, offTrack(0.85), 1);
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
		const f = fixture();
		await f.configure(AUTO_SEND);
		const first = turn(f, LOOP_TURN, offTrack(0.8), 1);
		await f.drafter.proposeReplyDraft({ requestId: first, ...steerReply });
		const again = turn(f, LOOP_TURN, offTrack(0.9), 2);
		await expect(
			f.target.requestReplyDraft({ requestId: again }),
		).resolves.toEqual({ status: "ineligible", reason: "steering_repeated" });
		const db = createDbClient(f.env.DB) as BaseContext["db"];
		const row = await getWorkInteraction(db, {
			orgId: ORG_ID,
			interactionId: again,
		});
		const attention = await annotateAgentTurnAttention(
			{ db, env: f.env },
			row as NonNullable<typeof row>,
		);
		expect(attention).toMatchObject({
			kind: "needs_you",
			need: `Still off track after a steering reply; step in: ${LOOP_TURN}`,
		});
		// Another session is steered on its own.
		const other = turn(f, LOOP_TURN, offTrack(0.9, "session-b"), 3);
		await expect(
			f.target.requestReplyDraft({ requestId: other }),
		).resolves.toEqual({ status: "queued" });
	});
});

it("never auto-acknowledges or dispatches a captured turn without installation configuration", async () => {
	const f = fixture();
	await f.configure();
	const requestId = f.question({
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
	expect(
		f.sqlite
			.prepare(
				"SELECT status, (SELECT count(*) FROM work_interaction_responses) AS responses FROM work_interactions WHERE id=?",
			)
			.get(requestId),
	).toEqual({ status: "open", responses: 0 });
});
