import { tediApprovalsContractRouter } from "./tedi-approvals";
import { consumeHomeToolApprovalCall } from "@tedix/db/queries/owner-tool-approval-execution";
import { createApprovalRequest } from "@tedix/db/queries/approvals";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	createWorkInteraction,
	getWorkInteraction,
} from "@tedix/db/queries/work-items/interactions";
import {
	claimDelegatedApproval,
	preferredVerificationDelegate,
	independentApprovalActor,
} from "@tedix/db/queries/work-items/delegated-approvals";
import {
	delegatedCardAllowed,
	delegatedClassAllowed,
	ownerToolCallDelegationRule,
} from "@tedix/api-contract/utils/delegated-approvals";
import { approvalDecision } from "@tedix/api-contract/utils/approval-decision";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { runtimeApprovalDelegate } from "../../services/delegated-runtime-approval";
import { setOwnerToolExecutorForTest } from "./kernel/owner-tool-run";
import { settleOwnerToolCallApproval } from "./kernel/owner-tool-settle";
import { verifyAction } from "@tedix/api-contract/utils/action-receipt";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import type { OrganizationApprovalRuntime } from "@tedix/db/queries/durable-sqlite/organization-approval-rpc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { workInteractionsContractRouter } from "./work-interactions";

const org = "00000000-0000-4000-8000-000000000001";
const work = "00000000-0000-4000-8000-000000000002";
const tedi = "00000000-0000-4000-8000-000000000003";
const agent = "00000000-0000-4000-8000-000000000004";
const requesterTedi = "00000000-0000-4000-8000-000000000005";
const now = () => new Date().toISOString();
const bounded = {
	writeCapability: "write",
	riskTier: "bounded_write",
	blastRadius: "tenant",
};
const approveCard = (
	request: { id: string; version: number },
	body = "Approve",
) => ({
	requestId: request.id,
	expectedRequestVersion: request.version,
	responseKind: "answer" as const,
	body,
	resolvesRequest: true,
	metadata: { cardAction: "approve", decisionChoice: "approve" },
});
const approve = (id: string, resolution = "An internal edit") => ({
	id,
	status: "approved" as const,
	resolution,
});
type ClaimInput = Parameters<typeof claimDelegatedApproval>[1];
const claimCard = (
	db: Parameters<typeof claimDelegatedApproval>[0],
	request: ClaimInput["request"],
	actor: ClaimInput["actor"],
	overrides: Partial<ClaimInput> = {},
) =>
	claimDelegatedApproval(db, {
		request,
		actor,
		expectedVersion: request.version,
		now: now(),
		cardAction: "approve",
		...overrides,
	});

function card() {
	return DecisionEnvelopeSchema.parse({
		version: 1,
		kind: "approval",
		classId: "work.review",
		proposal: "Record the reviewed boundary",
		whyNow: "The review is ready",
		recommendation: "Record it",
		reversibility: "two_way",
		protectedEffects: [],
		blastRadius: "One organization",
		confidence: 0.9,
		costOfWaiting: "The review stays open",
		reasoning: "The reviewed source supports this choice",
		options: [
			{
				id: "approve",
				label: "Record review",
				intent: "approve",
				consequence: "Records the review",
				cost: "None",
				effect: {
					kind: "record_adr",
					workItemId: work,
					commitSha: "a".repeat(40),
				},
			},
			{
				id: "reject",
				label: "Leave it",
				intent: "reject",
				consequence: "Records no review",
				cost: "Review remains open",
			},
		],
	});
}

const ask = (
	db: Parameters<typeof createWorkInteraction>[0],
	fields: Partial<Parameters<typeof createWorkInteraction>[1]> = {},
) =>
	createWorkInteraction(db, {
		id: crypto.randomUUID(),
		orgId: org,
		workItemId: work,
		kind: "question",
		subject: "Review boundary",
		prompt: "Record the reviewed boundary",
		creator: { type: "user", id: "requester" },
		targetType: "user",
		targetId: "owner",
		now: now(),
		...fields,
	});

