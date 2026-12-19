import { createExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principals";
import { openExternalAgentSession } from "@tedix/db/queries/external-agent-identity/sessions";
import { recordExternalAgentMcpCredential } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { apiKeys } from "@tedix/db/schema/api-keys";
import { createDbClient } from "@tedix/db/client";
import * as admissionSpecifications from "@tedix/db/queries/work-items/admission-specifications";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { workApprovalsContractRouter } from "./work-approvals";

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const WORK_ITEM_ID = "00000000-0000-4000-8000-000000000002";
// Inside the 30-day maximum Work approval window.
const EXPIRES_AT = new Date(Date.now() + 86_400_000).toISOString();
const REVIEWER_ID = "canonical-approver-id";
const REVIEWER_SUBJECT = "approver-provider-subject-id";
const REQUEST = {
	workItemId: WORK_ITEM_ID,
	workItemVersion: 1,
	proposal: { operation: "admit_work_attempt" },
	authorityKey: "deploy:production",
	approverType: "user" as const,
	approverId: REVIEWER_ID,
	requestRationale: "Request admission",
	expiresAt: EXPIRES_AT,
};

function fixture(userId = "canonical-user-id") {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO work_items (id,org_id,title,required_authorities,created_at,project_id,accountable_owner_type,accountable_owner_id,admission_spec_revision) VALUES (?,?,?,json(?),?,'99999999-9999-4999-8999-999999999999','user','work-owner-id','test')",
		)
		.run(
			WORK_ITEM_ID,
			ORG_ID,
			"Canonical identity approval",
			JSON.stringify(["deploy:production"]),
			"2026-08-20T00:00:00.000Z",
		);
	sqlite
		.prepare(
			`INSERT INTO organization_members
			(id,organization_id,user_id,descope_user_id,email,role,status)
			VALUES (?,?,?,?,?,'owner','active')`,
		)
		.run(
			"membership-1",
			ORG_ID,
			"canonical-user-id",
			"provider-subject-id",
			"owner@tedix.test",
		);
	sqlite
		.prepare(
			`INSERT INTO organization_members
			(id,organization_id,user_id,descope_user_id,email,role,status)
			VALUES (?,?,?,?,?,'admin','active')`,
		)
		.run(
			"membership-2",
			ORG_ID,
			REVIEWER_ID,
			REVIEWER_SUBJECT,
			"approver@tedix.test",
		);
	sqlite
		.prepare(
			"INSERT INTO tedis (id,organization_id,name,slug,status,mcp_capability_profile) VALUES (?,?,?,?,'active','standard')",
		)
		.run("tedi-approver-id", ORG_ID, "Approver", "approver");
	const statements: string[] = [];
	const facade = createD1Facade(sqlite, {
		maxBoundParams: 100,
		onPrepare: (query) => statements.push(query),
	});
	const context = {
		authType: "user",
		db: createDbClient(facade),
		env: { ENVIRONMENT: "test", DB: facade } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/work-approvals"),
		userId,
		userRole: "owner",
		user: {
			aud: "test",
			dct: "tenant-1",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions: [],
			roles: [],
			sub: "provider-subject-id",
		},
	} as BaseContext;
	const reviewerContext: BaseContext = {
		...context,
		userId: REVIEWER_ID,
		userRole: "admin",
		user: { ...context.user!, sub: REVIEWER_SUBJECT },
	};
	const tediApprover = () =>
		createRouterClient(workApprovalsContractRouter, {
			context: {
				...context,
				authType: undefined,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": ORG_ID,
					"X-Tedix-Tedi-Id": "tedi-approver-id",
					"X-Tedix-Tedi-Scopes": "mcp:messaging.read mcp:messaging.write",
				}),
				tediId: undefined,
				tediScopes: undefined,
				user: undefined,
				userId: undefined,
				userRole: undefined,
			} as BaseContext,
		});
	return {
		statements,
		context,
		sqlite,
		client: createRouterClient(workApprovalsContractRouter, { context }),
		reviewerContext,
		reviewer: createRouterClient(workApprovalsContractRouter, {
			context: reviewerContext,
		}),
		tediApprover,
	};
}

