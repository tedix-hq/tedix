import { withSignIn } from "@tedix/db/test/sign-in-identity";
import { tediApprovalsContractRouter } from "./tedi-approvals";
import { consumeHomeToolApprovalCall } from "@tedix/db/queries/owner-tool-approvals/consumption";
import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { createRouterClient } from "@orpc/server";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import {
	independentApprovalActor,
	preferredVerificationDelegate,
} from "@tedix/db/queries/work-items/approval-actors";
import { claimDelegatedApproval } from "@tedix/db/queries/work-items/delegated-approvals";
import {
	markLeadQuestionsRead,
	returnUnreadLeadQuestions,
} from "@tedix/db/queries/work-items/unread-lead-questions";
import { claimWorkDue } from "@tedix/db/queries/work-due";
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
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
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

async function fixture(enabled = true) {
	const core = await migratedCoreFixture();
	const { db, engine } = core;
	const sql = (query: string, ...params: unknown[]) =>
		engine.query(query, params);
	const row = async (query: string, ...params: unknown[]) =>
		(await sql(query, ...params)).rows[0];
	await sql(
		"INSERT INTO organizations (id,name,slug,metadata) VALUES ($1,'Acme','acme',$2)",
		org,
		JSON.stringify({
			delegatedApprovals: { enabled, leadAgents: { owner: agent } },
		}),
	);
	const member = (userId: string, role: string, name: string | null = null) =>
		sql(
			`${withSignIn("$1", "($1::text||'-sub')")}
			INSERT INTO organization_members (id,organization_id,user_id,email,name,role,status) VALUES ($1::text||'-member',$2,$1,$1::text||'@acme.test',$3,$4,'active')`,
			userId,
			org,
			name,
			role,
		);
	await member("owner", "owner");
	await member("requester", "member");
	await sql(
		"INSERT INTO tedis (id,organization_id,name,slug,owner_user_id,status) VALUES ($1,$3,'Acme lead','lead','owner','active'),($2,$3,'Requester','requester','owner','active')",
		tedi,
		requesterTedi,
		org,
	);
	await sql(
		"INSERT INTO external_agent_principals (id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ($1,$2,'lead-agent','Lead agent','owner_user','owner','user','owner')",
		agent,
		org,
	);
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
			ENVIRONMENT: "test",
		},
		organizationId: org,
		headers: new Headers(),
		url: new URL("https://api.acme.test/rpc"),
	} as unknown as BaseContext;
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
	const approvalStatus = async (id: string) =>
		(await row("SELECT status FROM tedi_approval_requests WHERE id=$1", id))
			?.status;
	const denyAudit = (action: string) =>
		engine.exec(
			`CREATE FUNCTION deny_audit_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$; CREATE TRIGGER deny_audit BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.action='${action}') EXECUTE FUNCTION deny_audit_fn()`,
		);
	const allowAudit = () =>
		engine.exec(
			"DROP TRIGGER deny_audit ON audit_events; DROP FUNCTION deny_audit_fn()",
		);
	const auditActors = async (action: string, resourceId: string) =>
		(
			await sql(
				"SELECT actor_id FROM audit_events WHERE action=$1 AND resource_id=$2",
				action,
				resourceId,
			)
		).rows;
	const commentCount = async () =>
		(
			await row(
				"SELECT count(*)::int AS n FROM work_item_comments WHERE work_item_id=$1",
				work,
			)
		)?.n;
	const decided = async () =>
		(await owner.listDecidedForYou({ limit: 25 })).data;
	return {
		decided,
		engine,
		sql,
		row,
		db,
		request,
		owner,
		delegate,
		runtime,
		approval,
		toolApproval,
		approvalStatus,
		denyAudit,
		allowAudit,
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
		const { db, sql, delegate, owner } = await fixture(false);
		await sql("UPDATE work_items SET work_kind='coding' WHERE id=$1", work);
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
		expect((await owner.listInbox({ states: ["open"] })).data).toContainEqual(
			expect.objectContaining({
				request: expect.objectContaining({ id: result.id }),
				askedBy: expect.stringContaining("Routed to your lead agent"),
				canRespond: true,
			}),
		);
		const timer = () =>
			sql(
				"SELECT object_id FROM work_due WHERE kind='unread-lead-question' AND object_id=$1",
				result.id,
			);
		expect((await timer()).rows).toHaveLength(1);
		await markLeadQuestionsRead(db, org, agent, [result.id]);
		expect((await timer()).rows).toHaveLength(0);
	});

	it.each(["question", "handoff"] as const)(
		"returns an unread %s to its owner after an hour, keeping its ID and leaving it open",
		async (kind) => {
			const { db, owner } = await fixture(false);
			const request = await ask(db, {
				kind,
				targetType: "external_agent",
				targetId: agent,
				...(kind === "handoff"
					? {
							creator: { type: "system" as const, id: "tedix" },
							metadata: { source: "work-run-block" },
						}
					: { metadata: { leadQuestionOwner: "owner" } }),
				now: new Date(Date.now() - 3601000).toISOString(),
			});
			expect(
				(await owner.listInbox({ states: ["open"] })).data.map(
					(row) => row.request.id,
				),
			).toContain(request.id);
			await markLeadQuestionsRead(db, org, agent, [request.id]);
			const due = (
				await claimWorkDue(
					db,
					now(),
					new Date(Date.now() + 300000).toISOString(),
				)
			).filter((r) => r.kind === "unread-lead-question");
			expect(await returnUnreadLeadQuestions(db, due)).toBe(1);
			expect(await returnUnreadLeadQuestions(db, due)).toBe(0);
			expect(await owner.get({ requestId: request.id })).toMatchObject({
				effectiveState: "open",
				canRespond: true,
				request: {
					requestedFromType: "user",
					requestedFromId: "owner",
					version: request.version + 1,
					metadata: { returnedFromLead: agent },
				},
				responses: { data: [] },
			});
		},
	);

	it("leaves an unread request for a Check's evidence with the lead agent", async () => {
		const { db, owner } = await fixture(false);
		const request = await ask(db, {
			subject: "Verify a prerequisite for an independent Check",
			targetType: "external_agent",
			targetId: agent,
			creator: { type: "system", id: "tedix" },
			metadata: { source: "work-run-block" },
			now: new Date(Date.now() - 3601000).toISOString(),
		});
		const due = (
			await claimWorkDue(db, now(), new Date(Date.now() + 300000).toISOString())
		).filter((r) => r.kind === "unread-lead-question");
		expect(await returnUnreadLeadQuestions(db, due)).toBe(0);
		expect((await owner.get({ requestId: request.id })).request).toMatchObject({
			requestedFromType: "external_agent",
			requestedFromId: agent,
		});
	});

	it("delivers an ownerless proposal to the admin selected by the requester", async () => {
		const { db, owner, member, person } = await fixture(false);
		await member("admin", "admin", "Avery Admin");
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
		await creator.routeOwnershipRequest({ ...args, recipientId: "admin" });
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

	it("preserves legacy runtime machine deciders when delegation is off", async () => {
		const { base, approval, asUser } = await fixture(false);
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
	});

	it.each(["tedi", "external_agent"] as const)(
		"the database refuses retargeting a card to its %s creator",
		async (type) => {
			const { sql, row } = await fixture();
			const id = type === "tedi" ? tedi : agent;
			if (type === "external_agent")
				await sql(
					"INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES ('session',$1,$2,'external-key','test','1','test','test','1','explicit',$3,$4)",
					org,
					agent,
					now(),
					now(),
				);
			const requestId = crypto.randomUUID();
			const deck = JSON.stringify({ decisionDeck: card() });
			await sql(
				"INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,creator_session_id,creator_external_session_key,target_type,target_id,created_at,metadata) VALUES ($1,$2,$3,'question','Self review','Review',$4,$5,'session','external-key','user','owner',$6,$7)",
				requestId,
				org,
				work,
				type,
				id,
				now(),
				deck,
			);
			const receipt = {
				ownerId: "owner",
				actorType: type,
				actorId: id,
				actorName: "Lead",
				reason: "Review",
			};
			await expect(
				sql(
					"UPDATE work_interactions SET target_type=$1,target_id=$2,version=version+1,metadata=jsonb_set(metadata,'{delegatedApproval}',$3::jsonb) WHERE id=$4",
					type,
					id,
					JSON.stringify(receipt),
					requestId,
				),
			).rejects.toThrow("The card creator cannot be its delegate");
			expect(
				await row(
					"SELECT target_type,target_id,version FROM work_interactions WHERE id=$1",
					requestId,
				),
			).toMatchObject({ target_type: "user", target_id: "owner", version: 1 });
		},
	);

	it.each(["delegate", "delegateToSteward"] as const)(
		"allows a question hand-back via %s without delegated approval when disabled",
		async (via) => {
			const { sql, db, owner } = await fixture(false);
			await sql(
				"UPDATE organizations SET metadata=jsonb_set(metadata,'{workStewardship}',$1::jsonb) WHERE id=$2",
				JSON.stringify({ enabled: true, defaultTediId: tedi }),
				org,
			);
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
		const { sql, row, denyAudit, allowAudit, asUser, auditActors } =
			await fixture(false);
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
			sql(
				"UPDATE organization_members SET role=$1 WHERE user_id='owner'",
				role,
			);
		await setRole("admin");
		await expect(client.update(update)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await setRole("owner");
		await denyAudit("organization.delegated_approvals_changed");
		await expect(client.update(update)).rejects.toThrow();
		const metadata = (
			await row("SELECT metadata FROM organizations WHERE id=$1", org)
		)?.metadata as { delegatedApprovals: { enabled: boolean } };
		expect(metadata.delegatedApprovals.enabled).toBe(false);
		await allowAudit();
		await client.update(update);
		expect(
			await auditActors("organization.delegated_approvals_changed", org),
		).toEqual([{ actor_id: "owner" }]);
	});

	it("rejects the requester in every session and the requesting user's credential", async () => {
		const { db, request } = await fixture();
		const claim = (
			creatorType: "tedi" | "external_agent" | "user",
			creatorId: string,
			actor: Parameters<typeof claimDelegatedApproval>[1]["actor"],
		) => claimCard(db, { ...request, creatorType, creatorId }, actor);
		expect(await claim("tedi", tedi, { type: "tedi", id: tedi })).toBeNull();
		const session = {
			type: "external_agent" as const,
			id: agent,
			sessionId: "s",
		};
		expect(await claim("external_agent", agent, session)).toBeNull();
		expect(await claim("user", "owner", session)).toBeNull();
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
		await sql(
			"UPDATE tedi_approval_requests SET tedi_id=$1 WHERE id=$2",
			tedi,
			id,
		);
		await expect(runtime.resolve(approve(id))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await approvalStatus(id)).toBe("pending");
	});

	it("executes as the own tedi, lists who/what/why for the owner and reopens without replay", async () => {
		const { request, owner, delegate, ...f } = await fixture();
		const reason =
			"Record the review because the source supports the boundary.";
		await delegate.respond(approveCard(request, reason));
		expect(
			await f.auditActors("work_interaction.delegated_decision", request.id),
		).toEqual([{ actor_id: tedi }]);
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
		expect(
			await f.auditActors("delegated_approval.undone", request.id),
		).toEqual([{ actor_id: "owner" }]);
		expect((await owner.reopenDelegatedApproval(undo)).id).toBe(review.id);
		expect(await f.commentCount()).toBe(1);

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
		const { sql, engine, db, request } = await fixture();
		const claim = (overrides = {}) =>
			claimCard(db, request, { type: "external_agent", id: agent }, overrides);
		const memberStatus = (status: string) =>
			sql(
				"UPDATE organization_members SET status=$1 WHERE user_id='owner'",
				status,
			);
		const tediOwner = (ownerId: string, id: string) =>
			sql("UPDATE tedis SET owner_user_id=$1 WHERE id=$2", ownerId, id);
		// "elsewhere" is no organization row: move the principal with FKs off.
		const agentOrg = async (orgId: string, id: string) => {
			await engine.exec("SET session_replication_role = replica");
			try {
				await sql(
					"UPDATE external_agent_principals SET organization_id=$1 WHERE id=$2",
					orgId,
					id,
				);
			} finally {
				await engine.exec("SET session_replication_role = origin");
			}
		};
		expect(await claim({ expectedVersion: 999 })).toBeNull();
		await memberStatus("suspended");
		expect(await claim()).toBeNull();
		await memberStatus("active");
		await tediOwner("another-owner", tedi);
		expect(await claim({ actor: { type: "tedi", id: tedi } })).toBeNull();
		await tediOwner("owner", tedi);
		expect(await claim({ actor: { type: "tedi", id: agent } })).toBeNull();
		await agentOrg("elsewhere", agent);
		expect(await claim()).toBeNull();
		await agentOrg(org, agent);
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
		await sql("UPDATE organizations SET metadata='{}' WHERE id=$1", org);
		expect(await claimCard(db, request, { type: "tedi", id: tedi })).toBeNull();
		expect(
			(await getWorkInteraction(db, { orgId: org, interactionId: request.id }))
				?.targetType,
		).toBe("user");
	});

	it("keeps the approved proposal and owner evidence exact through revocation and replay", async () => {
		const f = await fixture();
		const { owner, runtime, sql, db, delegate, decided } = f;
		const args = { description: "Exact requested edit", values: ["x", "y"] };
		const id = await f.toolApproval(bounded, args);
		const decision = approve(id, "The edit stays inside the organization.");
		await runtime.resolve(decision);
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
		expect(await f.approvalStatus(id)).toBe("cancelled");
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
		// Older revocations can recover the choice from the audit.
		await sql(
			"UPDATE tedi_approval_requests SET payload=payload #- '{delegatedDecisionStatus}' WHERE id=$1",
			id,
		);
		expect(await decided()).toEqual([revoked]);
		expect(
			await f.auditActors("approval_request.delegated_decision", id),
		).toEqual([{ actor_id: tedi }]);
		expect(await f.auditActors("delegated_approval.undone", id)).toEqual([
			{ actor_id: "owner" },
		]);
		await expect(
			delegate.listDecidedForYou({ limit: 25 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(delegate.reopenDelegatedApproval(undo)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("refuses a decision when the proposal changes after it was read", async () => {
		const { db, toolApproval, sql, approvalStatus } = await fixture();
		const id = await toolApproval();
		const read = await getApprovalRequestById(db, id, org);
		await sql(
			"UPDATE tedi_approval_requests SET payload=jsonb_set(payload,'{args,description}','\"Changed\"') WHERE id=$1",
			id,
		);
		expect(
			await resolveApprovalRequest(db, id, {
				status: "approved",
				resolvedBy: "owner",
				expectedProposal: { orgId: org, payload: read!.payload },
			}),
		).toBeFalsy();
		expect(await approvalStatus(id)).toBe("pending");
	});

	it("rolls back a delegated decision if its audit cannot be written", async () => {
		const { runtime, toolApproval, approvalStatus, denyAudit } =
			await fixture();
		const id = await toolApproval();
		await denyAudit("approval_request.delegated_decision");
		await expect(runtime.resolve(approve(id))).rejects.toThrow();
		expect(await approvalStatus(id)).toBe("pending");
	});

	it("writes the card decision audit before executing its effect", async () => {
		const { row, delegate, request, denyAudit, commentCount } = await fixture();
		await denyAudit("work_interaction.delegated_decision_started");
		await expect(
			delegate.respond(approveCard(request, "Record review")),
		).rejects.toThrow();
		expect(await commentCount()).toBe(0);
		expect(
			(
				await row(
					"SELECT status FROM work_interactions WHERE id=$1",
					request.id,
				)
			)?.status,
		).toBe("open");
	});

	const deep = { a: { b: { c: { d: { organizationId: "elsewhere" } } } } };
	it.each([
		["irreversible", { ...bounded, riskTier: "high_impact_write" }],
		[
			"publication",
			{
				...bounded,
				riskTier: "external_side_effect",
				blastRadius: "external_system",
			},
		],
		["another organization", { ...bounded, blastRadius: "multi_tenant" }],
		["delete", { ...bounded, writeCapability: "destructive" }],
		["another organization in nested arguments", bounded, deep],
	] as const)(
		"refuses runtime %s before recording a delegated decision",
		async (_label, declaredClass, args = {}) => {
			const { decided, runtime, toolApproval } = await fixture();
			const id = await toolApproval(declaredClass, args);
			await expect(
				runtime.resolve(approve(id, "Harmless update")),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(await decided()).toHaveLength(0);
		},
	);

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
		const text = "Send money and publish";
		const decisionDeck = { ...card(), proposal: text, reasoning: text };
		decisionDeck.reversibility = "one_way";
		expect(
			delegatedCardAllowed(
				{ ...request, subject: text, prompt: text, metadata: { decisionDeck } },
				"approve",
			),
		).toBe(true);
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
		await sql(
			"UPDATE tedis SET owner_user_id='requester' WHERE id=$1",
			requesterTedi,
		);
		if (recipient !== "lead")
			await sql(
				"UPDATE external_agent_principals SET status='revoked' WHERE id=$1",
				agent,
			);
		if (recipient === "owner")
			await sql("UPDATE tedis SET status='inactive' WHERE id=$1", tedi);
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

	async function agentCallFixture() {
		const f = await fixture();
		await f.sql(
			"INSERT INTO external_agent_principals (id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ($1,$2,'runner','Runner','owner_user','requester','user','owner')",
			runner,
			org,
		);
		// Only accepted Work can have an agent's approval request.
		await f.sql(
			"UPDATE work_items SET disposition='accepted' WHERE id=$1",
			work,
		);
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
		const stored = async (id: string, path: string) =>
			(
				await f.row(
					"SELECT payload #>> $1::text[] AS value FROM tedi_approval_requests WHERE id=$2",
					path.split("."),
					id,
				)
			)?.value;
		return { ...f, executor, call, stored };
	}

	it("lets the owner's own tedi decide a reversible internal call and runs it as the owner", async () => {
		const { sql, runtime, call, executor, approvalStatus, stored } =
			await agentCallFixture();
		const id = await call();
		await runtime.resolve(
			approve(id, "A progress comment on the owner's Work"),
		);
		expect(await approvalStatus(id)).toBe("approved");
		expect(await stored(id, "delegatedApproval.actorId")).toBe(tedi);
		expect(await stored(id, "delegatedApproval.ownerId")).toBe("owner");
		expect(await stored(id, "execution.status")).toBe("executed");
		expect(executor).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				approvalRequestId: id,
				payload: expect.objectContaining({
					toolId: "work__add_comment",
					initiatedByUserId: "owner-sub",
				}),
			}),
		);

		const stale = await call();
		await sql("UPDATE work_items SET version=2 WHERE id=$1", work);
		await expect(runtime.resolve(approve(stale))).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("The Work changed after this request"),
		});
		expect(await approvalStatus(stale)).toBe("pending");
		expect(executor).toHaveBeenCalledOnce();
	});

	it("keeps missing delegation and protected calls with the owner and names the deciding rule", async () => {
		const { sql, db, runtime, call, executor, approvalStatus } =
			await agentCallFixture();
		const destructive = await call({
			declaredClass: { ...bounded, writeCapability: "destructive" },
		});
		const protectedCalls: Array<[string, string]> = [
			["destructive", destructive],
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
			expect(await approvalStatus(id)).toBe("pending");
		}
		const payload = (await getApprovalRequestById(db, destructive))!.payload;
		const card = approvalDecision({
			actionType: "mcp.tool_call",
			review: { intent: "tool_write" },
			description: "Add a comment",
			payload: {
				...payload,
				delegationRule: ownerToolCallDelegationRule(payload, org),
			},
		});
		expect(card.whyNow).toContain("(rule destructive, from tool declaration)");

		await sql("UPDATE organizations SET metadata='{}' WHERE id=$1", org);
		const unset = await call();
		await expect(runtime.resolve(approve(unset))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await approvalStatus(unset)).toBe("pending");
		expect(executor).not.toHaveBeenCalled();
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
			await sql(
				"UPDATE tedi_approval_requests SET status='approved', resolved_by=$1, payload=jsonb_set(payload,'{delegatedApproval}',$2::jsonb) WHERE id=$3",
				`${r.actorType}:${r.actorId}`,
				JSON.stringify(r),
				id,
			);
			return (await getApprovalRequestById(db, id))!;
		};
		// The requesting agent named as the owner's lead still cannot decide its own call.
		await sql(
			"UPDATE organizations SET metadata=$1 WHERE id=$2",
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

		await sql(
			"UPDATE tedi_approval_requests SET payload=jsonb_set(payload,'{declaredClass,riskTier}','\"high_impact_write\"') WHERE id=$1",
			valid.id,
		);
		expect(
			await runtimeApprovalDelegate(
				base,
				(await getApprovalRequestById(db, valid.id))!,
				byTedi,
			),
		).toBeNull();

		const revoked = await decided(await call(), byTedi);
		await sql(
			"UPDATE organizations SET metadata=$1 WHERE id=$2",
			JSON.stringify({ delegatedApprovals: { enabled: false } }),
			org,
		);
		expect(
			await settleOwnerToolCallApproval(base, {
				approval: revoked,
				status: "approved",
			}),
		).toBe("failed");
		expect(await stored(revoked.id, "execution.error")).toBe(
			"The standing delegation changed; ask the owner to review this call",
		);
		expect(executor).not.toHaveBeenCalled();
	});
});
