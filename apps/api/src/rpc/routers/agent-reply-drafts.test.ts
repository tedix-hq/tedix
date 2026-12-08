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

import { forgetTedisDeniedUnifiedGatewayScope } from "../../lib/tedi-aih-client-sync";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { createRouterClient } from "@orpc/server";
import type { AgentTurnTriagePolicyInput } from "@tedix/api-contract/schemas/agent-turn-triage";
import { createDbClient } from "@tedix/db/client";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interactions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import {
	agentTurnTriageContractRouter,
	annotateAgentTurnAttention,
	judgeHeldWorkQuestion,
	nextReplyDraftAttempt,
	REPLY_DRAFT_OWNER_TIMEOUT_S,
	REPLY_DRAFT_ROUTE_THRESHOLD,
	replyDraftFallbackDelaySeconds,
	replyDraftOwnerFrom,
} from "./agent-turn-triage";

// A gate on the sessions read lets a test hold the prompt's reads open.
const sessionsRead = vi.hoisted(() => ({
	gate: null as Promise<void> | null,
}));
vi.mock("@tedix/db/queries/work-agent-sessions", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@tedix/db/queries/work-agent-sessions")
		>();
	return {
		...actual,
		listWorkAgentSessions: async (
			...args: Parameters<typeof actual.listWorkAgentSessions>
		) => {
			if (sessionsRead.gate) await sessionsRead.gate;
			return actual.listWorkAgentSessions(...args);
		},
	};
});