async function fixture(
	enabled = true,
	pilot?: OrganizationApprovalRuntime["organizationTediApprovalPayloads"],
) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const sql = (query: string) => sqlite.prepare(query);
	sql(
		"INSERT INTO organizations (id,name,slug,metadata) VALUES (?,'Acme','acme',?)",
	).run(
		org,
		JSON.stringify({
			delegatedApprovals: { enabled, leadAgents: { owner: agent } },
		}),
	);
	const member = (userId: string, role: string, name: string | null = null) =>
		sql(
			"INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,name,role,status) VALUES (?1||'-member',?2,?1,?1||'-sub',?1||'@acme.test',?3,?4,'active')",
		).run(userId, org, name, role);
	member("owner", "owner");
	member("requester", "member");
	sql(
		"INSERT INTO tedis (id,organization_id,name,slug,owner_user_id,status) VALUES (?1,?3,'Acme lead','lead','owner','active'),(?2,?3,'Requester','requester','owner','active')",
	).run(tedi, requesterTedi, org);
	sql(
		"INSERT INTO external_agent_principals (id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES (?,?,'lead-agent','Lead agent','owner_user','owner','user','owner')",
	).run(agent, org);
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
	await createWorkItem(db, {
		id: work,
		orgId: org,
		title: "Review boundary",
		accountableOwnerType: "user",
		accountableOwnerId: "owner",
		createdAt: now(),
	});
	const base = {
		db,
		env: {
			DB: facade,
			ENVIRONMENT: "test",
			...(pilot
				? {
						ORGANIZATION_INTERACTION_PILOT: org,
						WORKSPACE_RUNTIME: { organizationTediApprovalPayloads: pilot },
					}
				: {}),
		},
		organizationId: org,
		headers: new Headers(),
		url: new URL("https://api.acme.test/rpc"),
	} as BaseContext;
	const asUser = (
		userId: string,
		userRole: BaseContext["userRole"] = "owner",
		extra: Partial<BaseContext> = {},
	) =>
		({
			...base,
			authType: "user",
			userId,
			userRole,
			user: { sub: `${userId}-sub` },
			...extra,
		}) as BaseContext;
	const person = (
		userId: string,
		userRole: BaseContext["userRole"] = "owner",
	) =>
		createRouterClient(workInteractionsContractRouter, {
			context: asUser(userId, userRole),
		});
	const owner = person("owner");
	const tediScopes = [
		"mcp:messaging.read",
		"mcp:messaging.write",
		"mcp:work.write",
		"mcp:memory.admin",
	];
	const delegateContext = {
		...base,
		authType: "service-binding",
		serviceBindingPrincipal: "mcp-edge",
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Tedi-Id": tedi,
			"X-Tedix-Tedi-Scopes": tediScopes.join(" "),
		}),
		tediId: tedi,
		tediScopes,
	} as BaseContext;
	const delegate = createRouterClient(workInteractionsContractRouter, {
		context: delegateContext,
	});
	const runtime = createRouterClient(tediApprovalsContractRouter, {
		context: delegateContext,
	});
	const request = await ask(db, { metadata: { decisionDeck: card() } });
	const approval = async (
		tediId: string,
		actionType: string,
		payload: Parameters<typeof createApprovalRequest>[1]["payload"],
	) => {
		const id = crypto.randomUUID();
		await createApprovalRequest(db, {
			id,
			orgId: org,
			tediId,
			actionType,
			description: "Update the internal record",
			payload,
			createdAt: now(),
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
		return id;
	};
	const toolApproval = (
		declaredClass: Record<string, string> = bounded,
		args = {},
	) =>
		approval(requesterTedi, "home.tool_write", {
			kind: "home_tool_write",
			appSlug: "acme",
			toolName: "edit_record",
			args,
			organizationId: org,
			homeRunId: crypto.randomUUID(),
			conversationId: crypto.randomUUID(),
			initiatedByUserId: "owner-sub",
			declaredClass,
		});
	const approvalStatus = (id: string) =>
		sql("SELECT status FROM tedi_approval_requests WHERE id=?").get(id)?.status;
	const denyAudit = (action: string) =>
		sqlite.exec(
			`CREATE TRIGGER deny_audit BEFORE INSERT ON audit_events WHEN NEW.action='${action}' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END`,
		);
	const auditActors = (action: string, resourceId: string) =>
		sql(
			"SELECT actor_id FROM audit_events WHERE action=? AND resource_id=?",
		).all(action, resourceId);
	const commentCount = () =>
		sql(
			"SELECT count(*) AS n FROM work_item_comments WHERE work_item_id=?",
		).get(work)?.n;
	const decided = async () =>
		(await owner.listDecidedForYou({ limit: 25 })).data;
	return {
		decided,
		sqlite,
		sql,
		db,
		request,
		owner,
		delegate,
		runtime,
		approval,
		toolApproval,
		approvalStatus,
		denyAudit,
		auditActors,
		commentCount,
		member,
		base,
		asUser,
		person,
	};
}

async function stewardedQuestion(
	db: Awaited<ReturnType<typeof fixture>>["db"],
	creator: { type: "tedi" | "user"; id: string },
) {
	const workItemId = crypto.randomUUID();
	await createWorkItem(db, {
		id: workItemId,
		orgId: org,
		title: "Choose a first owner",
		stewardType: "tedi",
		stewardId: tedi,
		createdAt: now(),
	});
	const request = await ask(db, {
		workItemId,
		kind: "coordination",
		subject: "Choose an owner",
		prompt: "Who should own this?",
		creator,
		targetType: "tedi",
		targetId: tedi,
	});
	const args = {
		requestId: request.id,
		expectedRequestVersion: request.version,
	};
	return { workItemId, request, args };
}

describe("standing approval delegation", () => {
	it("verifies delivery as the former steward without reading the recipient's history", async () => {
		const { db, delegate, person } = await fixture();
		const { workItemId, request, args } = await stewardedQuestion(db, {
			type: "tedi",
			id: requesterTedi,
		});
		const result = await delegate.routeOwnershipRequest(args);
		const receipt = await verifyAction({
			operation: "route_work_ownership_request",
			args,
			result,
			actor: tedi,
			origin: "https://os.example.test",
			read: async (tool, params) => {
				expect(tool).toBe("get_work_ownership_delivery");
				expect(params).toEqual({ requestId: request.id });
				return delegate.readOwnershipDelivery({ requestId: request.id });
			},
		});
		expect(receipt).toMatchObject({
			verified: true,
			url: `https://os.example.test/work/items/${workItemId}`,
		});
		await expect(delegate.get({ requestId: request.id })).rejects.toThrow();
		const unrelated = person("requester", "member");
		await expect(
			unrelated.readOwnershipDelivery({ requestId: request.id }),
		).rejects.toThrow("Ownership delivery receipt not found");
		expect(await delegate.routeOwnershipRequest(args)).toEqual(result);
	});

	it("returns NOT_FOUND when the recipient matches an incomplete ownership receipt", async () => {
		const { db, owner } = await fixture();
		const request = await ask(db, {
			kind: "coordination",
			metadata: { ownershipRoute: { recipientId: "owner" } },
		});

		await expect(
			owner.readOwnershipDelivery({ requestId: request.id }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Ownership delivery receipt not found",
		});
	});

	it("routes a new engineering question to the lead without enabling approval delegation", async () => {
		const { sql, delegate } = await fixture(false);
		sql("UPDATE work_items SET work_kind='coding' WHERE id=?").run(work);
		const result = await delegate.create({
			workItemId: work,
			kind: "question",
			subject: "Can we re-kind this Work?",
			prompt: "This is a status-only check with no source changes.",
			requestedFrom: { type: "user", id: "owner" },
			reason: "Confirm the engineering next step.",
		});
		expect(result).toMatchObject({
			requestedFromType: "external_agent",
			requestedFromId: agent,
		});
	});

	it("delivers an ownerless proposal to the admin selected by the requester", async () => {
		const { db, owner, member, person } = await fixture(false);
		member("admin", "admin", "Avery Admin");
		const creator = person("requester", "member");
		const { workItemId, request, args } = await stewardedQuestion(db, {
			type: "user",
			id: "requester",
		});
		const recipients = async () =>
			(await creator.get({ requestId: request.id })).ownershipRecipients;
		expect(await recipients()).toEqual([
			{ id: "owner", label: "owner@acme.test" },
			{ id: "admin", label: "Avery Admin" },
		]);
		await expect(
			creator.routeOwnershipRequest({ ...args, recipientId: "requester" }),
		).rejects.toThrow("Choose an active organization owner or admin");
		const send = { ...args, recipientId: "admin" };
		const sent = await creator.routeOwnershipRequest(send);
		expect(await creator.routeOwnershipRequest(send)).toEqual(sent);
		await expect(
			creator.routeOwnershipRequest({ ...args, recipientId: "owner" }),
		).rejects.toThrow("already sent");
		expect(await recipients()).toBeUndefined();
		const inbox = await person("admin", "admin").listInbox({
			workItemId,
			states: ["open"],
		});
		expect(inbox.data.map((row) => row.request)).toMatchObject([
			{ id: request.id, requestedFromType: "user", requestedFromId: "admin" },
		]);
		expect(
			(await owner.listInbox({ workItemId, states: ["open"] })).data,
		).toEqual([]);
	});

	it.each([false, undefined])(
		"preserves legacy runtime machine deciders when delegation is %s",
		async (enabled) => {
			const { base, sql, approval, asUser } = await fixture(false);
			if (enabled === undefined)
				sql("UPDATE organizations SET metadata='{}' WHERE id=?").run(org);
			const identities = [
				asUser("owner", "owner", { externalAgentPrincipalId: agent }),
				asUser("owner", "owner", { ownerHostSessionId: "host-session" }),
				{
					...base,
					authType: "service-binding",
					headers: new Headers({ "X-Service-Binding": "true" }),
					tediId: tedi,
					tediScopes: ["mcp:memory.admin"],
				} as BaseContext,
			];
			for (const identity of identities) {
				const client = createRouterClient(tediApprovalsContractRouter, {
					context: identity,
				});
				const id = await approval(requesterTedi, "tool_execution", {});
				const result = await client.resolve({ id, status: "approved" });
				expect(result).toMatchObject({
					status: "approved",
					resolvedBy:
						identity.authType === "user" ? "owner-sub" : "service-binding",
				});
				expect(result.payload.delegatedApproval).toBeUndefined();
				const self = await approval(tedi, "tool_execution", {});
				if (identity.tediId)
					await expect(
						client.resolve({ id: self, status: "approved" }),
					).rejects.toThrow("A tedi cannot decide its own approval request");
			}
		},
	);

	it.each(["tedi", "external_agent"] as const)(
		"the database refuses retargeting a card to its %s creator",
		async (type) => {
			const { sql } = await fixture();
			const id = type === "tedi" ? tedi : agent;
			if (type === "external_agent")
				sql(
					"INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES ('session',?,?,'external-key','test','1','test','test','1','explicit',?,?)",
				).run(org, agent, now(), now());
			const requestId = crypto.randomUUID();
			const deck = JSON.stringify({ decisionDeck: card() });
			sql(
				"INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,creator_session_id,creator_external_session_key,target_type,target_id,created_at,metadata) VALUES (?,?,?,'question','Self review','Review',?,?,'session','external-key','user','owner',?,?)",
			).run(requestId, org, work, type, id, now(), deck);
			const receipt = {
				ownerId: "owner",
				actorType: type,
				actorId: id,
				actorName: "Lead",
				reason: "Review",
			};
			expect(() =>
				sql(
					"UPDATE work_interactions SET target_type=?,target_id=?,version=version+1,metadata=json_set(metadata,'$.delegatedApproval',json(?)) WHERE id=?",
				).run(type, id, JSON.stringify(receipt), requestId),
			).toThrow("The card creator cannot be its delegate");
			expect(
				sql(
					"SELECT target_type,target_id,version FROM work_interactions WHERE id=?",
				).get(requestId),
			).toMatchObject({ target_type: "user", target_id: "owner", version: 1 });
		},
	);

	it.each(["delegate", "delegateToSteward"] as const)(
		"allows a question hand-back via %s without delegated approval when disabled",
		async (via) => {
			const { sql, db, owner } = await fixture(false);
			sql(
				"UPDATE organizations SET metadata=json_set(metadata,'$.workStewardship',json(?)) WHERE id=?",
			).run(JSON.stringify({ enabled: true, defaultTediId: tedi }), org);
			const request = await ask(db, {
				subject: "Choose the next step",
				prompt: "How should we continue?",
				creator: { type: "tedi", id: tedi },
			});
			const input = {
				requestId: request.id,
				expectedRequestVersion: request.version,
			};
			if (via === "delegate") await owner.delegate({ ...input, tediId: tedi });
			else
				await owner.delegateToSteward({
					...input,
					reason: "Choose the next step",
				});
			const stored = await getWorkInteraction(db, {
				orgId: org,
				interactionId: request.id,
			});
			expect(stored).toMatchObject({
				targetType: "tedi",
				targetId: tedi,
				status: "open",
				version: request.version + 1,
			});
			expect(stored?.metadata.delegatedApproval).toBeUndefined();
		},
	);

	it("does not treat a browser agent on a human credential as the human approver", async () => {
		const { toolApproval, asUser } = await fixture();
		const id = await toolApproval();
		const browser = createRouterClient(tediApprovalsContractRouter, {
			context: asUser("owner", "owner", {
				browserAgentSeat: {
					userId: "owner",
					memberId: "seat",
					displayName: "Agent",
					representedUserId: "owner",
					representedUserName: "Owner",
				},
			}),
		});
		await expect(browser.resolve(approve(id))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("uses the live human owner membership and batches policy changes with their audit", async () => {
		const { sql, sqlite, denyAudit, asUser } = await fixture(false);
		const { organizationsContractRouter } = await import("./organizations");
		const client = createRouterClient(organizationsContractRouter, {
			context: asUser("owner"),
		});
		const update = {
			organizationId: org,
			metadata: {
				delegatedApprovals: { enabled: true, leadAgents: { owner: agent } },
			},
		};
		const setRole = (role: string) =>
			sql("UPDATE organization_members SET role=? WHERE user_id='owner'").run(
				role,
			);
		setRole("admin");
		await expect(client.update(update)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		setRole("owner");
		denyAudit("organization.delegated_approvals_changed");
		await expect(client.update(update)).rejects.toThrow();
		const metadata = sql("SELECT metadata FROM organizations WHERE id=?").get(
			org,
		)?.metadata;
		expect(JSON.parse(String(metadata)).delegatedApprovals.enabled).toBe(false);
		sqlite.exec("DROP TRIGGER deny_audit");
		await client.update(update);
		expect(
			sql(
				"SELECT actor_type FROM audit_events WHERE action='organization.delegated_approvals_changed' AND resource_id=?",
			).all(org),
		).toEqual([{ actor_type: "user" }]);
	});

	it("rejects the requester in every session and the requesting user's credential", async () => {
		const { db, request } = await fixture();
		const claim = (
			creatorType: "tedi" | "external_agent" | "user",
			creatorId: string,
			actor: Parameters<typeof claimDelegatedApproval>[1]["actor"],
		) => claimCard(db, { ...request, creatorType, creatorId }, actor);
		expect(await claim("tedi", tedi, { type: "tedi", id: tedi })).toBeNull();
		for (const sessionId of ["first-session", "second-session"]) {
			const actor = { type: "external_agent" as const, id: agent, sessionId };
			expect(await claim("external_agent", agent, actor)).toBeNull();
			expect(await claim("user", "owner", actor)).toBeNull();
		}
		const lead = { type: "external_agent" as const, id: agent };
		for (const [actor, requester] of [
			[lead, { type: "user", id: "owner" }],
			[{ type: "user", id: "owner-sub" }, lead],
		] as const)
			expect(await independentApprovalActor(db, org, actor, requester)).toBe(
				false,
			);
	});

	it("refuses the runtime requester even when it is the owner's own tedi", async () => {
		const { sql, runtime, toolApproval, approvalStatus } = await fixture();
		const id = await toolApproval();
		sql("UPDATE tedi_approval_requests SET tedi_id=? WHERE id=?").run(tedi, id);
		await expect(runtime.resolve(approve(id))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(approvalStatus(id)).toBe("pending");
	});

	it("executes as the own tedi, lists who/what/why for the owner and reopens without replay", async () => {
		const { sql, request, owner, delegate, ...f } = await fixture();
		const reason =
			"Record the review because the source supports the boundary.";
		await delegate.respond(approveCard(request, reason));
		expect(
			sql(
				"SELECT actor_id,actor_type FROM audit_events WHERE action='work_interaction.delegated_decision' AND resource_id=?",
			).all(request.id),
		).toEqual([{ actor_id: tedi, actor_type: "tedi" }]);
		expect(await f.decided()).toMatchObject([
			{
				requestId: request.id,
				subject: "Review boundary",
				decision: "approve",
				receipt: {
					actorType: "tedi",
					actorId: tedi,
					actorName: "Acme lead",
					ownerId: "owner",
					reason,
				},
			},
		]);
		const undo = { requestId: request.id, undo: true };
		const review = await owner.reopenDelegatedApproval(undo);
		expect(review).toMatchObject({
			state: "open",
			requestedFromType: "user",
			requestedFromId: "owner",
		});
		expect(review.metadata.decisionDeck).toBeUndefined();
		expect(review.prompt).toContain(
			"Reopening does not undo or repeat the earlier action, or change the resolved card.",
		);
		expect((await f.decided())[0]?.undoneAt).toEqual(expect.any(String));
		expect(f.auditActors("delegated_approval.undone", request.id)).toEqual([
			{ actor_id: "owner" },
		]);
		expect((await owner.reopenDelegatedApproval(undo)).id).toBe(review.id);
		expect(f.commentCount()).toBe(1);

		await owner.respond({
			requestId: review.id,
			expectedRequestVersion: review.version,
			responseKind: "answer",
			body: "Keep the original decision.",
			resolvesRequest: true,
		});
		await expect(owner.reopenDelegatedApproval(undo)).resolves.toMatchObject({
			id: review.id,
			state: "resolved",
		});
		expect(
			sql(
				"SELECT id FROM work_interactions WHERE subject = 'Review: Review boundary'",
			).all(),
		).toEqual([{ id: review.id }]);
		await expect(delegate.reopenDelegatedApproval(undo)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			owner.reopenDelegatedApproval({
				requestId: crypto.randomUUID(),
				undo: true,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("allows only the designated lead and rejects stale claims, another owner and another organization", async () => {
		const { sql, db, request } = await fixture();
		const claim = (overrides = {}) =>
			claimCard(db, request, { type: "external_agent", id: agent }, overrides);
		const memberStatus = sql(
			"UPDATE organization_members SET status=? WHERE user_id='owner'",
		);
		const tediOwner = sql("UPDATE tedis SET owner_user_id=? WHERE id=?");
		const agentOrg = sql(
			"UPDATE external_agent_principals SET organization_id=? WHERE id=?",
		);
		expect(await claim({ expectedVersion: 999 })).toBeNull();
		memberStatus.run("suspended");
		expect(await claim()).toBeNull();
		memberStatus.run("active");
		tediOwner.run("another-owner", tedi);
		expect(await claim({ actor: { type: "tedi", id: tedi } })).toBeNull();
		tediOwner.run("owner", tedi);
		expect(await claim({ actor: { type: "tedi", id: agent } })).toBeNull();
		agentOrg.run("elsewhere", agent);
		expect(await claim()).toBeNull();
		agentOrg.run(org, agent);
		expect((await claim())?.request).toMatchObject({
			targetType: "external_agent",
			targetId: agent,
			version: request.version + 1,
		});
	});

	it("leaves the default-off organization and disabled policy owner-only", async () => {
		const { sql, db, request, delegate } = await fixture(false);
		await expect(delegate.respond(approveCard(request))).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Only the addressed person can execute a decision card",
		});
		sql("UPDATE organizations SET metadata='{}' WHERE id=?").run(org);
		expect(await claimCard(db, request, { type: "tedi", id: tedi })).toBeNull();
		expect(
			(await getWorkInteraction(db, { orgId: org, interactionId: request.id }))
				?.targetType,
		).toBe("user");
	});

	it("keeps the approved pilot proposal and owner evidence exact through revocation and replay", async () => {
		const pilot = vi.fn<
			OrganizationApprovalRuntime["organizationTediApprovalPayloads"]
		>(async (_orgId, proposals) => proposals);
		const f = await fixture(true, pilot);
		const { owner, runtime, sql, db, delegate, decided } = f;
		const args = { description: "Exact requested edit", values: ["x", "y"] };
		const id = await f.toolApproval(bounded, args);
		const decision = approve(id, "The edit stays inside the organization.");
		await runtime.resolve(decision);
		expect(pilot).toHaveBeenCalledExactlyOnceWith(org, [
			{ id, payload: expect.objectContaining({ args, organizationId: org }) },
		]);
		const list = await decided();
		expect(list).toEqual([
			expect.objectContaining({
				source: "runtime",
				requestId: id,
				decision: "approved",
				receipt: expect.objectContaining({ actorId: tedi, ownerId: "owner" }),
			}),
		]);
		const undo = { requestId: id, source: "runtime" as const, undo: true };
		const review = await owner.reopenDelegatedApproval(undo);
		expect(review.state).toBe("open");
		await expect(runtime.resolve(decision)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(pilot).toHaveBeenCalledTimes(1);
		expect(f.approvalStatus(id)).toBe("cancelled");
		expect(
			await consumeHomeToolApprovalCall(db, {
				id,
				organizationId: org,
				slot: `tenant_${"a".repeat(64)}`,
				now: now(),
			}),
		).toBe(false);
		const [revoked] = await decided();
		expect(revoked).toEqual({ ...list[0], undoneAt: expect.any(String) });
		await expect(owner.reopenDelegatedApproval(undo)).resolves.toEqual(review);
		// Revocations made before the pilot can recover the choice from the audit.
		sql(
			"UPDATE tedi_approval_requests SET payload=json_remove(payload,'$.delegatedDecisionStatus') WHERE id=?",
		).run(id);
		expect(await decided()).toEqual([revoked]);
		expect(f.auditActors("approval_request.delegated_decision", id)).toEqual([
			{ actor_id: tedi },
		]);
		expect(f.auditActors("delegated_approval.undone", id)).toEqual([
			{ actor_id: "owner" },
		]);
		await expect(
			delegate.listDecidedForYou({ limit: 25 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(delegate.reopenDelegatedApproval(undo)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("refuses a decision when the shared proposal changes after the pilot read", async () => {
		const pilot =
			vi.fn<OrganizationApprovalRuntime["organizationTediApprovalPayloads"]>();
		const { runtime, toolApproval, sql, approvalStatus } = await fixture(
			true,
			pilot,
		);
		const id = await toolApproval();
		pilot.mockImplementation(async (_orgId, proposals) => {
			sql(
				"UPDATE tedi_approval_requests SET payload=json_set(payload,'$.args.description','Changed') WHERE id=?",
			).run(id);
			return proposals;
		});
		await expect(
			runtime.resolve(approve(id, "Apply the proposed edit")),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(approvalStatus(id)).toBe("pending");
	});

	it("rolls back a delegated decision if its audit cannot be written", async () => {
		const { runtime, toolApproval, approvalStatus, denyAudit } =
			await fixture();
		const id = await toolApproval();
		denyAudit("approval_request.delegated_decision");
		await expect(runtime.resolve(approve(id))).rejects.toThrow();
		expect(approvalStatus(id)).toBe("pending");
	});

	it("writes the card decision audit before executing its effect", async () => {
		const { sql, delegate, request, denyAudit, commentCount } = await fixture();
		denyAudit("work_interaction.delegated_decision_started");
		await expect(
			delegate.respond(approveCard(request, "Record review")),
		).rejects.toThrow();
		expect(commentCount()).toBe(0);
		expect(
			sql("SELECT status FROM work_interactions WHERE id=?").get(request.id)
				?.status,
		).toBe("open");
	});

	it.each([
		["irreversible", "write", "high_impact_write", "tenant"],
		["publication", "write", "external_side_effect", "external_system"],
		["another organization", "write", "bounded_write", "multi_tenant"],
		["sign in", "write", "high_impact_write", "single_resource"],
		["delete", "destructive", "high_impact_write", "single_resource"],
	] as const)(
		"refuses runtime %s before recording a delegated decision",
		async (_label, writeCapability, riskTier, blastRadius) => {
			const { decided, runtime, toolApproval } = await fixture();
			const id = await toolApproval({ writeCapability, riskTier, blastRadius });
			await expect(
				runtime.resolve(approve(id, "Harmless update")),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(await decided()).toHaveLength(0);
		},
	);

	it("rejects another organization hidden in nested arguments despite a tenant-bounded tool declaration", async () => {
		const { runtime, toolApproval } = await fixture();
		const id = await toolApproval(bounded, {
			first: {
				second: { third: { fourth: { organizationId: "other-organization" } } },
			},
		});
		await expect(
			runtime.resolve(approve(id, "Only an internal update")),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("routes a runner hold to the designated lead first without authorizing irreversible alternatives", async () => {
		const { owner } = await fixture();
		const request = await owner.create({
			workItemId: work,
			kind: "input",
			subject: "What should happen with this task?",
			prompt: "The runner stopped working.",
			reason: "The runner needs a decision on this task.",
			requestedFrom: { type: "user", id: "owner" },
			metadata: {
				source: "lane-dispatch-blocker",
				laneBlocker: {
					kind: "execution_hold",
					executor: "codex",
					workVersion: 1,
				},
			},
		});
		expect(request).toMatchObject({
			requestedFromType: "tedi",
			requestedFromId: tedi,
		});
		expect(
			delegatedCardAllowed({ ...request, workItemId: work }, "cancel"),
		).toBe(false);
	});

	it("uses the effect class, never an author's reversible claim or harmless title", () => {
		const request = {
			subject: "An ordinary update",
			prompt: "Harmless",
			workItemId: work,
			metadata: { decisionDeck: card() },
		};
		expect(delegatedCardAllowed(request, "approve")).toBe(true);
		for (const text of ["Send money and publish", "", "x".repeat(5000)]) {
			const decisionDeck = { ...card(), proposal: text, reasoning: text };
			decisionDeck.reversibility = "one_way";
			const authored = { ...request, subject: text, prompt: text };
			authored.metadata = { decisionDeck };
			expect(delegatedCardAllowed(authored, "approve")).toBe(true);
		}
		expect(
			delegatedClassAllowed({ actionClass: "always", declaredClass: bounded }),
		).toBe(false);
		request.metadata.decisionDeck.options[0]!.effect = {
			kind: "complete_work",
			workItemId: work,
		};
		expect(delegatedCardAllowed(request, "approve")).toBe(false);
	});
});

it.each(["lead", "own-tedi", "owner"] as const)(
	"picks the owner's verification delegate: %s",
	async (recipient) => {
		const { sql, db } = await fixture(false);
		sql("UPDATE tedis SET owner_user_id='requester' WHERE id=?").run(
			requesterTedi,
		);
		if (recipient !== "lead")
			sql(
				"UPDATE external_agent_principals SET status='revoked' WHERE id=?",
			).run(agent);
		if (recipient === "owner")
			sql("UPDATE tedis SET status='inactive' WHERE id=?").run(tedi);
		const expected = {
			lead: { type: "external_agent", id: agent },
			"own-tedi": { type: "tedi", id: tedi },
			owner: null,
		}[recipient];
		expect(await preferredVerificationDelegate(db, org, "owner")).toEqual(
			expected,
		);
	},
);

const runner = "00000000-0000-4000-8000-000000000006";

describe("standing delegation of an agent's exact gateway call", () => {
	afterEach(() => setOwnerToolExecutorForTest(null));

	async function agentCallFixture(enabled = true) {
		const f = await fixture(enabled);
		f.sql(
			"INSERT INTO external_agent_principals (id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES (?,?,'runner','Runner','owner_user','requester','user','owner')",
		).run(runner, org);
		const executor = vi.fn(async () => ({
			ok: true as const,
			data: { id: "comment-1" },
		}));
		setOwnerToolExecutorForTest(executor);
		const call = (
			fields: Record<string, unknown> = {},
			target: Record<string, unknown> = {},
		) =>
			f.approval(requesterTedi, "mcp.tool_call", {
				kind: "mcp_tool_call",
				initiatedByUserId: "owner-sub",
				appSlug: "connect",
				toolId: "work__add_comment",
				target: {
					transport: "rpc",
					endpoint: "workItems/addComment",
					configHash: "config",
					dispatchHash: "dispatch",
					...target,
				},
				args: { workItemId: work, body: "Progress" },
				fingerprint: "fingerprint",
				requestingAgent: {
					principalId: runner,
					sessionId: crypto.randomUUID(),
					clientRecordId: "client",
				},
				requestingAttemptId: crypto.randomUUID(),
				requestingWorkVersion: 1,
				approverUserId: "owner-sub",
				workItemId: work,
				declaredClass: bounded,
				...fields,
			});
		const stored = (id: string, path: string) =>
			f
				.sql(
					`SELECT json_extract(payload,'$.${path}') AS value FROM tedi_approval_requests WHERE id=?`,
				)
				.get(id)?.value;
		return { ...f, executor, call, stored };
	}

	it("lets the owner's own tedi decide a reversible internal call and runs it as the owner", async () => {
		const { runtime, call, executor, approvalStatus, stored } =
			await agentCallFixture();
		const id = await call();
		await runtime.resolve(
			approve(id, "A progress comment on the owner's Work"),
		);
		expect(approvalStatus(id)).toBe("approved");
		expect(stored(id, "delegatedApproval.actorId")).toBe(tedi);
		expect(stored(id, "delegatedApproval.ownerId")).toBe("owner");
		expect(stored(id, "execution.status")).toBe("executed");
		expect(executor).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				approvalRequestId: id,
				payload: expect.objectContaining({
					toolId: "work__add_comment",
					initiatedByUserId: "owner-sub",
				}),
			}),
		);
	});

	it("keeps missing delegation and protected calls with the owner and names the deciding rule", async () => {
		const off = await agentCallFixture(false);
		const unset = await off.call();
		await expect(off.runtime.resolve(approve(unset))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(off.approvalStatus(unset)).toBe("pending");

		const { runtime, call, executor, approvalStatus } =
			await agentCallFixture();
		const protectedCalls: Array<[string, string]> = [
			[
				"destructive",
				await call({
					declaredClass: { ...bounded, writeCapability: "destructive" },
				}),
			],
			[
				"declared_external_side_effect_external_system",
				await call({
					declaredClass: {
						writeCapability: "write",
						riskTier: "external_side_effect",
						blastRadius: "external_system",
					},
				}),
			],
			[
				"declared_high_impact_write_tenant",
				await call({
					declaredClass: { ...bounded, riskTier: "high_impact_write" },
				}),
			],
			["undeclared_class", await call({ declaredClass: undefined })],
			["external_connection", await call({}, { transport: "mcp" })],
			["privileged_role", await call({}, { requiredRole: "owner" })],
			[
				"identity",
				await call({}, { endpoint: "externalAgentIdentity/createPrincipal" }),
			],
			[
				"human_reserved_money",
				await call({ toolId: "billing__create_payment" }),
			],
			[
				"other_organization",
				await call({ args: { nested: { organizationId: "elsewhere" } } }),
			],
		];
		for (const [rule, id] of protectedCalls) {
			await expect(runtime.resolve(approve(id))).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining(`(rule ${rule},`),
			});
			expect(approvalStatus(id)).toBe("pending");
		}
		expect(executor).not.toHaveBeenCalled();
		const payload = (await getApprovalRequestById(off.db, unset))!.payload;
		const card = approvalDecision({
			actionType: "mcp.tool_call",
			review: { intent: "tool_write" },
			description: "Add a comment",
			payload: {
				...payload,
				delegationRule: ownerToolCallDelegationRule(
					{
						...payload,
						declaredClass: { ...bounded, writeCapability: "destructive" },
					},
					org,
				),
			},
		});
		expect(card.whyNow).toBe(
			"The call was stopped before it ran. The tool is declared destructive. (rule destructive, from tool declaration)",
		);
	});

	it("refuses self-review and rechecks changed authority before running", async () => {
		const { sql, db, base, call, executor, stored } = await agentCallFixture();
		const receipt = (
			actorType: "tedi" | "external_agent",
			actorId: string,
		) => ({
			ownerId: "owner",
			actorType,
			actorId,
			actorName: "Delegate",
			reason: "Routine internal update",
		});
		const decided = async (id: string, r: ReturnType<typeof receipt>) => {
			sql(
				"UPDATE tedi_approval_requests SET status='approved', resolved_by=?, payload=json_set(payload,'$.delegatedApproval',json(?)) WHERE id=?",
			).run(`${r.actorType}:${r.actorId}`, JSON.stringify(r), id);
			return (await getApprovalRequestById(db, id))!;
		};
		// The requesting agent named as the owner's lead still cannot decide its own call.
		sql("UPDATE organizations SET metadata=? WHERE id=?").run(
			JSON.stringify({
				delegatedApprovals: { enabled: true, leadAgents: { owner: runner } },
			}),
			org,
		);
		const own = await decided(await call(), receipt("external_agent", runner));
		expect(
			await runtimeApprovalDelegate(
				base,
				own,
				receipt("external_agent", runner),
			),
		).toBeNull();
		const byTedi = receipt("tedi", tedi);
		const valid = await decided(await call(), byTedi);
		expect(await runtimeApprovalDelegate(base, valid, byTedi)).toMatchObject({
			actorId: tedi,
			ownerId: "owner",
		});

		sql(
			"UPDATE tedi_approval_requests SET payload=json_set(payload,'$.declaredClass.riskTier','high_impact_write') WHERE id=?",
		).run(valid.id);
		expect(
			await runtimeApprovalDelegate(
				base,
				(await getApprovalRequestById(db, valid.id))!,
				byTedi,
			),
		).toBeNull();

		const revoked = await decided(await call(), byTedi);
		sql("UPDATE organizations SET metadata=? WHERE id=?").run(
			JSON.stringify({ delegatedApprovals: { enabled: false } }),
			org,
		);
		expect(
			await settleOwnerToolCallApproval(base, {
				approval: revoked,
				status: "approved",
			}),
		).toBe("failed");
		expect(stored(revoked.id, "execution.error")).toBe(
			"The standing delegation changed; ask the owner to review this call",
		);
		expect(executor).not.toHaveBeenCalled();
	});
});