function approvalDecision(proposal: { id: string; version: number }) {
	return {
		proposalId: proposal.id,
		expectedProposalVersion: proposal.version,
		decision: "approved" as const,
		rationale: "Reviewed the exact proposal",
	};
}

describe("Work approval canonical principal identity", () => {
	it.each(["listInbox", "listAudit"] as const)(
		"%s lists a Tedix-opened proposal on Work with a legacy acceptance contract",
		async (procedure) => {
			const { reviewer, sqlite } = fixture();
			const [{ workId, proposalId }] = seedSystemApprovals(
				sqlite,
				1,
				REVIEWER_ID,
			);
			// Legacy claims caused strict output validation to reject the whole page.
			sqlite
				.prepare(
					"UPDATE work_items SET acceptance_contract = json(?) WHERE id = ?",
				)
				.run(
					JSON.stringify({ version: 1, claims: [{ key: "legacy" }] }),
					workId,
				);
			const page = await reviewer[procedure]({ proposalId });
			expect(page.data).toMatchObject([
				{
					proposal: { id: proposalId, requestedByType: "system" },
					workItem: { acceptanceContract: { version: 1 } },
				},
			]);
			expect(page.data[0]?.workItem.acceptanceContract).not.toHaveProperty(
				"claims",
			);
		},
	);

	it("shows which proposals the requester and designated reviewer can act on", async () => {
		const { client, reviewer } = fixture();
		const proposal = await client.propose(REQUEST);
		expect((await client.listInbox({ proposalId: proposal.id })).data).toEqual(
			[],
		);
		for (const role of ["requester", "any"] as const) {
			const page = await client.listInbox({ role });
			expect(page.data).toMatchObject([
				{
					canDecide: false,
					proposal: { id: proposal.id, requestedById: "canonical-user-id" },
				},
			]);
		}
		expect((await reviewer.listInbox({})).data).toMatchObject([
			{ canDecide: true, proposal: { id: proposal.id } },
		]);
		expect((await client.listAudit({})).data).toMatchObject([
			{ canDecide: false, proposal: { id: proposal.id } },
		]);
	});

	it("hides a proposal from the exact approver acting in another organization", async () => {
		const { client, reviewerContext, sqlite } = fixture();
		const proposal = await client.propose(REQUEST);
		const otherOrgId = "00000000-0000-4000-8000-000000000099";
		// The reviewer is an active admin in both organizations; membership alone
		// must not allow access to a proposal from the other organization.
		sqlite
			.prepare(
				`INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,role,status)
				VALUES ('membership-other',?,?,?,'approver@tedix.test','admin','active')`,
			)
			.run(otherOrgId, REVIEWER_ID, REVIEWER_SUBJECT);
		const otherOrg = createRouterClient(workApprovalsContractRouter, {
			context: { ...reviewerContext, organizationId: otherOrgId },
		});
		expect(
			(await otherOrg.listInbox({ proposalId: proposal.id })).data,
		).toEqual([]);
		expect(
			(await otherOrg.listAudit({ proposalId: proposal.id })).data,
		).toEqual([]);
		await expect(
			otherOrg.decide(approvalDecision(proposal)),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("names the pending proposal instead of failing when its scope is proposed again", async () => {
		const { client } = fixture();
		const first = await client.propose(REQUEST);
		await expect(client.propose(REQUEST)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining(first.id),
		});
	});

	it("rejects expiries at request time or beyond 30 days with BAD_REQUEST", async () => {
		const { client } = fixture();
		const propose = (expiresAt: string) =>
			client.propose({ ...REQUEST, expiresAt });
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-12-18T04:00:00Z"),
		});
		try {
			await expect(propose("2026-12-18T04:00:00Z")).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			await expect(propose("2027-01-17T04:00:00.001Z")).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			await expect(propose("2027-01-17T04:00:00.000Z")).resolves.toMatchObject({
				status: "pending",
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects a non-designated decision and lets the exact inbox actor decide", async () => {
		const { client, reviewer, sqlite } = fixture();
		const proposal = await client.propose(REQUEST);
		const decision = approvalDecision(proposal);
		await expect(client.decide(decision)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});

		const receipt = await reviewer.decide(decision);
		expect(receipt.decision).toMatchObject({
			deciderType: "user",
			deciderId: REVIEWER_ID,
			decision: "approved",
		});
		expect(
			sqlite
				.prepare("SELECT actor_id, scope_kind FROM learning_interaction_events")
				.all(),
		).toEqual([{ actor_id: REVIEWER_SUBJECT, scope_kind: "personal" }]);
	});

	it.each(["canonical-user-id", "stale-context-user-id"])(
		"rejects self-approval when the request user ID is %s and the subject identifies the same person",
		async (userId) => {
			const { sqlite, client } = fixture(userId);
			await expect(
				client.propose({ ...REQUEST, approverId: "canonical-user-id" }),
			).rejects.toMatchObject({ code: "FORBIDDEN", message: /own proposal/ });
			expect(
				sqlite.prepare("SELECT id FROM work_approval_proposals").all(),
			).toEqual([]);
		},
	);
});

async function externalRequester() {
	const { context, sqlite } = fixture();
	const now = new Date().toISOString();
	await context.db.insert(apiKeys).values({
		id: "key-requester",
		organizationId: ORG_ID,
		name: "Fixture",
		keyHash: "fictional-requester-hash",
		keyPreview: "fixture",
		status: "active",
	});
	const principal = await createExternalAgentPrincipal(context.db, {
		id: "00000000-0000-4000-8000-000000000010",
		organizationId: ORG_ID,
		key: "requester",
		displayName: "Requester",
		credentialBindingType: "api_key",
		credentialBindingId: "key-requester",
		createdByType: "user",
		createdById: "canonical-user-id",
		createdAt: now,
	});
	const session = await openExternalAgentSession(context.db, {
		id: "00000000-0000-4000-8000-000000000020",
		organizationId: ORG_ID,
		principalId: principal.id,
		externalSessionKey: "codex:approval-request",
		harness: "codex",
		harnessVersion: "test",
		modelProvider: "openai",
		modelId: "test",
		modelVersion: "test",
		identitySource: "native",
		startedAt: now,
	});
	await recordExternalAgentMcpCredential(context.db, {
		id: "00000000-0000-4000-8000-000000000030",
		organizationId: ORG_ID,
		principalId: principal.id,
		sessionId: session.id,
		clientRecordId: "requester-client",
		mcpServerId: "test-server",
		mcpServerUrl: "https://test.mcp.tedix.dev/mcp",
		issuedAt: now,
		expiresAt: EXPIRES_AT,
	});
	const clientWithScopes = (...scopes: string[]) =>
		createRouterClient(workApprovalsContractRouter, {
			context: {
				...context,
				authType: undefined,
				user: undefined,
				userId: undefined,
				userRole: undefined,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": ORG_ID,
					"X-Tedix-Caller-Type": "mcp-edge-external-agent",
					"X-Tedix-External-Agent-Principal-Id": principal.id,
					"X-Tedix-External-Agent-Session-Id": session.id,
					"X-Tedix-External-Agent-Client-Record-Id": "requester-client",
					"X-Tedix-Tedi-Scopes": scopes.join(" "),
				}),
			} as BaseContext,
		});
	return { clientWithScopes, sqlite, principal, session };
}
it("requires Work write for external requests and reserves decisions and inboxes for approvers", async () => {
	const { clientWithScopes, sqlite, principal, session } =
		await externalRequester();
	const messaging = clientWithScopes(
		"mcp:work.read",
		"mcp:messaging.write",
		"mcp:messaging.read",
	);
	await expect(messaging.propose(REQUEST)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(
		sqlite.prepare("SELECT id FROM work_approval_proposals").all(),
	).toEqual([]);

	const proposal = await clientWithScopes("mcp:work.write").propose(REQUEST);
	expect(proposal).toMatchObject({
		action: "admission",
		requestedByType: "external_agent",
		requestedById: principal.id,
		requestedBySessionId: session.id,
		status: "pending",
	});
	await expect(
		messaging.decide(approvalDecision(proposal)),
	).rejects.toMatchObject({
		code: "FORBIDDEN",
		message: /designated user or tedi credential/,
	});
	await expect(messaging.listInbox({})).rejects.toMatchObject({
		code: "FORBIDDEN",
		message: /eligible user or tedi approver credential/,
	});
});

it("returns current canonical scope and admission resources to the designated reviewer", async () => {
	const { client, reviewer, sqlite } = fixture();
	// The older proposal is requested a minute earlier; proposals are immutable.
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 60_000 });
	const proposal = await client.propose(REQUEST).finally(() => {
		vi.useRealTimers();
	});
	sqlite
		.prepare(
			"UPDATE work_items SET description=?,acceptance_contract=?,risk_level='high',version=2,admission_spec_revision='reviewed' WHERE id=?",
		)
		.run(
			"Canonical repair scope",
			JSON.stringify({ version: 1, doneLooksLike: "Canonical outcome" }),
			WORK_ITEM_ID,
		);
	const newerProposal = await client.propose({
		...REQUEST,
		workItemVersion: 2,
	});
	sqlite
		.prepare(
			"INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES(?,?,?,1,?,?)",
		)
		.run(
			ORG_ID,
			WORK_ITEM_ID,
			"worker:approval-path",
			"2026-09-01T00:00:00Z",
			"2026-09-01T00:00:00Z",
		);
	sqlite
		.prepare(
			"INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,created_at) VALUES(?,?,'work_item',?,1000,100,?)",
		)
		.run("budget", ORG_ID, WORK_ITEM_ID, "2026-09-01T00:00:00Z");
	expect(
		(await reviewer.listInbox({ workItemId: WORK_ITEM_ID, limit: 1 })).data[0]
			?.proposal.id,
	).toBe(newerProposal.id);
	const inbox = await reviewer.listInbox({
		proposalId: proposal.id,
		limit: 1,
	});
	expect(inbox.data[0]).toMatchObject({
		proposal: { id: proposal.id, workItemVersion: 1 },
		workItem: {
			id: WORK_ITEM_ID,
			orgId: ORG_ID,
			description: "Canonical repair scope",
			acceptanceContract: { version: 1, doneLooksLike: "Canonical outcome" },
			riskLevel: "high",
			version: 2,
			requiredAuthorities: ["deploy:production"],
		},
		admissionSpecification: {
			workItemVersion: 2,
			resources: [{ resourceKey: "worker:approval-path", quantity: 1 }],
			budget: { limitMicros: 1000, reservationMicros: 100 },
		},
	});
});