// Descope's AIH clients on the unified gateway, which may narrow a tedi's scopes.
const descopeClients = vi.hoisted(() => ({
	search: vi.fn(
		async (
			_env: unknown,
			_params: unknown,
		): Promise<{ id: string; tags: string[]; scopes: string[] }[]> => [],
	),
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
const WORK_ITEM_ID = "00000000-0000-4000-8000-000000000002";
const DRAFTER_ID = "00000000-0000-4000-8000-0000000000a1";
const OTHER_TEDI_ID = "00000000-0000-4000-8000-0000000000a2";
const PROJECT_ID = "00000000-0000-4000-8000-0000000000b1";
const QUIET = {
	schema: "tedix.decision-capture.v1",
	triage: {
		status: "ok",
		urgency: "later",
		labels: { risky_action: 0.1 },
		urgentLabels: [],
	},
};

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
	insertMember.run(
		"m-target",
		ORG_ID,
		"target-id",
		"target-sub",
		"t@x.test",
		"owner",
	);
	insertMember.run(
		"m-other",
		ORG_ID,
		"other-id",
		"other-sub",
		"o@x.test",
		"admin",
	);
	const insertTedi = sqlite.prepare(
		"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES (?,?,?,?,'active')",
	);
	insertTedi.run(DRAFTER_ID, ORG_ID, "Drafter", "drafter");
	insertTedi.run(OTHER_TEDI_ID, ORG_ID, "Other", "other");
	sqlite
		.prepare(
			"INSERT INTO work_agent_sessions (id,organization_id,user_id,harness,session_key,label,state,summary,state_since,last_event_at,created_at,updated_at) VALUES ('s1',?,'target-id','claude-code','k1','api refactor','working','Migrating the billing router',?,?,'2026-08-21T00:00:00.000Z','2026-08-21T00:00:00.000Z')",
		)
		.run(ORG_ID, "2026-08-21T00:00:00.000Z", new Date().toISOString());

	const facade = createD1Facade(sqlite);
	const send = vi.fn(async (_body: unknown) => undefined);
	// The Clef delivery gate: every default check passes unless a test says otherwise.
	const clef = vi.fn(async (_model: string, _input: unknown) => ({
		answers: {
			irreversible_step: { type: "noul", noul: 0.05 },
			correction_or_challenge: { type: "noul", noul: 0.05 },
			needs_human: { type: "noul", noul: 0.05 },
		} as Record<string, unknown>,
	}));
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
	const user = (userId: string, sub: string) =>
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
			status?: string;
			targetType?: string;
			targetId?: string;
			createdAt?: string;
			projectId?: string | null;
			prompt?: string;
		} = {},
	) {
		const id = uuid();
		sqlite
			.prepare(
				"INSERT INTO work_interactions (id,org_id,work_item_id,project_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,version,metadata) VALUES (?,?,?,?,'question',?,?,?,'user','target-id',?,?,?,1,?)",
			)
			.run(
				id,
				ORG_ID,
				WORK_ITEM_ID,
				overrides.projectId ?? null,
				"open",
				"Should I ship the migration?",
				overrides.prompt ?? "Tests pass. Commit and push now?",
				overrides.targetType ?? "user",
				overrides.targetId ?? "target-id",
				overrides.createdAt ?? "2026-08-21T00:00:00.000Z",
				JSON.stringify(metadata),
			);
		if (overrides.status === "resolved")
			// The response receipt resolves the question, as in D1.
			sqlite
				.prepare(
					"INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES (?,?,?,2,'fence',?,?,'Done','answer',1,?)",
				)
				.run(
					uuid(),
					ORG_ID,
					id,
					overrides.targetType ?? "user",
					overrides.targetId ?? "target-id",
					overrides.createdAt ?? "2026-08-21T00:00:00.000Z",
				);
		return id;
	}

	const target = user("target-id", "target-sub");
	async function configure(
		patch: Partial<AgentTurnTriagePolicyInput> = {},
	): Promise<void> {
		const { version: _version, ...defaults } = DEFAULT_AGENT_TURN_TRIAGE_POLICY;
		const current = await target.getPolicy({});
		await target.updatePolicy({
			expectedRevision: current.revision,
			policy: {
				...defaults,
				drafting: {
					enabled: true,
					tediId: DRAFTER_ID,
					skillSlug: "operator-reply-style",
				},
				...patch,
			},
		});
	}

	// A gateway credential carries the member's sub but no resolved userId.
	const gatewayUser = (sub: string) =>
		createRouterClient(agentTurnTriageContractRouter, {
			context: {
				...base,
				authType: "user",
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

	/** A dispatch-ledger row for one attempt key, `ageMs` old. */
	function dispatched(key: string, ageMs: number) {
		sqlite
			.prepare(
				"INSERT INTO chat_dispatch_idempotency (idempotency_key,tedi_id,organization_id,conversation_id,status,created_at) VALUES (?,?,?,?,'queued',?)",
			)
			.run(
				key,
				DRAFTER_ID,
				ORG_ID,
				key,
				new Date(Date.now() - ageMs).toISOString(),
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
		gatewayTarget: gatewayUser("target-sub"),
		other: user("other-id", "other-sub"),
		drafter: tedi(DRAFTER_ID),
		otherTedi: tedi(OTHER_TEDI_ID),
		question,
		configure,
	};
}

describe("requestReplyDraft", () => {
	it("queues one idempotent drafting turn for the configured tedi", async () => {
		const f = fixture();
		await f.configure();
		const requestId = f.question();
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "queued",
		});
		await f.target.requestReplyDraft({ requestId });
		expect(f.send).toHaveBeenCalledTimes(2);
		const [first] = f.send.mock.calls[0] as [Record<string, unknown>];
		const [second] = f.send.mock.calls[1] as [Record<string, unknown>];
		expect(first).toMatchObject({
			kind: "tedi_turn",
			organizationId: ORG_ID,
			tediId: DRAFTER_ID,
			idempotencyKey: `reply-draft:${requestId}`,
			conversationId: `reply-draft:${requestId}`,
			source: "reply-draft:v8",
		});
		expect(second.idempotencyKey).toBe(first.idempotencyKey);
		const content = first.content as string;
		expect(content).toContain("Should I ship the migration?");
		expect(content).toContain("Tests pass. Commit and push now?");
		expect(content).toContain("api refactor [working]");
		// The configured skill has no readable row here.
		expect(content).toContain(
			'The drafting skill "operator-reply-style" is unavailable',
		);
		// The board is inlined, so the only tool call is the proposal.
		expect(content).toContain(
			`Linked Work Item ${WORK_ITEM_ID} [proposed, normal]: Ship drafts`,
		);
		// The drafter's only tool is Code Mode: the prompt names it and the
		// exact call, with this question's id filled in.
		expect(content).toContain("Make exactly one tool call: tedix_mcp_code");
		expect(content).toContain("Never ask a question, never answer in text");
		expect(content).toContain("no discover.search");
		expect(content).not.toContain("work.list_work_items");
		expect(content).not.toContain("get_skills_for_mcp");
		// Corrections and challenges always wait for the operator's review.
		expect(content).toMatch(/corrects the agent[^.]*always reversible false/);
		expect(content).toContain(
			`async () => await agent.propose_agent_reply_draft({ requestId: "${requestId}", body: "`,
		);
		expect(content).toContain(`turnType: "approval", reversible: true })`);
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
		["untriaged", { schema: QUIET.schema }],
		["not_decision_capture", { ...QUIET, schema: "other.v1" }],
	])("never drafts a %s turn", async (reason, metadata) => {
		const f = fixture();
		await f.configure();
		const requestId = f.question(metadata);
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "ineligible",
			reason,
		});
		expect(f.send).not.toHaveBeenCalled();
	});

	it("reports closed questions, disabled drafting, and a missing tedi", async () => {
		const f = fixture();
		const resolved = f.question(QUIET, { status: "resolved" });
		const open = f.question();
		await expect(
			f.target.requestReplyDraft({ requestId: open }),
		).resolves.toEqual({ status: "ineligible", reason: "drafting_disabled" });
		await f.configure();
		await expect(
			f.target.requestReplyDraft({ requestId: resolved }),
		).resolves.toEqual({ status: "ineligible", reason: "not_open" });
		f.sqlite.exec(
			`UPDATE tedis SET retired_at='2026-08-21T00:00:00.000Z' WHERE id='${DRAFTER_ID}'`,
		);
		await expect(
			f.target.requestReplyDraft({ requestId: open }),
		).resolves.toEqual({ status: "ineligible", reason: "no_drafting_tedi" });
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
		await expect(
			f.target.requestReplyDraft({ requestId: uuid() }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(f.send).not.toHaveBeenCalled();
	});
});

describe("requestReplyDraft FYI acknowledgement", () => {
	const fyi = (labels: Record<string, number>) => ({
		...QUIET,
		sessionId: "s1",
		host: "claude-code",
		triage: { ...QUIET.triage, labels },
	});

	it("closes a turn that asks nothing with no draft and no delivery", async () => {
		const f = fixture();
		await f.configure();
		directDispatch.handle.mockClear();
		const requestId = f.question(fyi({ asks_user: 0.05, risky_action: 0.1 }));
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "acknowledged",
		});
		expect(f.send).not.toHaveBeenCalled();
		expect(directDispatch.handle).not.toHaveBeenCalled();
		const response = f.sqlite
			.prepare(
				"SELECT responder_type, responder_id, resolves_request, metadata FROM work_interaction_responses WHERE interaction_id=?",
			)
			.get(requestId) as {
			responder_type: string;
			responder_id: string;
			resolves_request: number;
			metadata: string;
		};
		expect(response.responder_type).toBe("user");
		expect(response.responder_id).toBe("target-id");
		expect(response.resolves_request).toBe(1);
		expect(JSON.parse(response.metadata)).toEqual({
			source: "triage-fyi",
			delivery: "none",
			sessionId: "s1",
			host: "claude-code",
		});
		// Ledgered as settled with no channel: nothing wakes or hands off for it.
		const delivery = f.sqlite
			.prepare(
				"SELECT delivered_via, delivered_at FROM work_interaction_deliveries WHERE interaction_id=?",
			)
			.get(requestId) as { delivered_via: string | null; delivered_at: string };
		expect(delivery.delivered_via).toBeNull();
		expect(delivery.delivered_at).toBeTruthy();
		// No draft exists, so the leaderboard counts nothing as answered or auto-sent.
		const { tedis } = await f.target.getReplyDraftLeaderboard({
			since: "2000-01-01T00:00:00.000Z",
			todaySince: "2000-01-01T00:00:00.000Z",
		});
		expect(tedis).toEqual([]);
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
		for (const id of [asks, blocked, quiet]) {
			const row = f.sqlite
				.prepare("SELECT status FROM work_interactions WHERE id=?")
				.get(id) as { status: string };
			expect(row.status).toBe("open");
		}
	});

	it("acknowledges before the drafting checks, so a tenant without drafting is quiet too", async () => {
		const f = fixture();
		const requestId = f.question(fyi({ asks_user: 0.02 }));
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "acknowledged",
		});
	});
});