function routineAcceptanceFixture() {
	const f = fixture();
	const request = {
		...REQUEST,
		action: "acceptance" as const,
		acceptanceContract: {
			version: 1 as const,
			doneLooksLike: "The bounded guide is published and checked.",
		},
		proposal: {
			scope: "Read-only guide; no publication decision or credential changes.",
		},
		authorityKey: "work:accept",
		approverType: "tedi" as const,
		approverId: "tedi-approver-id",
		requestRationale: "Independent routine acceptance",
	};
	const decide = (
		proposal: { id: string; version: number },
		decision: "approved" | "rejected" = "approved",
	) =>
		f.tediApprover().decide({
			...approvalDecision(proposal),
			decision,
		});
	const item = () =>
		f.sqlite
			.prepare(
				"SELECT disposition,version,acceptance_contract,required_authorities FROM work_items WHERE id=?",
			)
			.get(WORK_ITEM_ID);
	return { ...f, request, decide, item };
}

describe("Independent tedi routine acceptance", () => {
	it("records the tedi decision and authorized executor acceptance without tedi Work-write scopes", async () => {
		const f = routineAcceptanceFixture();
		const proposal = await f.client.propose(f.request);
		const result = await f.decide(proposal);
		expect(result.decision).toMatchObject({
			deciderType: "tedi",
			deciderId: "tedi-approver-id",
		});
		expect(f.item()).toMatchObject({
			disposition: "accepted",
			version: 2,
			required_authorities: JSON.stringify(["deploy:production"]),
		});
		expect(JSON.parse(String(f.item()?.acceptance_contract))).toEqual(
			f.request.acceptanceContract,
		);
		await expect(f.decide(proposal)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(
			f.sqlite
				.prepare(
					"SELECT actor_type, actor_id, json_extract(payload, '$.decisionId') AS decision_id FROM work_events WHERE event_type='work.accepted'",
				)
				.all(),
		).toEqual([
			{
				actor_type: "system",
				actor_id: "tedix",
				decision_id: result.decision.id,
			},
		]);
	});

	it("records rejection while leaving Work proposed", async () => {
		const f = routineAcceptanceFixture();
		const proposal = await f.client.propose(f.request);
		expect((await f.decide(proposal, "rejected")).proposal.status).toBe(
			"rejected",
		);
		expect(f.item()).toMatchObject({
			disposition: "proposed",
			version: 1,
			acceptance_contract: null,
		});
		expect(
			f.sqlite.prepare("SELECT count(*) AS n FROM work_events").get(),
		).toMatchObject({ n: 0 });
	});

	it("closes the Work revision race between validation and the D1 batch", async () => {
		const f = routineAcceptanceFixture();
		const proposal = await f.client.propose(f.request);
		const facade = createD1Facade(f.sqlite);
		const batch = facade.batch.bind(facade);
		using revisionRace = vi
			.spyOn(facade, "batch")
			.mockImplementationOnce((statements) => {
				f.sqlite
					.prepare("UPDATE work_items SET version=version+1 WHERE id=?")
					.run(WORK_ITEM_ID);
				return batch(statements);
			});
		f.context.db = createDbClient(facade);
		await expect(f.decide(proposal)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(f.item()).toMatchObject({ disposition: "proposed", version: 2 });
		expect(
			f.sqlite
				.prepare("SELECT count(*) AS n FROM work_approval_decisions")
				.get(),
		).toMatchObject({ n: 0 });
	});

	it("rolls back decision and acceptance if provenance cannot be saved", async () => {
		const f = routineAcceptanceFixture();
		const proposal = await f.client.propose(f.request);
		f.sqlite.exec(
			"CREATE TRIGGER fail_acceptance_event BEFORE INSERT ON work_events BEGIN SELECT RAISE(ABORT,'provenance unavailable'); END",
		);
		await expect(f.decide(proposal)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(f.item()).toMatchObject({
			disposition: "proposed",
			version: 1,
			acceptance_contract: null,
		});
		expect(
			f.sqlite.prepare("SELECT status FROM work_approval_proposals").get(),
		).toMatchObject({ status: "pending" });
		expect(
			f.sqlite
				.prepare("SELECT count(*) AS n FROM work_approval_decisions")
				.get(),
		).toMatchObject({ n: 0 });
	});

	it.each(["high", "critical"])("refuses %s-risk Work", async (risk) => {
		const f = routineAcceptanceFixture();
		f.sqlite
			.prepare(
				"UPDATE work_items SET risk_level=?,admission_spec_revision='reviewed',version=2 WHERE id=?",
			)
			.run(risk, WORK_ITEM_ID);
		await expect(
			f.client.propose({ ...f.request, workItemVersion: 2 }),
		).rejects.toThrow(/Routine acceptance/);
	});

	it("refuses Work owned by the approver", async () => {
		const f = routineAcceptanceFixture();
		f.sqlite
			.prepare(
				"UPDATE work_items SET accountable_owner_type='tedi',accountable_owner_id=? WHERE id=?",
			)
			.run("tedi-approver-id", WORK_ITEM_ID);
		await expect(f.client.propose(f.request)).rejects.toThrow(/own Work Item/);
	});
	it("refuses routine acceptance of Work with no project or no owner", async () => {
		const f = routineAcceptanceFixture();
		f.sqlite
			.prepare(
				"UPDATE work_items SET project_id=NULL,accountable_owner_type=NULL,accountable_owner_id=NULL,admission_spec_revision='reviewed',version=2 WHERE id=?",
			)
			.run(WORK_ITEM_ID);
		await expect(
			f.client.propose({ ...f.request, workItemVersion: 2 }),
		).rejects.toThrow(/Missing: a project, an accountable owner\./);
	});
	it("refuses a tedi proposing acceptance to itself", async () => {
		const f = routineAcceptanceFixture();
		const { proposeWorkApproval } =
			await import("@tedix/db/queries/work-items/approvals");
		await expect(
			proposeWorkApproval(f.context.db, {
				...f.request,
				id: crypto.randomUUID(),
				orgId: ORG_ID,
				requesterType: "tedi",
				requesterId: "tedi-approver-id",
				rationale: "Self request",
				now: new Date().toISOString(),
			}),
		).rejects.toThrow(/own proposal/);
	});

	it("requires a contract and keeps acceptance authority separate from admission", async () => {
		const f = routineAcceptanceFixture();
		await expect(
			f.client.propose({ ...f.request, acceptanceContract: undefined }),
		).rejects.toThrow(/Routine acceptance/);
		await expect(
			f.client.propose({ ...f.request, authorityKey: "deploy:production" }),
		).rejects.toThrow(/Routine acceptance/);
		await expect(
			f.client.propose({ ...f.request, action: "admission" }),
		).rejects.toThrow(/Acceptance contracts/);
	});

	it("rejects expired and wrong-actor decisions", async () => {
		const f = routineAcceptanceFixture();
		const proposal = await f.client.propose(f.request);
		await expect(
			f.reviewer.decide(approvalDecision(proposal)),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: /designated approver/,
		});
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(EXPIRES_AT) });
		try {
			await expect(f.decide(proposal)).rejects.toMatchObject({
				code: "CONFLICT",
			});
		} finally {
			vi.useRealTimers();
		}
		expect(f.item()).toMatchObject({ disposition: "proposed" });
	});
});