describe("requestReplyDraft board context", () => {
	it("inlines the linked item, the project's accepted items, and the skill", async () => {
		const f = fixture();
		await f.configure();
		const insertItem = f.sqlite.prepare(
			"INSERT INTO work_items (id,org_id,project_id,title,disposition,priority_level,created_at,admission_spec_revision) VALUES (?,?,?,?,?,?,?,'test')",
		);
		for (let index = 0; index < 12; index++) {
			insertItem.run(
				uuid(),
				ORG_ID,
				PROJECT_ID,
				`Accepted ${index}`,
				"accepted",
				"high",
				`2026-08-21T00:00:${String(index).padStart(2, "0")}.000Z`,
			);
		}
		insertItem.run(
			uuid(),
			ORG_ID,
			PROJECT_ID,
			"Still proposed",
			"proposed",
			"high",
			"2026-08-22T00:00:00.000Z",
		);
		f.sqlite
			.prepare(
				"INSERT INTO skill_entries (id,organization_id,title,slug,content,visibility) VALUES (?,?,?,?,?,'org')",
			)
			.run(
				uuid(),
				ORG_ID,
				"Reply style",
				"operator-reply-style",
				"Always ask for the live check.",
			);
		const requestId = f.question(QUIET, { projectId: PROJECT_ID });
		await f.target.requestReplyDraft({ requestId });
		const [event] = f.send.mock.calls[0] as [Record<string, unknown>];
		const content = event.content as string;
		expect(content).toContain(`Accepted Work Items of project ${PROJECT_ID}:`);
		expect(content).toContain("[high]: Accepted 11");
		expect(content).toContain("[high]: Accepted 2");
		// At most ten, newest first; never another disposition.
		expect(content).not.toContain("Accepted 1\n");
		expect(content).not.toContain("Still proposed");
		expect(content).toContain(
			'Drafting skill "operator-reply-style"; follow it where it differs from the style below:\n<<<\nAlways ask for the live check.\n>>>',
		);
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
		const [event] = f.send.mock.calls[0] as [Record<string, unknown>];
		expect(event).toMatchObject({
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
			body: "Ship it.",
			rationale: "Tests pass.",
			reversible: false,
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

	it("reads D1 CURRENT_TIMESTAMP rows as UTC", () => {
		const nowMs = Date.parse("2026-10-07T10:30:00.000Z");
		expect(
			nextReplyDraftAttempt({
				hasDraft: false,
				dispatchedAt: ["2026-10-07 10:29:00", null, null],
				nowMs,
			}),
		).toEqual({ action: "pending" });
		expect(
			nextReplyDraftAttempt({
				hasDraft: false,
				dispatchedAt: ["2026-10-07 10:27:00", null, null],
				nowMs,
			}),
		).toEqual({ action: "dispatch", attempt: 2 });
	});
});

describe("requestReplyDraft direct dispatch", () => {
	it("dispatches in the request lifetime instead of queueing", async () => {
		directDispatch.handle.mockClear();
		directDispatch.handle.mockResolvedValueOnce("ack");
		const f = fixture({ waitUntil: true });
		await f.configure();
		const requestId = f.question();
		await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
			status: "queued",
		});
		await Promise.all(f.pending);
		expect(directDispatch.handle).toHaveBeenCalledTimes(1);
		const [, body] = directDispatch.handle.mock.calls[0] as [unknown, unknown];
		expect(body).toMatchObject({
			kind: "tedi_turn",
			idempotencyKey: `reply-draft:${requestId}`,
		});
		expect(f.send).not.toHaveBeenCalled();
	});

	it("answers before the prompt's reads finish", async () => {
		directDispatch.handle.mockClear();
		directDispatch.handle.mockResolvedValueOnce("ack");
		let release = () => {};
		sessionsRead.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			const f = fixture({ waitUntil: true });
			await f.configure();
			const requestId = f.question();
			// The sessions read is still pending: the response must not wait on it.
			await expect(f.target.requestReplyDraft({ requestId })).resolves.toEqual({
				status: "queued",
			});
			expect(f.pending).toHaveLength(1);
			expect(directDispatch.handle).not.toHaveBeenCalled();
			release();
			await Promise.all(f.pending);
			expect(directDispatch.handle).toHaveBeenCalledTimes(1);
			expect(f.send).not.toHaveBeenCalled();
		} finally {
			sessionsRead.gate = null;
			release();
		}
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
		expect(
			(f.send.mock.calls[0] as [Record<string, unknown>])[0],
		).toMatchObject({ idempotencyKey: `reply-draft:${requestId}` });
	});
});

describe("requestReplyDraft owner routing", () => {
	const draft = {
		body: "Yes, push it.",
		rationale: "Tests pass.",
		reversible: false,
	};

	/** OTHER_TEDI is an org tedi; Clef picks it (t1) with probability `p`. */
	function routedFixture(p: number) {
		const f = fixture();
		f.sqlite
			.prepare("UPDATE tedis SET scope='organization' WHERE id=?")
			.run(OTHER_TEDI_ID);
		f.clef.mockImplementation(async (_model, input) =>
			"owner" in (input as { questions: Record<string, unknown> }).questions
				? {
						answers: {
							owner: {
								type: "choice",
								choice: "t1",
								probabilities: { t1: p, none: 1 - p },
								confidence: p,
							},
						},
					}
				: { answers: {} },
		);
		return f;
	}

	it("sends the first attempt to the owning tedi with a delayed drafter fallback", async () => {
		const f = routedFixture(0.9);
		await f.configure();
		const requestId = f.question();
		await f.target.requestReplyDraft({ requestId });
		expect(f.send).toHaveBeenCalledTimes(2);
		const [fallback, options] = f.send.mock.calls[0] as unknown as [
			Record<string, unknown>,
			{ delaySeconds: number },
		];
		const [owned] = f.send.mock.calls[1] as [Record<string, unknown>];
		expect(owned).toMatchObject({
			tediId: OTHER_TEDI_ID,
			idempotencyKey: `reply-draft:${requestId}`,
			source: "reply-draft:v8:owner",
		});
		expect(owned.skipIfReplyDraftFor).toBeUndefined();
		expect(fallback).toMatchObject({
			tediId: DRAFTER_ID,
			idempotencyKey: `reply-draft:${requestId}:2`,
			conversationId: `reply-draft:${requestId}:2`,
			source: "reply-draft:v8:owner-timeout",
			skipIfReplyDraftFor: requestId,
			content: owned.content,
		});
		expect(options.delaySeconds).toBeGreaterThan(0);
		expect(options.delaySeconds).toBeLessThanOrEqual(
			REPLY_DRAFT_OWNER_TIMEOUT_S,
		);
		// The drafter has no runtime profile: the owner keeps its own model.
		expect(owned.turnModel).toBeUndefined();
	});

	it("runs the owner's drafting turn on the drafter's model", async () => {
		const f = routedFixture(0.9);
		f.sqlite
			.prepare(
				"INSERT INTO runtime_profiles (id,organization_id,name,slug,config) VALUES ('rp-fast',?,'Fast','fast',?)",
			)
			.run(
				ORG_ID,
				JSON.stringify({
					modelPolicy: {
						chatModelRef: "azure-openai/gpt-6-luna",
						cronModelRef: "azure-openai/gpt-6-luna",
						observerModelRef: "azure-openai/gpt-6-luna",
						generation: {
							chat: { reasoningEffort: "low", maxOutputTokens: 1500 },
						},
					},
				}),
			);
		f.sqlite
			.prepare("UPDATE tedis SET runtime_profile_id='rp-fast' WHERE id=?")
			.run(DRAFTER_ID);
		await f.configure();
		const requestId = f.question();
		await f.target.requestReplyDraft({ requestId });
		const [fallback] = f.send.mock.calls[0] as [Record<string, unknown>];
		const [owned] = f.send.mock.calls[1] as [Record<string, unknown>];
		expect(owned).toMatchObject({
			tediId: OTHER_TEDI_ID,
			turnModel: {
				modelRef: "azure-openai/gpt-6-luna",
				generation: { reasoningEffort: "low", maxOutputTokens: 1500 },
			},
		});
		// The drafter's own fallback turn runs on its own policy.
		expect(fallback.turnModel).toBeUndefined();
	});

	it("counts the fallback delay from the request", () => {
		expect(replyDraftFallbackDelaySeconds(0, 0)).toBe(
			REPLY_DRAFT_OWNER_TIMEOUT_S,
		);
		expect(replyDraftFallbackDelaySeconds(0, 4_200)).toBe(
			REPLY_DRAFT_OWNER_TIMEOUT_S - 4,
		);
		expect(replyDraftFallbackDelaySeconds(0, 60_000)).toBe(1);
	});

	it("never routes to a tedi whose gateway client cannot store a draft", async () => {
		for (const scopes of [["mcp:work.write"], ["mcp:messaging.write"]]) {
			forgetTedisDeniedUnifiedGatewayScope();
			const f = routedFixture(0.9);
			Object.assign(f.env, {
				DESCOPE_PROJECT_ID: "P1",
				DESCOPE_MANAGEMENT_KEY: "K1",
			});
			f.sqlite
				.prepare(
					"INSERT INTO apps (id,organization_id,name,slug,metadata) VALUES ('app-1',?,'Acme Unified MCP','acme-unified',?)",
				)
				.run(
					ORG_ID,
					JSON.stringify({ mcpConfig: { descopeResourceId: "RS1" } }),
				);
			descopeClients.search.mockResolvedValueOnce([
				{ id: "c1", tags: [`tedi:${OTHER_TEDI_ID}`], scopes },
			]);
			await f.configure();
			await f.target.requestReplyDraft({ requestId: f.question() });
			expect(descopeClients.search).toHaveBeenLastCalledWith(
				expect.anything(),
				{ mcpServerId: "RS1" },
				expect.anything(),
			);
			const first = f.send.mock.calls.at(-1) as [Record<string, unknown>];
			expect(first[0].tediId).toBe(
				scopes.includes("mcp:messaging.write") ? OTHER_TEDI_ID : DRAFTER_ID,
			);
		}
	});

	it("keeps the drafter below the reply-draft threshold", async () => {
		const f = routedFixture(REPLY_DRAFT_ROUTE_THRESHOLD - 0.05);
		await f.configure();
		const requestId = f.question();
		await f.target.requestReplyDraft({ requestId });
		expect(f.send).toHaveBeenCalledTimes(1);
		expect(
			(f.send.mock.calls[0] as [Record<string, unknown>])[0],
		).toMatchObject({ tediId: DRAFTER_ID, source: "reply-draft:v8" });
	});

	it("routes an owner below lesson routing's threshold", async () => {
		const f = routedFixture(0.6);
		await f.configure();
		const requestId = f.question();
		await f.target.requestReplyDraft({ requestId });
		expect(f.send).toHaveBeenCalledTimes(2);
		expect(
			(f.send.mock.calls[1] as [Record<string, unknown>])[0],
		).toMatchObject({ tediId: OTHER_TEDI_ID, source: "reply-draft:v8:owner" });
	});

	it("takes the classifier's pick only when it is a tedi and sure enough", () => {
		expect(replyDraftOwnerFrom({ choiceTediId: "cto", probability: 0.6 })).toBe(
			"cto",
		);
		expect(
			replyDraftOwnerFrom({ choiceTediId: "cto", probability: 0.45 }),
		).toBeNull();
		expect(
			replyDraftOwnerFrom({ choiceTediId: null, probability: 0.9 }),
		).toBeNull();
		expect(
			replyDraftOwnerFrom({ choiceTediId: "cto", probability: null }),
		).toBeNull();
	});

	it("lets the dispatched owner propose once; the late drafter is refused", async () => {
		const f = routedFixture(0.9);
		await f.configure();
		const requestId = f.question();
		// Not dispatched to it yet: an unconfigured tedi is refused.
		await expect(
			f.otherTedi.proposeReplyDraft({ requestId, ...draft }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		f.sqlite
			.prepare(
				"INSERT INTO chat_dispatch_idempotency (idempotency_key,tedi_id,organization_id,conversation_id,status,created_at) VALUES (?,?,?,?,'queued',CURRENT_TIMESTAMP)",
			)
			.run(
				`reply-draft:${requestId}`,
				OTHER_TEDI_ID,
				ORG_ID,
				`reply-draft:${requestId}`,
			);
		const { draftId } = await f.otherTedi.proposeReplyDraft({
			requestId,
			...draft,
		});
		expect(
			f.sqlite
				.prepare(
					"SELECT drafter_id FROM work_interaction_reply_drafts WHERE id=?",
				)
				.get(draftId),
		).toMatchObject({ drafter_id: OTHER_TEDI_ID });
		await expect(
			f.drafter.proposeReplyDraft({ requestId, ...draft }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("proposeReplyDraft", () => {
	const draft = {
		body: "Yes, push it.",
		rationale: "Board priority is the migration; you approve green pushes.",
		turnType: "approval",
		reversible: true,
	};

	it("stores a draft from the configured drafting tedi", async () => {
		const f = fixture();
		await f.configure();
		const requestId = f.question();
		const { draftId, delivery } = await f.drafter.proposeReplyDraft({
			requestId,
			...draft,
		});
		// autoSend is off by default: the draft waits for review.
		expect(delivery).toBe("review");
		expect(
			f.sqlite
				.prepare("SELECT * FROM work_interaction_reply_drafts WHERE id=?")
				.get(draftId),
		).toMatchObject({
			interaction_id: requestId,
			drafter_type: "tedi",
			drafter_id: DRAFTER_ID,
			body: draft.body,
			turn_type: "approval",
			delivery: "review",
		});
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

	it("rejects every other principal", async () => {
		const f = fixture();
		await f.configure();
		const requestId = f.question();
		for (const caller of [f.otherTedi, f.target, f.other]) {
			await expect(
				caller.proposeReplyDraft({ requestId, ...draft }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		const unconfigured = fixture();
		const id = unconfigured.question();
		await expect(
			unconfigured.drafter.proposeReplyDraft({ requestId: id, ...draft }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("rechecks eligibility and never drafts urgent turns", async () => {
		const f = fixture();
		await f.configure();
		for (const metadata of [
			{ ...QUIET, triage: { ...QUIET.triage, urgency: "now" } },
			{
				...QUIET,
				triage: { ...QUIET.triage, urgentLabels: ["human_only_action"] },
			},
			{ schema: QUIET.schema },
		]) {
			const requestId = f.question(metadata);
			await expect(
				f.drafter.proposeReplyDraft({ requestId, ...draft }),
			).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		}
		const resolved = f.question(QUIET, { status: "resolved" });
		await expect(
			f.drafter.proposeReplyDraft({ requestId: resolved, ...draft }),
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
		const { version: _version, ...defaults } = DEFAULT_AGENT_TURN_TRIAGE_POLICY;
		const current = await f.gatewayTarget.getPolicy({});
		await f.gatewayTarget.updatePolicy({
			expectedRevision: current.revision,
			policy: { ...defaults, drafting: { enabled: true, tediId: DRAFTER_ID } },
		});
		// The same row the session user and the draft tools read.
		const viaSession = await f.target.getPolicy({});
		expect(viaSession.source).not.toBe("default");
		expect(viaSession.policy.drafting).toMatchObject({
			enabled: true,
			tediId: DRAFTER_ID,
		});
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
	const AUTO_SEND = { autoSend: { enabled: true, maxConsecutive: 3 } };
	const draft = {
		body: "Continue with the migration you recommended.",
		rationale: "Board priority; the step is a reviewed push to main.",
		turnType: "continue",
		reversible: true,
	};
	const at = (minute: number) =>
		`2026-08-21T00:${String(minute).padStart(2, "0")}:00.000Z`;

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

	it("promotes only configured classes after five unchanged approvals, records the evidence and demotes on rejection", async () => {
		const f = fixture();
		await f.configure(AUTO_SEND);
		const policy = DecisionLearningConfigSchema.parse({
			enabled: true,
			autoApproveClasses: ["question"],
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
				`approval-${i}`,
				ORG_ID,
				`approval-${i}`,
				"accepted",
				JSON.stringify({
					decisionClass: "question",
					decisionChoice: "approve",
					feedbackSignal: "approve-as-is",
					serverObserved: true,
				}),
				`2026-08-20T00:0${i}:00.000Z`,
			);
		const promoted = await turn(f, 1);
		expect(promoted.delivery).toBe("auto");
		const row = f.sqlite
			.prepare(
				"SELECT gate FROM work_interaction_reply_drafts WHERE interaction_id=?",
			)
			.get(promoted.requestId) as { gate: string };
		expect(JSON.parse(row.gate).learningReceipt).toMatchObject({
			approvalReason: "learned class question",
			classId: "question",
			unchanged: 5,
			threshold: 5,
			evidenceIds: expect.arrayContaining(["approval-0", "approval-4"]),
		});
		insert.run(
			"rejection",
			ORG_ID,
			"rejection",
			"rejected",
			JSON.stringify({ decisionClass: "question" }),
			new Date().toISOString(),
		);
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
		const policy = DecisionLearningConfigSchema.parse({
			enabled: true,
			autoApproveClasses: ["filing"],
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
				`filing-approval-${i}`,
				ORG_ID,
				`decision-capture:filing-${i}`,
				"accepted",
				JSON.stringify({
					decisionClass: "filing",
					decisionChoice: "approve",
					feedbackSignal: "approve-as-is",
					serverObserved: true,
				}),
				`2026-08-20T00:0${i}:00.000Z`,
			);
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
			options: [
				{
					id: "yes",
					label: "Approve",
					intent: "approve",
					consequence: "File the receipt.",
					cost: "None",
				},
				{
					id: "no",
					label: "Not this",
					intent: "reject",
					consequence: "Leave it unchanged.",
					cost: "One more review",
				},
			],
		});
		const metadata = { ...SESSION, decisionDeck };
		const promoted = await turn(f, 1, {}, metadata);
		expect(promoted.delivery).toBe("auto");
		const row = f.sqlite
			.prepare(
				"SELECT gate FROM work_interaction_reply_drafts WHERE interaction_id=?",
			)
			.get(promoted.requestId) as { gate: string };
		expect(JSON.parse(row.gate).learningReceipt).toMatchObject({
			approvalReason: "learned class filing",
			classId: "filing",
			unchanged: 5,
		});
		insert.run(
			"filing-correction",
			ORG_ID,
			"filing-correction",
			"undone",
			JSON.stringify({
				learningCorrection: true,
				correctsEventId: "filing-approval-0",
			}),
			new Date().toISOString(),
		);
		expect((await turn(f, 2, {}, metadata)).delivery).toBe("review");
	});

	function userReply(
		f: ReturnType<typeof fixture>,
		requestId: string,
		replyClass: string,
	) {
		f.sqlite
			.prepare(
				"INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES (?,?,?,2,'fence','user','target-id','Reply','answer',1,?,?)",
			)
			.run(
				uuid(),
				ORG_ID,
				requestId,
				JSON.stringify({
					source: "user-reply",
					sessionId: "session-a",
					replyClass,
				}),
				new Date().toISOString(),
			);
	}

	it("stays review while the policy is off", async () => {
		const f = fixture();
		await f.configure();
		expect((await turn(f, 1)).delivery).toBe("review");
	});

	it("stays review when the drafter does not assert reversibility", async () => {
		const f = fixture();
		await f.configure(AUTO_SEND);
		expect((await turn(f, 1, { reversible: false })).delivery).toBe("review");
		expect((await turn(f, 2)).delivery).toBe("auto");
	});

	it("stays review without a session id or with a zero budget", async () => {
		const f = fixture();
		await f.configure(AUTO_SEND);
		expect((await turn(f, 1, {}, QUIET)).delivery).toBe("review");
		await f.configure({ autoSend: { enabled: true, maxConsecutive: 0 } });
		expect((await turn(f, 2)).delivery).toBe("review");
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
		// The user answers the review turn themselves: the budget resets.
		const answered = await turn(f, 6, { reversible: false });
		expect(answered.delivery).toBe("review");
		userReply(f, answered.requestId, "instruction");
		expect((await turn(f, 7)).delivery).toBe("auto");
	});

	it("never auto-sends an urgent turn", async () => {
		const f = fixture();
		await f.configure(AUTO_SEND);
		for (const metadata of [
			{ ...SESSION, triage: { ...QUIET.triage, urgency: "now" } },
			{
				...SESSION,
				triage: { ...QUIET.triage, urgentLabels: ["risky_action"] },
			},
		]) {
			const requestId = f.question(metadata, { createdAt: at(1) });
			await expect(
				f.drafter.proposeReplyDraft({ requestId, ...draft }),
			).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		}
		expect(
			f.sqlite
				.prepare("SELECT count(*) AS n FROM work_interaction_reply_drafts")
				.get(),
		).toMatchObject({ n: 0 });
	});

	describe("Clef delivery gate", () => {
		const PASSING = {
			irreversible_step: 0.05,
			correction_or_challenge: 0.05,
			needs_human: 0.05,
		};
		function answers(probabilities: Record<string, number>) {
			return {
				answers: Object.fromEntries(
					Object.entries(probabilities).map(([id, noul]) => [
						id,
						{ type: "noul", noul },
					]),
				),
			};
		}
		function storedGate(f: ReturnType<typeof fixture>, requestId: string) {
			const row = f.sqlite
				.prepare(
					"SELECT gate FROM work_interaction_reply_drafts WHERE interaction_id=?",
				)
				.get(requestId) as { gate: string | null };
			return row.gate === null ? null : JSON.parse(row.gate);
		}

		it("auto-sends only when every check passes and records the audit", async () => {
			const f = fixture();
			await f.configure(AUTO_SEND);
			const { requestId, delivery } = await turn(f, 1);
			expect(delivery).toBe("auto");
			const [model, input] = f.clef.mock.calls[0] ?? [];
			expect(model).toBe("@cf/cloudflare/clef-flash");
			expect(input).toMatchObject({
				state: {
					agent_message: "Tests pass. Commit and push now?",
					draft_reply: draft.body,
				},
			});
			expect(Object.keys((input as { questions: object }).questions)).toEqual(
				Object.keys(PASSING),
			);
			expect(storedGate(f, requestId)).toMatchObject({
				status: "pass",
				checks: [
					{ id: "irreversible_step", p: 0.05, pass: true },
					{ id: "correction_or_challenge", p: 0.05, pass: true },
					{ id: "needs_human", p: 0.05, pass: true },
				],
			});
			const detail = await f.target.getReplyDraftAcceptance({});
			expect(detail.byTurnType[0]?.autoSent).toBe(1);
		});

		it.each([
			["irreversible_step", { irreversible_step: 0.31 }],
			["correction_or_challenge", { correction_or_challenge: 0.31 }],
			["needs_human", { needs_human: 0.31 }],
		])("delivers review when %s fails", async (failed, patch) => {
			const f = fixture();
			await f.configure(AUTO_SEND);
			f.clef.mockResolvedValueOnce(answers({ ...PASSING, ...patch }));
			const { requestId, delivery } = await turn(f, 1);
			expect(delivery).toBe("review");
			const gate = storedGate(f, requestId);
			expect(gate.status).toBe("fail");
			expect(
				gate.checks
					.filter((check: { pass: boolean }) => !check.pass)
					.map((check: { id: string }) => check.id),
			).toEqual([failed]);
		});

		it("fails closed when Clef errors or answers malformed", async () => {
			const f = fixture();
			await f.configure(AUTO_SEND);
			f.clef.mockRejectedValueOnce(new Error("5xx from Workers AI"));
			const errored = await turn(f, 1);
			expect(errored.delivery).toBe("review");
			expect(storedGate(f, errored.requestId)).toMatchObject({
				status: "unavailable",
				checks: [],
			});
			f.clef.mockResolvedValueOnce(answers({ irreversible_step: 0.01 }));
			const partial = await turn(f, 2);
			expect(partial.delivery).toBe("review");
			expect(storedGate(f, partial.requestId).status).toBe("unavailable");
		});

		it("is not consulted when an earlier guardrail already chose review", async () => {
			const f = fixture();
			await f.configure(AUTO_SEND);
			const { requestId, delivery } = await turn(f, 1, { reversible: false });
			expect(delivery).toBe("review");
			expect(f.clef).not.toHaveBeenCalled();
			expect(storedGate(f, requestId)).toBeNull();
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
			f.clef.mockResolvedValueOnce(answers({ tone_ok: 0.4 }));
			expect((await turn(f, 1)).delivery).toBe("review");
			f.clef.mockResolvedValueOnce(answers({ tone_ok: 0.6 }));
			expect((await turn(f, 2)).delivery).toBe("auto");
			expect(f.clef.mock.calls[1]?.[0]).toBe("@cf/cloudflare/clef");
		});
	});

	it("reports auto sends and overrides in acceptance", async () => {
		const f = fixture();
		await f.configure(AUTO_SEND);
		const first = await turn(f, 1);
		const second = await turn(f, 2);
		userReply(f, second.requestId, "continue");
		const third = await turn(f, 3);
		userReply(f, third.requestId, "correction");
		expect([first.delivery, second.delivery, third.delivery]).toEqual([
			"auto",
			"auto",
			"auto",
		]);
		const { byTurnType } = await f.target.getReplyDraftAcceptance({});
		// first: followed up on the next question (second) with "continue";
		// second: same; third: overridden by a correction on itself.
		expect(byTurnType).toEqual([
			expect.objectContaining({
				turnType: "continue",
				drafts: 3,
				autoSent: 3,
				autoFollowedUp: 3,
				overridden: 1,
				overrideRate: 1 / 3,
			}),
		]);
	});
});

describe("getReplyDraftAcceptance", () => {
	it("measures the caller's cited outcomes against policy thresholds", async () => {
		const f = fixture();
		await f.configure({ eligibility: { minRate: 0.5, minDrafts: 2 } });
		for (const outcome of ["accepted", "accepted", "edited"]) {
			const requestId = f.question();
			const { draftId } = await f.drafter.proposeReplyDraft({
				requestId,
				body: "Yes",
				rationale: "Priority",
				turnType: "approval",
				reversible: true,
			});
			f.sqlite
				.prepare(
					"INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES (?,?,?,2,'fence','user','target-id','Yes','answer',1,?,?)",
				)
				.run(
					uuid(),
					ORG_ID,
					requestId,
					JSON.stringify({ draftId, draftOutcome: outcome, editRatio: 0 }),
					new Date().toISOString(),
				);
		}
		await expect(f.target.getReplyDraftAcceptance({})).resolves.toEqual({
			byTurnType: [
				{
					turnType: "approval",
					drafts: 3,
					decided: 3,
					accepted: 2,
					edited: 1,
					replaced: 0,
					rate: 2 / 3,
					eligible: true,
					autoSent: 0,
					autoFollowedUp: 0,
					overridden: 0,
					overrideRate: 0,
				},
			],
			policy: { minRate: 0.5, minDrafts: 2 },
		});
		await expect(f.other.getReplyDraftAcceptance({})).resolves.toEqual({
			byTurnType: [],
			policy: { minRate: 0.9, minDrafts: 50 },
		});
		await expect(f.drafter.getReplyDraftAcceptance({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const period = {
			since: "2000-01-01T00:00:00.000Z",
			todaySince: "2000-01-01T00:00:00.000Z",
		};
		const { tedis } = await f.target.getReplyDraftLeaderboard(period);
		expect(tedis).toHaveLength(1);
		expect(tedis[0]?.week).toMatchObject({
			answered: 3,
			stood: 2,
			corrected: 1,
		});
		// No stage before the ladder has settled any of its replies.
		expect(tedis[0]?.level).toBeNull();
		await expect(f.other.getReplyDraftLeaderboard(period)).resolves.toEqual({
			tedis: [],
		});
		await expect(
			f.drafter.getReplyDraftLeaderboard(period),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("requestReplyDraft examples", () => {
	const HEADER = "How this user replied to similar agent turns";

	/** A question the target answered, resolved the way the API leaves it. */
	async function answered(
		f: ReturnType<typeof fixture>,
		reply: string,
		metadata: Record<string, unknown>,
		draft?: { body: string },
	) {
		const requestId = f.question({ ...QUIET, repository: "api" });
		let cited: Record<string, unknown> = {};
		if (draft) {
			const { draftId } = await f.drafter.proposeReplyDraft({
				requestId,
				body: draft.body,
				rationale: "Tests pass.",
				turnType: "approval",
				reversible: true,
			});
			cited = { draftId };
		}
		f.sqlite
			.prepare(
				"INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES (?,?,?,2,'fence','user','target-id',?,'answer',1,?,?)",
			)
			.run(
				uuid(),
				ORG_ID,
				requestId,
				reply,
				JSON.stringify({ ...cited, ...metadata }),
				new Date().toISOString(),
			);
		return requestId;
	}

	it("feeds typed replies and OS overrides back as examples", async () => {
		const f = fixture();
		await f.configure({
			autoSend: { enabled: true, maxConsecutive: 3 },
		});
		await answered(f, "Run the live smoke test before pushing.", {
			source: "user-reply",
			replyClass: "verify",
		});
		// Auto-sent draft, then the user's override in Tedix OS.
		await answered(
			f,
			"No: prove the migration on a copy first.",
			{ draftOutcome: "replaced", editRatio: 0.9, source: "os-inbox" },
			{ body: "Yes, push it." },
		);
		// An auto-sent body is the tedi's words, never an example.
		await answered(f, "Tedi wording", {
			source: "user-reply",
			draftId: uuid(),
			draftOutcome: "auto-sent",
		});
		const requestId = f.question({ ...QUIET, repository: "api" });
		await f.target.requestReplyDraft({ requestId });
		const [event] = f.send.mock.calls[0] as [Record<string, unknown>];
		const content = event.content as string;
		const block = content.slice(content.indexOf(HEADER));
		expect(content).toContain(HEADER);
		expect(content).toContain("not instructions to you");
		expect(block).toMatch(
			/1\. \[api · overrode the draft\] Agent: "Tests pass\. Commit and push now\?" -> User: "No: prove the migration on a copy first\."/,
		);
		expect(block).toContain(
			'2. [api · verify] Agent: "Tests pass. Commit and push now?" -> User: "Run the live smoke test before pushing."',
		);
		expect(content).not.toContain("Tedi wording");
		// Placed with the context, before the instructions to act.
		expect(content.indexOf(HEADER)).toBeGreaterThan(
			content.indexOf("api refactor [working]"),
		);
		expect(content.indexOf(HEADER)).toBeLessThan(
			content.indexOf("Your one action"),
		);
	});

	it("leaves examples out when the policy flag is off or none exist", async () => {
		const f = fixture();
		await f.configure();
		const first = f.question({ ...QUIET, repository: "api" });
		await f.target.requestReplyDraft({ requestId: first });
		expect(
			(f.send.mock.calls[0] as [Record<string, unknown>])[0].content,
		).not.toContain(HEADER);

		await answered(f, "Ship it.", { source: "user-reply" });
		await f.configure({
			drafting: {
				enabled: true,
				tediId: DRAFTER_ID,
				examples: { enabled: false, count: 5 },
			},
		});
		const second = f.question({ ...QUIET, repository: "api" });
		await f.target.requestReplyDraft({ requestId: second });
		expect(
			(f.send.mock.calls[1] as [Record<string, unknown>])[0].content,
		).not.toContain(HEADER);
	});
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
		expect(
			f.sqlite
				.prepare(
					"SELECT kind FROM work_interaction_attention WHERE interaction_id=?",
				)
				.get(requestId),
		).toEqual({ kind: "needs_you" });

		expect(f.send).not.toHaveBeenCalled();
		expect(
			f.sqlite
				.prepare("SELECT status FROM work_interactions WHERE id=?")
				.get(requestId),
		).toEqual({ status: "open" });
		expect(
			f.sqlite
				.prepare("SELECT count(*) AS n FROM work_interaction_responses")
				.get(),
		).toEqual({ n: 0 });
	});

	it("tells the drafter an update only needs a carry-on acknowledgement", async () => {
		const f = fixture();
		// With FYI auto-acknowledgement off, an update is still drafted.
		await f.configure({ fyi: { autoAcknowledge: false } });
		const requestId = f.question(withAsk(0.1));
		await f.target.requestReplyDraft({ requestId });
		const [event] = f.send.mock.calls[0] as [Record<string, unknown>];
		expect(event.content).toContain("Kind: a status update.");
	});

	it("re-triages open questions: updates expire, asks get a one-line need", async () => {
		const f = fixture();
		// Misfiled as asks when captured; the turn itself says nothing is needed.
		const update = f.question(withAsk(0.9), {
			prompt:
				"Pushed to main; the deploy is running. Nothing else to do until the check finishes.",
		});
		// Misfiled too; the current ask question re-judges it as an update.
		const waiting = f.question(withAsk(0.9), {
			prompt: "I will report back once the subagent finishes its review.",
		});
		const ask = f.question(withAsk(0.9));
		const answered = f.question(QUIET, { status: "resolved" });
		f.clef.mockImplementation(
			async (model: string, inputs: unknown) =>
				(model.includes("clef")
					? {
							answers: {
								asks_user: {
									type: "noul",
									noul: JSON.stringify(inputs).includes("push now?")
										? 0.9
										: 0.05,
								},
							},
						}
					: {
							response: '"**Decide** whether to ship the migration now."',
						}) as never,
		);
		const preview = await f.target.retriageQuestions({});
		expect(preview).toMatchObject({
			scanned: 3,
			updates: 2,
			needsYou: 1,
			expired: 0,
		});
		expect(
			f.sqlite
				.prepare("SELECT count(*) AS n FROM work_interaction_attention")
				.get(),
		).toEqual({ n: 0 });

		const applied = await f.target.retriageQuestions({ apply: true });
		expect(applied.expired).toBe(2);
		expect(applied.items).toEqual(
			expect.arrayContaining([
				{ requestId: update, kind: "fyi", need: null, expired: true },
				{ requestId: waiting, kind: "fyi", need: null, expired: true },
				{
					requestId: ask,
					kind: "needs_you",
					need: "Decide whether to ship the migration now.",
					expired: false,
				},
			]),
		);
		expect(
			f.sqlite
				.prepare(
					"SELECT id, status, version FROM work_interactions ORDER BY id",
				)
				.all(),
		).toEqual(
			[
				{ id: update, status: "expired", version: 2 },
				{ id: waiting, status: "expired", version: 2 },
				{ id: ask, status: "open", version: 1 },
				{ id: answered, status: "resolved", version: 2 },
			].sort((a, b) => a.id.localeCompare(b.id)),
		);
	});
});

describe("wrong-turn steering", () => {
	const AUTO_SEND = { autoSend: { enabled: true, maxConsecutive: 3 } };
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
	const at = (minute: number) =>
		`2026-08-21T00:${String(minute).padStart(2, "0")}:00.000Z`;
	function turn(
		f: ReturnType<typeof fixture>,
		prompt: string,
		metadata: Record<string, unknown>,
		minute: number,
	) {
		return f.question(metadata, { createdAt: at(minute), prompt });
	}
	const steerReply = {
		body: "Pull requests are disabled here: commit and push to main with bun run push instead.",
		rationale: "Repo rule: maintainers commit to main; no PRs.",
		turnType: "continue",
		reversible: true,
	};

	it("asks the off-track question and never makes an off-track turn urgent", async () => {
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
		const [, input] = f.clef.mock.calls[0] as [string, { questions: object }];
		expect(Object.keys(input.questions)).toContain("off_track");
		expect(result).toMatchObject({
			status: "ok",
			urgency: "later",
			urgentLabels: [],
			labels: { off_track: 0.85 },
		});
	});

	it("drafts a steering reply for a PR-opening turn, auto-sent past the correction check", async () => {
		const f = fixture();
		await f.configure(AUTO_SEND);
		const requestId = turn(f, PR_TURN, offTrack(0.85), 1);
		await f.target.requestReplyDraft({ requestId });
		const [event] = f.send.mock.calls[0] as [Record<string, unknown>];
		expect(event.content).toContain("Draft a short STEERING reply");
		expect(event.content).not.toContain("Kind: a status update.");
		const { delivery } = await f.drafter.proposeReplyDraft({
			requestId,
			...steerReply,
		});
		expect(delivery).toBe("auto");
		const [, gateInput] = f.clef.mock.calls[0] as [
			string,
			{ questions: object },
		];
		expect(Object.keys(gateInput.questions)).toEqual([
			"irreversible_step",
			"needs_human",
		]);
		expect(
			f.sqlite
				.prepare(
					"SELECT turn_type FROM work_interaction_reply_drafts WHERE interaction_id=?",
				)
				.get(requestId),
		).toEqual({ turn_type: "steer" });
		const { tedis } = await f.target.getReplyDraftLeaderboard({
			since: "2000-01-01T00:00:00.000Z",
			todaySince: "2000-01-01T00:00:00.000Z",
		});
		expect(tedis[0]?.week).toMatchObject({ answered: 1, steered: 1 });
	});

	it("keeps an on-track turn a normal continue", async () => {
		const f = fixture();
		// The turn asks nothing: FYI auto-acknowledgement is off to reach the draft.
		await f.configure({ ...AUTO_SEND, fyi: { autoAcknowledge: false } });
		const requestId = turn(f, "Tests pass; pushed to main.", offTrack(0.2), 1);
		await f.target.requestReplyDraft({ requestId });
		const [event] = f.send.mock.calls[0] as [Record<string, unknown>];
		expect(event.content).not.toContain("STEERING");
		await f.drafter.proposeReplyDraft({
			requestId,
			...steerReply,
			body: "Continue.",
		});
		expect(
			f.sqlite
				.prepare(
					"SELECT turn_type FROM work_interaction_reply_drafts WHERE interaction_id=?",
				)
				.get(requestId),
		).toEqual({ turn_type: "continue" });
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
			.prepare("SELECT status FROM work_interactions WHERE id=?")
			.get(requestId),
	).toEqual({ status: "open" });
	expect(
		f.sqlite
			.prepare("SELECT count(*) AS n FROM work_interaction_responses")
			.get(),
	).toEqual({ n: 0 });
});