const SYSTEM_APPROVAL_CREATED_AT = "2026-01-01T00:00:00.000Z";

function seedSystemApprovals(
	sqlite: ReturnType<typeof createMigratedSqlite>,
	count: number,
	approverId = "canonical-user-id",
) {
	const insertWork = sqlite.prepare(
		"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES (?,?,'Example',?,'revision')",
	);
	const insertProposal = sqlite.prepare(
		"INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at) VALUES (?,?,?,1,'risk:high','admission','{}','system','tedix','user',?,'Review',?,?)",
	);
	return Array.from({ length: count }, (_, index) => {
		const suffix = String(index).padStart(12, "0");
		const workId = `10000000-0000-4000-8000-${suffix}`;
		const proposalId = `20000000-0000-4000-8000-${suffix}`;
		insertWork.run(workId, ORG_ID, SYSTEM_APPROVAL_CREATED_AT);
		insertProposal.run(
			proposalId,
			ORG_ID,
			workId,
			approverId,
			EXPIRES_AT,
			SYSTEM_APPROVAL_CREATED_AT,
		);
		return { workId, proposalId };
	});
}

it.each(["listInbox", "listAudit"] as const)(
	"%s returns HTTP 200 and preserves the cursor when a row has no admission specification",
	async (procedure) => {
		const { client, sqlite, context } = fixture();
		const [oldest, incomplete, newest] = seedSystemApprovals(sqlite, 3);

		const readSpecifications =
			admissionSpecifications.getWorkAdmissionSpecifications;
		using missingSpecification = vi
			.spyOn(admissionSpecifications, "getWorkAdmissionSpecifications")
			.mockImplementationOnce(async (db, input) => {
				const specifications = await readSpecifications(db, input);
				specifications.delete(incomplete.workId);
				return specifications;
			});

		const cursor = {
			at: SYSTEM_APPROVAL_CREATED_AT,
			id: incomplete.proposalId,
		};
		const handler = new RPCHandler(workApprovalsContractRouter);
		const first = await handler.handle(
			new Request(`https://api.tedix.test/rpc/${procedure}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ json: { limit: 2 } }),
			}),
			{ prefix: "/rpc", context },
		);
		expect(first.response?.status).toBe(200);
		expect(
			((await first.response!.json()) as { json: unknown }).json,
		).toMatchObject({
			data: [{ proposal: { id: newest.proposalId } }],
			hasMore: true,
			nextCursor: cursor,
		});
		const second = await client[procedure]({ cursor, limit: 2 });
		expect(second.data.map((row) => row.proposal.id)).toEqual([
			oldest.proposalId,
		]);
	},
);

it("loads a full Deck approval inbox without per-Work Item queries", async () => {
	const { client, sqlite, statements } = fixture();
	seedSystemApprovals(sqlite, 100);
	const page = await client.listInbox({ limit: 100 });
	expect(page.data).toHaveLength(100);
	expect(statements.length).toBeLessThanOrEqual(6);
});
