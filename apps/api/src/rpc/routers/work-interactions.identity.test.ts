import { readWorkspaceOrganization } from "./workspace-organization";
import { readWorkspaceDiagnostics } from "./workspace-diagnostics";
import { setAwayPeriod } from "@tedix/db/queries/work-items/away-cover";
import { withSignIn } from "@tedix/db/test/sign-in-identity";
import { createRouterClient } from "@orpc/server";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import { saveNewOutput } from "../../services/workspace-output-revisions";
import { guestChatResourceId } from "@tedix/api-contract/schemas/os-guest-chat";
import { createOsShareLink } from "@tedix/db/queries/os-shares";
import { createKnowledgeEntry } from "@tedix/db/queries/cognitive/knowledge-entries";
import { createMemoryEntity } from "@tedix/db/queries/memory-entities";
import { createOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { createProject } from "@tedix/db/queries/projects/crud";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { workspaceWorkInbox } from "./work-interactions-delegation";
import { workInteractionsContractRouter } from "./work-interactions";
import { addCommentProcedure } from "./work-items/lifecycle-marketing";

const ranking = vi.hoisted(() => ({ fail: false }));
vi.mock("@tedix/db/queries/work-items/deck-sweep", async (importOriginal) => {
	const original =
		await importOriginal<
			typeof import("@tedix/db/queries/work-items/deck-sweep")
		>();
	const unavailable =
		<A extends unknown[], R>(read: (...args: A) => Promise<R>) =>
		(...args: A) =>
			ranking.fail
				? Promise.reject(new Error("D1_ERROR: ranking read failed"))
				: read(...args);
	return {
		...original,
		listDeckSourceObjectives: unavailable(original.listDeckSourceObjectives),
		listDeckSourceObjectivesAndWorkFacts: unavailable(
			original.listDeckSourceObjectivesAndWorkFacts,
		),
	};
});

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_ORG_ID = "00000000-0000-4000-8000-000000000010";
const WORK_ITEM_ID = "00000000-0000-4000-8000-000000000002";

async function fixture(publish?: (request: Request) => Promise<Response>) {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG_ID, OTHER_ORG_ID);
	await core.engine.query(
		"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES ($1,$2,$3,$4,'test')",
		[WORK_ITEM_ID, ORG_ID, "Targeted interaction", "2026-08-21T00:00:00.000Z"],
	);
	for (const [name, org, role] of [
		["owner", ORG_ID, "owner"],
		["target", ORG_ID, "admin"],
		["other", ORG_ID, "member"],
		["foreign", OTHER_ORG_ID, "member"],
	])
		await core.engine.query(
			`${withSignIn("$3", "$4")}
			INSERT INTO organization_members
				(id,organization_id,user_id,email,role,status)
				VALUES ($1,$2,$3,$5,$6,'active')`,
			[
				`membership-${name}`,
				org,
				`${name}-id`,
				`${name}-sub`,
				`${name}@tedix.test`,
				role,
			],
		);
	const context = {
		db: core.db,
		env: { ENVIRONMENT: "test" },
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/work-interactions"),
	};
	const serviceClient = (headers: Record<string, string>) =>
		createRouterClient(workInteractionsContractRouter, {
			context: {
				...context,
				serviceBindingPrincipal: "mcp-edge",
				headers: new Headers({ "X-Service-Binding": "true", ...headers }),
			} as BaseContext,
		});
	const userContext = (
		name: string,
		role: "owner" | "admin" | "member",
		organizationId = ORG_ID,
	): BaseContext =>
		({
			...context,
			authType: "user",
			env: {
				...context.env,
				...(publish ? { MCP_SERVICE: { fetch: publish } } : {}),
			} as CloudflareEnv,
			headers: new Headers(),
			organizationId,
			userId: `${name}-id`,
			userRole: role,
			user: {
				aud: "test",
				dct: "tenant-1",
				exp: 2,
				iat: 1,
				iss: "https://auth.tedix.test",
				permissions: [],
				roles: [],
				sub: `${name}-sub`,
			},
		}) as BaseContext;
	const clientFor = (...args: Parameters<typeof userContext>) =>
		createRouterClient(workInteractionsContractRouter, {
			context: userContext(...args),
		});
	return {
		core,
		context,
		serviceClient,
		kernel: (approver?: string) =>
			serviceClient({
				"X-Tedix-Acting-User": "owner-sub",
				"X-Tedix-Tedi-Scopes": "mcp:messaging.write",
				...(approver ? { "X-Tedix-Approved-Tool-User": approver } : {}),
			}),
		owner: clientFor("owner", "owner"),
		target: clientFor("target", "admin"),
		other: clientFor("other", "member"),
		crossTenant: clientFor("foreign", "member", OTHER_ORG_ID),
		addCommentAs: (name: string, role: "owner" | "member") =>
			createRouterClient(
				{ addComment: addCommentProcedure },
				{
					context: userContext(name, role),
				},
			).addComment,
	};
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Client = Fixture["owner"];

function ask(
	from: Client,
	overrides: Partial<Parameters<Client["create"]>[0]> = {},
) {
	return from.create({
		workItemId: WORK_ITEM_ID,
		kind: "question",
		reason: "Only the asked person can decide this.",
		subject: "Need an exact answer",
		prompt: "Review the admission evidence.",
		requestedFrom: { type: "user", id: "target-id" },
		...overrides,
	});
}

const answer = (
	request: { id: string; version: number },
	body = "Yes: Delete",
) => ({
	requestId: request.id,
	expectedRequestVersion: request.version,
	responseKind: "answer" as const,
	body,
	resolvesRequest: true,
});

const workSource = {
	decisionSources: [
		{ kind: "work" as const, id: WORK_ITEM_ID, version: 1, commentCount: 0 },
	],
};

const deletionCard = {
	subject: "Delete the paused copy?",
	prompt: "Delete before it resumes?",
	metadata: {
		sessionId: "00000000-0000-4000-8000-000000000009",
		...workSource,
	},
};

const openIds = async (client: Client) =>
	(await client.listInbox({ states: ["open"] })).data.map(
		(row) => row.request.id,
	);

function seedSystemQuestion(
	core: Fixture["core"],
	{
		id,
		subject = "Review a Work blocker",
		prompt = "Decide",
		recipient = "owner-id",
		metadata = {},
		second = 0,
	}: {
		id: string;
		subject?: string;
		prompt?: string;
		recipient?: string;
		metadata?: Record<string, unknown>;
		second?: number;
	},
) {
	return core.engine.query(
		`INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES ($1,$2,$3,'question',$4,$5,'system','tedix',$6,$7,$8,$9)`,
		[
			id,
			ORG_ID,
			WORK_ITEM_ID,
			subject,
			prompt,
			"user",
			recipient,
			`2026-12-03T03:27:0${second}.000Z`,
			JSON.stringify(metadata),
		],
	);
}

describe("Work interaction canonical actor projections", () => {
	it("collects independent replies and records the sender's choice without answering for anyone", async () => {
		const { owner, target, other, addCommentAs } = await fixture();
		const addOwnerComment = addCommentAs("owner", "owner");
		const id = crypto.randomUUID();
		const input = {
			subject: "Which label is clearer?",
			reason: "You work with customers who use this screen.",
			prompt: "Which label would you expect to see here and why?",
			questionGroup: { id, additionalUserIds: ["other-id"] },
		};
		await expect(
			ask(owner, {
				...input,
				questionGroup: { id, additionalUserIds: ["other-id", "foreign-id"] },
			}),
		).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
		expect(await openIds(target)).toEqual([]);
		expect(await openIds(other)).toEqual([]);
		const first = await ask(owner, input);
		expect(first.id).toBe(id);
		const [secondId] = await openIds(other);
		expect(secondId).toBeDefined();
		const second = await other.get({ requestId: secondId! });
		expect(second.questionGroup).toBeUndefined();
		expect(second.canRespond).toBe(true);
		await expect(other.get({ requestId: id })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			other.respond(answer(first, "Use Edit")),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await target.respond(answer(first, "Use Rename"));

		await expect(ask(owner, input)).resolves.toMatchObject({
			id,
			state: "resolved",
		});
		expect(await openIds(other)).toEqual([secondId]);
		const result = await owner.get({ requestId: id });
		expect(result.questionGroup).toEqual({
			id,
			decisionRecorded: false,
			recipients: expect.arrayContaining([
				{
					requestId: id,
					userId: "target-id",
					hasReplied: true,
					state: "resolved",
				},
				{
					requestId: secondId,
					userId: "other-id",
					hasReplied: false,
					state: "open",
				},
			]),
		});
		expect(result.resolvingResponse?.respondedById).toBe("target-id");
		const comment = {
			id: WORK_ITEM_ID,
			idempotencyKey: `shared-question-decision:${id}`,
			body: `Final choice: Rename\n\nReason: It names the action.\n\n[Question and replies](/work/interactions/${id})`,
		};
		await expect(
			addCommentAs("other", "member")(comment),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const saved = await addOwnerComment(comment);
		expect(saved).toMatchObject({ body: comment.body, authorId: "owner-id" });
		expect((await addOwnerComment(comment)).id).toBe(saved.id);
		const updated = await owner.get({ requestId: secondId! });
		expect(updated.questionGroup?.decisionRecorded).toBe(true);
		expect(updated.effectiveState).toBe("open");
		await other.respond(answer(second.request, "Use Edit"));
		const complete = await owner.get({ requestId: secondId! });
		expect(
			complete.questionGroup?.recipients.filter(({ hasReplied }) => hasReplied),
		).toHaveLength(2);
		expect(complete.resolvingResponse?.respondedById).toBe("other-id");
	});

	it("names the app on a saved connection request only the member receives", async () => {
		const { core, other, owner } = await fixture();
		const id = crypto.randomUUID();
		const providerId = "vault-mail-alias";
		await core.engine.query(
			`INSERT INTO connection_providers
				(id,name,description,icon,category,type,recommended_scope,supported_scopes,required_scopes,descope_app_id,descope_app_aliases)
				VALUES ('fixture-mail','Example Mail','','','communication','oauth','user','["user"]','[]','mail-primary',$1)`,
			[JSON.stringify([providerId])],
		);
		await core.engine.query(
			`INSERT INTO work_interactions
				(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
				VALUES ($1,$2,$3,'handoff','Ada requests connection access',$4,'system','tedix','user','other-id',$5,$6)`,
			[
				id,
				ORG_ID,
				WORK_ITEM_ID,
				`Ada needs your permission to use your personal ${providerId} connection; approve to allow this tedi, or decline to keep access blocked (recommended unless you expect this request).`,
				new Date().toISOString(),
				JSON.stringify({
					connectionAccess: {
						organizationId: ORG_ID,
						scope: "user",
						ownerUserId: "other-id",
						providerId,
						tediId: crypto.randomUUID(),
					},
				}),
			],
		);
		const prompt = expect.stringContaining(
			"your personal Example Mail connection; approve to allow this tedi, or decline to keep access blocked.",
		);
		await expect(other.listInbox({ states: ["open"] })).resolves.toMatchObject({
			data: [{ request: { id, prompt, requestedFromId: "other-id" } }],
		});
		await expect(other.get({ requestId: id })).resolves.toMatchObject({
			request: { id, prompt },
		});
		expect(await openIds(owner)).not.toContain(id);
	});

	async function privateDesk() {
		const { core, owner } = await fixture();
		const env = {
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: core.url,
			ENVIRONMENT: "test",
		} as CloudflareEnv;
		const workspaceId = crypto.randomUUID();
		const sender = {
			organizationId: ORG_ID,
			workspaceId,
			senderSubject: "target-sub",
		};
		await createOsWorkspace(core.db, {
			id: workspaceId,
			organizationId: ORG_ID,
			name: "Personal desk",
			visibility: "private",
			ownerUserId: sender.senderSubject,
			createdById: sender.senderSubject,
			createdByKind: "user",
		});
		return { core, owner, env, sender };
	}
	it("scopes diagnostics to the private desk and rejects credentials", async () => {
		const { env, sender } = await privateDesk();
		const diagnostic = (action: string, filters: object = {}) =>
			withCoreStore(env, () =>
				readWorkspaceDiagnostics(
					env,
					{ ...sender, read: { action, filters } },
					() => {},
				),
			);
		await expect(
			diagnostic("listEvaluationRuns", { organizationId: OTHER_ORG_ID }),
		).rejects.toThrow();
		await expect(
			diagnostic("checkMcpHealth", {
				appSlug: "calendar",
				connectionId: "private",
			}),
		).rejects.toThrow();
		await expect(diagnostic("listEvaluations")).resolves.toEqual([]);
		await expect(diagnostic("listEvaluationRuns")).resolves.toEqual([]);
		await expect(
			diagnostic("getCaptureHealth", { since: "2026-01-01T00:00:00Z" }),
		).resolves.toMatchObject({ turns: 0 });
		await expect(
			diagnostic("getRunnerThroughput", { machineName: "test", hours: 1 }),
		).resolves.toMatchObject({ machineName: "test" });
	});
	it("checks private workspace membership before organization reads", async () => {
		const { env, sender } = await privateDesk();
		const orgRead = (read: unknown, senderSubject = sender.senderSubject) =>
			withCoreStore(env, () =>
				readWorkspaceOrganization(
					env,
					{ ...sender, senderSubject, read },
					() => {},
				),
			);
		await expect(
			orgRead({ action: "getPurpose" }, "other-sub"),
		).rejects.toThrow("own private workspace");
		await expect(
			orgRead({
				action: "searchAudit",
				filters: { organizationId: OTHER_ORG_ID },
			}),
		).rejects.toThrow();
		for (const read of [
			{ action: "getPurpose" },
			{ action: "listPurposeRevisions" },
			{ action: "listRules", filters: {} },
			{ action: "getGovernance" },
			{ action: "listApprovalRules" },
			{ action: "searchAudit", filters: {} },
		]) {
			await expect(orgRead(read)).resolves.toBeDefined();
		}
	});
	it("searches and opens only the sender's organization memory in an unshared chat", async () => {
		const { core, env, sender } = await privateDesk();
		const conversationId = crypto.randomUUID();
		const entityId = crypto.randomUUID();
		const now = new Date().toISOString();
		await createMemoryEntity(core.db, {
			id: entityId,
			organizationId: ORG_ID,
			entityType: "document",
			displayName: "Launch checklist",
			normalizedName: "launch checklist",
			now,
		});
		for (const [id, organizationId, visibility] of [
			["visible", ORG_ID, "org"],
			["private", ORG_ID, "private"],
			["foreign", OTHER_ORG_ID, "org"],
		] as const) {
			await createKnowledgeEntry(core.db, {
				id,
				organizationId,
				visibility,
				title: "Launch checklist",
				content: "Release notes",
				entryType: "insight",
			});
			await core.engine.query(
				`INSERT INTO memory_facts (id, organization_id, visibility, content, fact_type, confidence)
				 VALUES ($1, $2, $3, 'Launch checklist', 'technical', 0.9)`,
				[id, organizationId, visibility],
			);
		}
		const read = (input: object) =>
			withCoreStore(env, () =>
				readWorkspaceOrganization(
					env,
					{ ...sender, conversationId, read: input },
					() => {},
				),
			);
		const search = (source: string) =>
			read({
				action: "searchMemory",
				source,
				query: "Launch checklist",
				limit: 1,
			});
		const open = (source: string, id: string) =>
			read({ action: "openMemory", source, id });
		await expect(search("facts")).resolves.toMatchObject({
			facts: [{ id: "visible", content: "Launch checklist" }],
		});
		await expect(open("facts", "private")).resolves.toMatchObject({
			facts: [],
		});
		await expect(open("facts", "foreign")).resolves.toMatchObject({
			facts: [],
		});
		await expect(search("entities")).resolves.toMatchObject({
			entities: [{ id: entityId }],
		});
		await expect(open("entities", entityId)).resolves.toMatchObject({
			id: entityId,
		});
		await expect(search("knowledge")).resolves.toMatchObject({
			entries: [{ id: "visible" }],
		});
		await expect(open("knowledge", "visible")).resolves.toMatchObject({
			entry: { content: "Release notes" },
		});
		await expect(open("knowledge", "private")).resolves.toEqual({
			entry: null,
		});
		await expect(open("knowledge", "foreign")).resolves.toEqual({
			entry: null,
		});
		await createOsShareLink(core.db, {
			id: crypto.randomUUID(),
			publicId: "private-memory-chat-test",
			organizationId: ORG_ID,
			resourceType: "chat",
			resourceId: guestChatResourceId(sender.workspaceId, conversationId),
			tokenHash: "test-token-hash",
			access: "anyone_with_link",
			role: "viewer",
			revisionMode: "living",
			createdByKind: "user",
			createdById: sender.senderSubject,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		});
		await expect(search("facts")).rejects.toThrow("nobody else can open");
	});
	it("lets a private workspace answer only its owner's current, ordinary requests", async () => {
		const { owner, env, sender } = await privateDesk();
		const inbox = (input: Record<string, unknown>) =>
			withCoreStore(env, () =>
				workspaceWorkInbox(env, { ...sender, ...input }, () => {}),
			);
		const request = await ask(owner);
		const other = await ask(owner, {
			requestedFrom: { type: "user", id: "other-id" },
		});
		expect(await inbox({ action: "list", page: {} })).toMatchObject({
			requests: [{ id: request.id, version: request.version, canAnswer: true }],
		});
		await expect(
			inbox({ senderSubject: "other-sub", action: "list", page: {} }),
		).rejects.toThrow("own private workspace");
		const reply = {
			body: "The evidence is ready.",
			expectedRequestVersion: request.version,
		};
		await expect(
			inbox({ action: "answer", answer: { ...reply, requestId: other.id } }),
		).rejects.toThrow("cannot be answered");
		await expect(
			inbox({
				action: "answer",
				answer: {
					...reply,
					requestId: request.id,
					expectedRequestVersion: request.version + 1,
				},
			}),
		).rejects.toThrow();
		expect(
			await inbox({
				action: "answer",
				answer: { ...reply, requestId: request.id },
			}),
		).toMatchObject({ requestId: request.id });
		expect(await inbox({ action: "list", page: {} })).toMatchObject({
			requests: [],
		});
	});

	it("refuses a question its source rule would withdraw and names decisionSources", async () => {
		const { owner, target } = await fixture();
		const { decisionSources, ...metadata } = deletionCard.metadata;
		const stale = [{ ...decisionSources[0]!, version: 9 }];
		for (const refused of [metadata, { ...metadata, decisionSources: stale }])
			await expect(
				ask(owner, { ...deletionCard, metadata: refused }),
			).rejects.toMatchObject({
				code: "UNPROCESSABLE_CONTENT",
				message: expect.stringContaining("metadata.decisionSources"),
			});
		expect(await openIds(target)).toEqual([]);
		const created = await ask(owner, deletionCard);
		expect(await openIds(target)).toEqual([created.id]);
	});

	it("records only the named reviewer's reasoned decision on the two current saved versions", async () => {
		const { core, context, owner } = await fixture();
		workspaceOutputFixture(core.db);
		const env = {
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: core.url,
			ENVIRONMENT: "test",
		} as CloudflareEnv;
		const workspaceId = crypto.randomUUID();
		const author = {
			organizationId: ORG_ID,
			createdByKind: "user",
			createdById: "owner-sub",
		} as const;
		await createOsWorkspace(core.db, {
			...author,
			id: workspaceId,
			name: "Supplier review",
		});
		const decisionSources = [];
		for (const content of [
			{
				kind: "document",
				blocks: [
					{ type: "paragraph", text: "Alder can deliver in five days." },
				],
			},
			{ kind: "sheet", columns: ["Supplier"], rows: [["Alder"]] },
		] as const) {
			const id = crypto.randomUUID();
			const revisionId = crypto.randomUUID();
			await withCoreStore(env, () =>
				saveNewOutput(
					core.db,
					{
						...author,
						id,
						workspaceId,
						kind: content.kind,
						title: `Supplier ${content.kind}`,
						currentRevisionId: revisionId,
					},
					{
						...author,
						id: revisionId,
						outputId: id,
						revision: 1,
						content: JSON.stringify(content),
					},
				),
			);
			decisionSources.push({ kind: "output", id, revisionId });
		}
		const as = (name: "owner" | "target") =>
			createRouterClient(workInteractionsContractRouter, {
				context: {
					...context,
					env,
					authType: "user",
					headers: new Headers(),
					userId: `${name}-id`,
					userRole: name === "owner" ? "owner" : "admin",
					user: { sub: `${name}-sub`, roles: [], permissions: [] },
				} as unknown as BaseContext,
			});
		const request = await withCoreStore(env, () =>
			ask(as("owner"), {
				subject: "Should we buy from Alder Supply?",
				metadata: { recommendationWorkspaceId: workspaceId, decisionSources },
			}),
		);
		expect(request.metadata.decisionSources).toEqual([
			{ ...decisionSources[0], title: "Supplier document" },
			{ ...decisionSources[1], title: "Supplier sheet" },
		]);
		const reply = {
			...answer(request, "The delivery fits the schedule."),
			metadata: { cardAction: "yes" },
		};
		await expect(
			withCoreStore(env, () => as("owner").respond(reply)),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			withCoreStore(env, () =>
				as("target").respond({ ...reply, metadata: {} }),
			),
		).rejects.toThrow("Choose Yes or No and add a reason");
		const { response } = await withCoreStore(env, () =>
			as("target").respond(reply),
		);
		expect(response).toMatchObject({
			respondedById: "target-id",
			body: reply.body,
			metadata: { cardAction: "yes" },
			resolvesRequest: true,
		});
		expect(Number.isFinite(Date.parse(response.respondedAt))).toBe(true);
		await expect(owner.get({ requestId: request.id })).resolves.toMatchObject({
			effectiveState: "resolved",
			request: {
				metadata: { decisionSources: request.metadata.decisionSources },
			},
			responses: { data: [expect.objectContaining({ id: response.id })] },
		});
	});

	it("shows the Work held by an open question and its active dependency edges", async () => {
		const { core, owner, target, other } = await fixture();
		const request = await ask(owner);
		const active = crypto.randomUUID();
		const contract = '{"version":1,"doneLooksLike":"Finish the Work"}';
		await core.engine.query(
			"UPDATE work_items SET disposition='accepted', acceptance_contract=$1 WHERE id=$2",
			[contract, WORK_ITEM_ID],
		);
		for (const [id, title, disposition, relation] of [
			[active, "Dependent Work", "accepted", "blocks"],
			[crypto.randomUUID(), "Completed Work", "completed", "blocks"],
			[crypto.randomUUID(), "Referenced Work", "accepted", "references"],
		] as const) {
			await core.engine.query(
				"INSERT INTO work_items (id,org_id,title,disposition,acceptance_contract,created_at,admission_spec_revision) VALUES ($1,$2,$3,$4,$5,$6,'test')",
				[id, ORG_ID, title, disposition, contract, request.requestedAt],
			);
			await core.engine.query(
				"INSERT INTO work_item_relations (id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at) VALUES ($1,$2,$3,$4,$5,$6)",
				[
					crypto.randomUUID(),
					ORG_ID,
					WORK_ITEM_ID,
					id,
					relation,
					request.requestedAt,
				],
			);
		}

		const read = async () =>
			(await target.listInbox({ states: ["open"] })).data.find(
				(row) => row.request.id === request.id,
			)?.blockedWorkItems;
		expect(await read()).toEqual([
			{ id: WORK_ITEM_ID, title: "Targeted interaction" },
			{ id: active, title: "Dependent Work" },
		]);
		expect((await other.listInbox({ states: ["open"] })).data).toEqual([]);

		await core.engine.query(
			"UPDATE work_items SET handed_in_at=$1 WHERE id=$2",
			[request.requestedAt, WORK_ITEM_ID],
		);
		expect(await read()).toEqual([
			{ id: WORK_ITEM_ID, title: "Targeted interaction" },
		]);
	});

	it("lists cards without writing when a blocker condition has cleared", async () => {
		const { core, owner, target } = await fixture();
		const request = await ask(owner);
		// Rewrite the stored card directly; the interaction guards are not under test.
		await seedUnchecked(
			core.engine,
			`UPDATE work_interactions SET creator_type='system', metadata='${JSON.stringify(
				{
					resolveWhen: { kind: "blocker_resolved", workItemId: WORK_ITEM_ID },
				},
			)}' WHERE id='${request.id}'`,
		);
		await core.engine.query(
			"UPDATE work_items SET disposition='completed' WHERE id=$1",
			[WORK_ITEM_ID],
		);
		await core.engine.exec("SET default_transaction_read_only = on");
		expect(await openIds(target)).toContain(request.id);
	});

	it.each(["listInbox", "listCliInboxProjection"] as const)(
		"%s pages past an invalid stored request without losing valid questions",
		async (method) => {
			const { core, owner, target } = await fixture();
			const newer = await ask(owner, { subject: "Newer question" });
			const invalid = await ask(owner, { subject: "Legacy question" });
			const older = await ask(owner, { subject: "Older question" });
			const legacyTimestamp = "2026-01-02 00:00:00";
			await seedUnchecked(
				core.engine,
				[
					["2026-01-03T00:00:00.000Z", newer.id],
					[legacyTimestamp, invalid.id],
					["2026-01-01T00:00:00.000Z", older.id],
				]
					.map(
						([at, id]) =>
							`UPDATE work_interactions SET created_at='${at}' WHERE id='${id}';`,
					)
					.join("\n"),
			);

			const list = target[method];
			const first = await list({ states: ["open"], limit: 1 });
			expect(first.data.map((row) => row.request.id)).toEqual([newer.id]);
			const second = await list({
				states: ["open"],
				limit: 1,
				cursor: first.nextCursor!,
			});
			expect(second).toMatchObject({
				data: [],
				hasMore: true,
				nextCursor: { at: legacyTimestamp, id: invalid.id },
			});
			const last = await list({
				states: ["open"],
				limit: 1,
				cursor: second.nextCursor!,
			});
			expect(last.data.map((row) => row.request.id)).toEqual([older.id]);
			expect(last).toMatchObject({ hasMore: false, nextCursor: null });
			const searched = await list({ subjectSearch: "OLDER", limit: 1 });
			expect(searched.data.map((row) => row.request.id)).toEqual([older.id]);
		},
	);

	it("keeps same-subject receipt answers on their own Work Items and rechecks a repeated question", async () => {
		const { core, owner, target } = await fixture();
		const otherWorkId = crypto.randomUUID();
		await core.engine.query(
			"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES ($1,$2,'Second receipt',$3,'test')",
			[otherWorkId, ORG_ID, "2026-08-21T00:00:00.000Z"],
		);
		const askReceipt = async (
			workItemId: string,
			prompt = "What was the purchase date on this receipt?",
		) => {
			const { rows } = await core.engine.query<{ count: number }>(
				"SELECT COUNT(*)::int AS count FROM work_item_comments WHERE org_id=$1 AND work_item_id=$2",
				[ORG_ID, workItemId],
			);
			return ask(owner, {
				workItemId,
				subject: "R05: purchase date (fixture stand-in for Jo)",
				prompt,
				metadata: {
					decisionSources: [
						{
							kind: "work",
							id: workItemId,
							version: 1,
							commentCount: rows[0]!.count,
						},
					],
				},
			});
		};
		const first = await askReceipt(WORK_ITEM_ID);
		const second = await askReceipt(otherWorkId);
		expect(await openIds(target)).toEqual([second.id, first.id]);
		await target.respond(answer(first, "2026-08-19"));
		await target.respond(answer(second, "2026-08-20"));
		for (const [request, workItemId, body] of [
			[first, WORK_ITEM_ID, "2026-08-19"],
			[second, otherWorkId, "2026-08-20"],
		] as const) {
			expect(await owner.get({ requestId: request.id })).toMatchObject({
				request: { workItemId },
				effectiveState: "resolved",
				responses: { data: [{ body }] },
			});
			const notes = await core.engine.query(
				"SELECT body FROM work_item_comments WHERE org_id=$1 AND work_item_id=$2 AND metadata->>'schema'='tedix.decision-answer.v1'",
				[ORG_ID, workItemId],
			);
			expect(notes.rows).toEqual([{ body: expect.stringContaining(body) }]);
		}

		const older = await askReceipt(WORK_ITEM_ID);
		const newer = await askReceipt(
			WORK_ITEM_ID,
			"Has the purchase date been corrected?",
		);
		expect(newer.id).not.toBe(older.id);
		await expect(
			target.respond(answer(older, "2026-08-19")),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining(newer.id),
			data: { reason: "facts_changed", freshRequestId: expect.any(String) },
		});
		expect((await owner.get({ requestId: older.id })).responses.data).toEqual(
			[],
		);
	});

	it("withholds a stale deletion card and refuses Yes after a credit reply arrives", async () => {
		const { core, owner, target } = await fixture();
		const tediId = "00000000-0000-4000-8000-000000000003";
		const before = "2026-10-21T17:16:00.000Z";
		await seedUnchecked(
			core.engine,
			`INSERT INTO tedi_email_threads (id,organization_id,tedi_id,subject_norm,last_message_at,updated_at)
				VALUES ('credit-thread','${ORG_ID}','${tediId}','credit request','${before}','${before}')`,
		);
		const request = await ask(owner, {
			subject: "Delete the paused database copy?",
			metadata: {
				decisionSources: [
					{
						kind: "email_thread",
						id: "credit-thread",
						tediId,
						updatedAt: before,
						lastMessageAt: before,
						messageCount: 0,
					},
				],
			},
		});
		expect(await openIds(target)).toContain(request.id);
		// The vendor approves credits after the card is displayed; the resource can stay running.
		const after = "2026-10-21T19:35:00.000Z";
		await core.engine.query(
			"UPDATE tedi_email_threads SET last_message_at=$1,updated_at=$2 WHERE id=$3",
			[after, after, "credit-thread"],
		);
		expect(await openIds(target)).not.toContain(request.id);
		expect((await target.get({ requestId: request.id })).canRespond).toBe(
			false,
		);
		await expect(target.respond(answer(request))).rejects.toThrow(
			/sources changed|cannot be verified/,
		);
		expect(
			(
				await core.engine.query(
					"SELECT id FROM work_interaction_responses WHERE interaction_id=$1",
					[request.id],
				)
			).rows,
		).toEqual([]);
	});

	it("keeps a card with new Work comments in the inbox, requires reviewing them before answering, and warns delivery about later ones", async () => {
		const { core, owner, target } = await fixture();
		const request = await ask(owner, deletionCard);
		const comment = (id: string, body: string, at: string) =>
			core.engine.query(
				"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES ($1,$2,$3,'user',$4,$5)",
				[id, ORG_ID, WORK_ITEM_ID, body, at],
			);
		const through = new Date(
			Date.parse(request.requestedAt) + 1000,
		).toISOString();
		await comment("new-fact", "The audience has changed.", through);
		const detail = () => target.get({ requestId: request.id });
		const keep = answer(request, "Keep it");
		expect(await openIds(target)).toContain(request.id);
		expect((await detail()).canRespond).toBe(true);
		await expect(target.respond(keep)).rejects.toThrow(
			"Your answer was not saved, because the linked task got a newer note",
		);
		expect((await detail()).effectiveState).toBe("open");
		await target.respond({ ...keep, reviewedChangesThrough: through });
		expect((await detail()).effectiveState).toBe("resolved");
		await comment(
			"credits",
			"Credits renewed; production is live.",
			new Date(Date.now() + 1000).toISOString(),
		);
		const [delivery] = (await target.listUndelivered({})).data;
		expect(delivery?.body).toContain("Do not act on the earlier answer");
		expect(delivery?.body).toContain("production is live");
	});

	it("keeps a replacement review card out of the asking session's delivery feed", async () => {
		const { core, other, target } = await fixture();
		const request = await ask(other, deletionCard);
		await target.respond(answer(request));
		await core.engine.query(
			"UPDATE work_items SET disposition='completed' WHERE id=$1",
			[WORK_ITEM_ID],
		);

		const pending = await other.listUndelivered({});
		expect(pending.data).toHaveLength(1);
		const [review] = (await target.listInbox({ states: ["cancelled"] })).data;
		expect(review?.request.metadata.replacesDecisionId).toBe(request.id);
		expect(pending.data[0]?.body).toContain("Do not act on the earlier answer");
		expect(pending.data[0]?.body).not.toContain(review!.request.id);
		await expect(
			other.get({ requestId: review!.request.id }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("learns the canonical Work project while keeping the decision personal", async () => {
		const { core, owner, target } = await fixture();
		const projectId = "00000000-0000-4000-8000-000000000004";
		const request = await ask(owner, {
			metadata: {
				decisionDeck: {
					version: 1,
					kind: "decision",
					classId: "pilot.priority",
					proposal: "Keep the pilot priority?",
					whyNow: "The pilot is due soon",
					recommendation: "Keep its agreed scope",
					reversibility: "two_way",
					tasteOrStrategy: true,
					protectedEffects: [],
					blastRadius: "The pilot team",
					confidence: 0.9,
					costOfWaiting: "The team cannot plan",
					reasoning: "The scope is already documented",
					lessons: [],
					options: (["approve", "reject"] as const).map((intent) => ({
						id: intent,
						label: intent,
						intent,
						consequence: intent,
						cost: "None",
					})),
				},
			},
		});
		// Give the linked Work a project after asking; keep acceptance out of the answer path.
		await seedUnchecked(
			core.engine,
			`UPDATE work_items SET project_id='${projectId}', disposition='accepted', admission_spec_revision='moved', version=version+1 WHERE id='${WORK_ITEM_ID}'`,
		);
		await target.respond({
			...answer(request, "Keep it"),
			metadata: {
				source: "os-decision-card",
				decisionChoice: "approve",
				feedbackSignal: "approve-as-is",
				projectId: "forged-project",
				decisionContext: { projectId: "forged-project" },
			},
		});
		const [row] = (
			await core.engine.query<{ metadata: unknown }>(
				"SELECT actor_id,scope_kind,scope_id,metadata FROM learning_interaction_events WHERE target_id=$1",
				[request.id],
			)
		).rows;
		expect(row).toMatchObject({
			actor_id: "target-sub",
			scope_kind: "personal",
			scope_id: "target-sub",
		});
		expect(row?.metadata).toMatchObject({
			projectId,
			decisionContext: { projectId, workItemId: WORK_ITEM_ID },
		});
	});

	it("marks an answer as the person's own only when they gave it in Tedix OS", async () => {
		const { core, context, target } = await fixture();
		const env = {
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: core.url,
			ENVIRONMENT: "test",
		} as CloudflareEnv;
		const person = {
			...context,
			authType: "user",
			headers: new Headers(),
			userId: "target-id",
			userRole: "admin",
			user: { sub: "target-sub", roles: [], permissions: [] },
		} as unknown as BaseContext;
		const as = (extra: Partial<BaseContext>) =>
			createRouterClient(workInteractionsContractRouter, {
				context: { ...person, ...extra },
			});
		const captured = async () => {
			const id = crypto.randomUUID();
			await seedSystemQuestion(core, {
				id,
				recipient: "target-id",
				metadata: { schema: "tedix.decision-capture.v1" },
			});
			return { id, version: 1 };
		};
		const marks = async (id: string) =>
			(
				await core.engine.query<{ metadata: Record<string, unknown> }>(
					"SELECT metadata FROM learning_interaction_events WHERE target_id=$1",
					[id],
				)
			).rows.map((row) => row.metadata.answeredInTedixOs);

		const own = await captured();
		await target.respond(answer(own, "Keep the pilot scope."));
		expect(await marks(own.id)).toEqual([true]);

		for (const extra of [
			{ serviceBindingPrincipal: "mcp-edge" },
			{ workspaceAgentTurnId: "turn-1" },
			{ user: { ...person.user!, azp: "client-1" } },
		] as Partial<BaseContext>[]) {
			const request = await captured();
			await as(extra).respond({
				...answer(request, "Keep the pilot scope."),
				metadata: { answeredInTedixOs: true, serverObserved: true },
			});
			expect(await marks(request.id)).toEqual([false]);
		}

		// A private workspace chat passes the person's answer on.
		const workspaceId = crypto.randomUUID();
		await createOsWorkspace(core.db, {
			id: workspaceId,
			organizationId: ORG_ID,
			name: "Personal desk",
			visibility: "private",
			ownerUserId: "target-sub",
			createdById: "target-sub",
			createdByKind: "user",
		});
		const chat = await captured();
		await withCoreStore(env, () =>
			workspaceWorkInbox(
				env,
				{
					organizationId: ORG_ID,
					workspaceId,
					senderSubject: "target-sub",
					action: "answer",
					answer: {
						requestId: chat.id,
						expectedRequestVersion: chat.version,
						body: "Keep the pilot scope.",
					},
				},
				() => {},
			),
		);
		expect(await marks(chat.id)).toEqual([false]);
	});

	it("allows only the live Attempt's session to read a linked answer as executor", async () => {
		const { core, owner, target, serviceClient } = await fixture();
		const now = new Date();
		const startedAt = now.toISOString();
		const expires = new Date(now.getTime() + 60_000).toISOString();
		const credentialExpires = new Date(now.getTime() + 600_000).toISOString();
		const otherWorkId = crypto.randomUUID();
		const principalId = crypto.randomUUID();
		const activeSessionId = crypto.randomUUID();
		const otherSessionId = crypto.randomUUID();
		const runner = (sessionId: string) =>
			serviceClient({
				"X-Tedix-Caller-Type": "mcp-edge-external-agent",
				"X-Tedix-External-Agent-Principal-Id": principalId,
				"X-Tedix-External-Agent-Session-Id": sessionId,
				"X-Tedix-External-Agent-Client-Record-Id": `client-${sessionId}`,
				"X-Tedix-Tedi-Scopes": "mcp:messaging.read mcp:messaging.write",
			});
		await core.engine.exec(`
				UPDATE work_items SET disposition='accepted' WHERE id='${WORK_ITEM_ID}';
				INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision)
					VALUES ('${otherWorkId}','${ORG_ID}','Unrelated Work','${startedAt}','test');
				INSERT INTO external_agent_principals (id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
					VALUES ('${principalId}','${ORG_ID}','runner','Runner','aih_m2m','fixture','platform','fixture');
				INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
					VALUES ('${activeSessionId}','${ORG_ID}','${principalId}','codex:runner','codex','1','fixture','fixture','1','explicit','${startedAt}','${startedAt}'),
						('${otherSessionId}','${ORG_ID}','${principalId}','codex:other','codex','1','fixture','fixture','1','explicit','${startedAt}','${startedAt}');
				INSERT INTO external_agent_mcp_credentials (id,organization_id,principal_id,session_id,client_record_id,mcp_server_id,mcp_server_url,issued_at,expires_at)
					VALUES ('credential-1','${ORG_ID}','${principalId}','${activeSessionId}','client-${activeSessionId}','server','https://mcp.example.test','${startedAt}','${credentialExpires}'),
						('credential-2','${ORG_ID}','${principalId}','${otherSessionId}','client-${otherSessionId}','server','https://mcp.example.test','${startedAt}','${credentialExpires}');
			`);
		const request = await ask(owner);
		const unrelated = await ask(owner, { workItemId: otherWorkId });
		const body = "Continue with the reviewed plan.";
		await target.respond(answer(request, body));
		await core.engine.exec(`
				INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
					SELECT 'admission',org_id,id,version,admission_spec_revision,'external_agent','${principalId}','${activeSessionId}','codex:runner','admitted','${startedAt}','${expires}','${startedAt}'
					FROM work_items WHERE id='${WORK_ITEM_ID}';
				INSERT INTO work_attempts (id,admission_id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,expires_at)
					VALUES ('attempt','admission','${ORG_ID}','${WORK_ITEM_ID}','external_agent','${principalId}','${activeSessionId}','codex:runner',1,'${startedAt}','${startedAt}','${expires}');
			`);

		const active = runner(activeSessionId);
		await expect(active.get({ requestId: request.id })).resolves.toMatchObject({
			request: { id: request.id, workItemId: WORK_ITEM_ID },
			effectiveState: "resolved",
			canRespond: false,
			canCancel: false,
			responses: { data: [{ body, resolvesRequest: true }] },
		});
		await expect(active.get({ requestId: unrelated.id })).rejects.toMatchObject(
			{ code: "FORBIDDEN" },
		);
		await expect(
			runner(otherSessionId).get({ requestId: request.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("keeps captured messages out of other admins' detail and organization audit", async () => {
		const { owner, target } = await fixture();
		const request = await ask(owner, {
			reason: undefined,
			subject: "Private session question",
			prompt: "Private message text",
			requestedFrom: { type: "user", id: "owner-id" },
			metadata: {
				schema: "tedix.decision-capture.v1",
				triage: { status: "ok" },
			},
		});
		expect((await owner.get({ requestId: request.id })).request.prompt).toBe(
			"Private message text",
		);
		await expect(target.get({ requestId: request.id })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		for (const viewer of [owner, target]) {
			expect(
				(await viewer.listAudit({ limit: 50 })).data.map(
					(row) => row.request.id,
				),
			).not.toContain(request.id);
		}
	});

	it("allows only the target human to delegate the existing question", async () => {
		const { owner, target, other, core } = await fixture();
		const tediId = "00000000-0000-4000-8000-000000000003";
		await core.engine.query(
			"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ($1,$2,$3,'worker','active')",
			[tediId, ORG_ID, "Worker"],
		);
		const request = await ask(owner);
		const input = {
			requestId: request.id,
			expectedRequestVersion: request.version,
			tediId,
		};
		await expect(owner.delegate(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(other.delegate(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const delegated = await target.delegate(input);
		expect(delegated).toMatchObject({
			id: request.id,
			requestedFromType: "tedi",
			requestedFromId: tediId,
			version: request.version + 1,
			metadata: { delegation: { fromId: "target-id", toTediId: tediId } },
		});
		await expect(target.respond(answer(delegated, "A"))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("returns the saved answer when notification publication fails", async () => {
		const { owner, target } = await fixture(async () => {
			throw new Error("binding unavailable");
		});
		const request = await ask(owner);
		const input = answer(request);
		await target.respond(input);
		const saved = await owner.get({ requestId: request.id });
		expect(saved).toMatchObject({
			effectiveState: "resolved",
			responses: { data: [{ body: input.body }] },
		});
		const response = saved.responses.data[0]!;
		await expect(
			owner.get({
				requestId: request.id,
				responseCursor: { at: response.respondedAt, id: response.id },
			}),
		).resolves.toMatchObject({
			resolvingResponse: response,
			responses: { data: [] },
		});
	});

	it("shows an away person's requests only to a cover who may answer them", async () => {
		const { core, other } = await fixture();
		const plain = "00000000-0000-4000-8000-0000000000a1";
		const reserved = "00000000-0000-4000-8000-0000000000a2";
		for (const [id, subject] of [
			[plain, "Which day suits the launch review?"],
			[reserved, "Approve the production data deletion"],
		] as const)
			await seedSystemQuestion(core, { id, subject, recipient: "target-id" });
		await setAwayPeriod(core.db, {
			orgId: ORG_ID,
			userId: "target-id",
			period: {
				from: "2026-01-01T00:00:00.000Z",
				until: "2099-01-01T00:00:00.000Z",
				coverUserId: "other-id",
			},
		});

		expect(await openIds(other)).toEqual([]);

		await core.engine.query(
			"UPDATE organization_members SET role='admin' WHERE user_id='other-id'",
		);
		const rows = (await other.listInbox({ states: ["open"] })).data;
		expect(
			Object.fromEntries(rows.map((row) => [row.request.id, row.canRespond])),
		).toEqual({ [plain]: true, [reserved]: false });
	});

	it("delivers a holiday handoff only to its teammate and keeps retries on the same receipt", async () => {
		const { core, owner, target, other } = await fixture();
		const projectId = crypto.randomUUID();
		await createProject(core.db, {
			id: projectId,
			orgId: ORG_ID,
			key: "COVERAGE",
			name: "Coverage",
			status: "active",
			createdAt: new Date().toISOString(),
		});
		const packet = {
			id: crypto.randomUUID(),
			from: "2027-01-01",
			through: "2027-01-05",
			items: [
				{
					kind: "task",
					title: "Recent task",
					path: `/work/items/${WORK_ITEM_ID}`,
					status: "ready",
				},
				{
					kind: "draft",
					title: "Draft reply",
					path: "/work?tab=needs-you&type=decisions",
					status: "needs_decision",
				},
			],
		};
		const input = {
			projectId,
			kind: "coordination" as const,
			subject: "Holiday coverage",
			prompt: "Here are the links for your coverage dates.",
			requestedFrom: { type: "user" as const, id: "target-id" },
			metadata: { coverageHandoff: packet },
		};
		await expect(
			owner.create({
				...input,
				metadata: {
					...input.metadata,
					approvalOperation: "send",
				},
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const [saved, retry] = await Promise.all([
			owner.create(input),
			owner.create(input),
		]);
		expect(saved.id).toBe(packet.id);
		expect(retry.id).toBe(saved.id);
		await expect(
			owner.create({ ...input, subject: "Different coverage" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await openIds(target)).toEqual([saved.id]);
		expect(await openIds(owner)).toEqual([]);
		expect(await openIds(other)).toEqual([]);
		await expect(other.get({ requestId: saved.id })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(target.get({ requestId: saved.id })).resolves.toMatchObject({
			canRespond: true,
			request: { metadata: { coverageHandoff: packet } },
		});
		await expect(
			target.respond({
				requestId: saved.id,
				expectedRequestVersion: saved.version,
				responseKind: "coordination_update",
				body: "Received.",
				resolvesRequest: true,
				metadata: { delivery: "none" },
			}),
		).resolves.toMatchObject({ request: { state: "resolved" } });
		expect(await openIds(target)).toEqual([]);
		expect((await owner.create(input)).state).toBe("resolved");
	});

	it("saves a plain coordination reply once and refuses a stale or reused one", async () => {
		const { owner, target, other } = await fixture();
		const request = await ask(owner, {
			kind: "coordination",
			subject: "Progress",
			reason: undefined,
		});
		const input = {
			requestId: request.id,
			expectedRequestVersion: request.version,
			responseId: "00000000-0000-4000-8000-000000000099",
			responseKind: "coordination_update" as const,
			body: "Ready",
			resolvesRequest: false,
			metadata: { delivery: "none" },
		};
		await expect(other.respond(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const [saved, parallel] = await Promise.all([
			target.respond(input),
			target.respond(input),
		]);
		expect(parallel.response).toEqual(saved.response);
		expect((await target.respond(input)).response).toEqual(saved.response);
		for (const changed of [
			{ ...input, body: "Changed" },
			{ ...input, responseId: "00000000-0000-4000-8000-000000000098" },
		])
			await expect(target.respond(changed)).rejects.toMatchObject({
				code: "CONFLICT",
			});
		expect(
			(await target.get({ requestId: request.id })).responses.data,
		).toEqual([saved.response]);
	});

	it("publishes saved answers only, suppressing coordination and denied writes", async () => {
		const events: unknown[] = [];
		const { owner, target, other } = await fixture(async (request) => {
			events.push(await request.json());
			return Response.json({ ok: true });
		});
		const request = await ask(owner);
		await expect(
			other.respond(answer(request, "Unauthorized")),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const coordination = await ask(owner, {
			kind: "coordination",
			subject: "Keep me posted",
			reason: undefined,
		});
		await target.respond({
			requestId: coordination.id,
			expectedRequestVersion: coordination.version,
			responseKind: "coordination_update",
			body: "Checking",
			resolvesRequest: false,
		});
		expect(events).toEqual([]);
		const saved = await target.respond(answer(request, "Private user answer"));
		expect(events).toEqual([
			{
				kind: "interaction_response",
				organizationId: ORG_ID,
				requestId: request.id,
				responseId: saved.response.id,
				respondedAt: saved.response.respondedAt,
			},
		]);
	});

	it("shows the replacement request without pointing its recipient at the withdrawn copy", async () => {
		const { core, other } = await fixture();
		const withdrawn = crypto.randomUUID();
		const replacement = crypto.randomUUID();
		await seedSystemQuestion(core, { id: withdrawn });
		await seedSystemQuestion(core, {
			id: replacement,
			recipient: "other-id",
			metadata: {
				source: "work-run-block",
				triage: { answerer: "delegate", reroutedFrom: withdrawn },
			},
		});
		const inbox = await other.listInbox({});
		expect(
			inbox.data.map(({ request }) => [request.id, request.metadata.triage]),
		).toEqual([[replacement, { answerer: "delegate" }]]);
		expect(
			(await other.get({ requestId: replacement })).request.metadata.triage,
		).toEqual({ answerer: "delegate" });
		await expect(other.get({ requestId: withdrawn })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("reads stored system question IDs in the inbox and detail", async () => {
		const { core, owner } = await fixture();
		const overdue = `review-overdue:${WORK_ITEM_ID}:2026-12-02T03:39:12.788Z`;
		const failing = `lane-failure-limit:${WORK_ITEM_ID}:3`;
		await seedSystemQuestion(core, { id: overdue });
		await seedSystemQuestion(core, { id: failing, second: 1 });
		expect(await openIds(owner)).toEqual([failing, overdue]);
		expect(await owner.get({ requestId: overdue })).toMatchObject({
			request: { id: overdue },
		});
	});

	it("still lists inbox rows when both ranking reads fail", async () => {
		const { core, owner } = await fixture();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		ranking.fail = true;
		onTestFinished(() => {
			ranking.fail = false;
			warn.mockRestore();
		});
		const id = crypto.randomUUID();
		await seedSystemQuestion(core, { id });
		const [row, ...rest] = (await owner.listInbox({})).data;
		expect(rest).toEqual([]);
		expect(row?.request.id).toBe(id);
		expect(row).not.toHaveProperty("objective");
		expect(row).not.toHaveProperty("sourceWork");
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it("keeps oversized legacy history in the audit without a warning", async () => {
		const { core, owner } = await fixture();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => {
			warn.mockRestore();
		});
		const valid = crypto.randomUUID();
		const oversized = crypto.randomUUID();
		await seedSystemQuestion(core, { id: valid });
		await seedSystemQuestion(core, {
			id: oversized,
			subject: "s".repeat(301),
			prompt: "p".repeat(20_001),
			second: 1,
		});

		const page = await owner.listAudit({ limit: 1 });
		expect(page).toMatchObject({
			data: [
				{
					request: {
						id: oversized,
						subject: `${"s".repeat(299)}…`,
						prompt: `${"p".repeat(19_999)}…`,
					},
				},
			],
			hasMore: true,
		});
		const next = await owner.listAudit({ limit: 1, cursor: page.nextCursor! });
		expect(next.data.map(({ request }) => request.id)).toEqual([valid]);
		expect(warn).not.toHaveBeenCalled();
		expect(await openIds(owner)).toEqual([valid]);
	});

	it("lets the asked person close a protected request of cancelled Work without an answer", async () => {
		const { core, owner, target } = await fixture();
		const request = await ask(owner, { metadata: { protected: true } });
		const read = () => target.get({ requestId: request.id });
		expect((await read()).canCancel).toBe(false);
		await core.engine.exec(
			`UPDATE work_items SET disposition='cancelled', cancelled_at='${new Date().toISOString()}' WHERE id='${WORK_ITEM_ID}'`,
		);
		expect((await read()).canCancel).toBe(true);
		await target.cancel({
			requestId: request.id,
			expectedRequestVersion: request.version,
		});
		expect(await read()).toMatchObject({
			effectiveState: "cancelled",
			canCancel: false,
			responses: { data: [] },
		});
	});

	it("refuses unrelated and cross-tenant readers while projecting participant actions", async () => {
		const { owner, target, other, crossTenant } = await fixture();
		const request = await ask(owner);
		expect(await owner.get({ requestId: request.id })).toMatchObject({
			canRespond: false,
			canCancel: true,
		});
		expect(await target.get({ requestId: request.id })).toMatchObject({
			canRespond: true,
			canCancel: false,
		});
		await expect(other.get({ requestId: request.id })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			crossTenant.get({ requestId: request.id }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(other.listAudit({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect((await target.listOutbox({})).data).toEqual([]);
		expect((await target.listInbox({})).data[0]).toMatchObject({
			request: { id: request.id },
			canRespond: true,
			canCancel: false,
		});
		expect(await openIds(owner)).toEqual([]);
		expect((await owner.listOutbox({})).data[0]).toMatchObject({
			request: { id: request.id },
			canRespond: false,
			canCancel: true,
		});
		expect((await owner.listAudit({})).data[0]).toMatchObject({
			request: { id: request.id },
			canRespond: false,
			canCancel: false,
		});
	});

	it("resolves a reply draft's author name only within the request's organization", async () => {
		const { owner, target, core } = await fixture();
		const request = await ask(owner);
		// Seed drafts directly; the drafting guard is not under test.
		await seedUnchecked(
			core.engine,
			`INSERT INTO work_interaction_reply_drafts (id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,turn_type,created_at)
				VALUES ('00000000-0000-4000-8000-0000000000d2','${ORG_ID}','${request.id}','tedi','drafter','Second','Board priority','approval','2026-08-21T02:00:00.000Z')`,
		);
		const insertTedi = (...values: (string | null)[]) =>
			core.engine.query(
				"INSERT INTO tedis (id,organization_id,name,display_name,slug) VALUES ($1,$2,$3,$4,$5)",
				values,
			);
		await insertTedi("drafter", OTHER_ORG_ID, "Foreign", "Foreign", "foreign");
		expect(await target.get({ requestId: request.id })).toMatchObject({
			latestDraft: { body: "Second", drafterName: null },
		});
		await core.engine.exec("DELETE FROM tedis");
		await insertTedi("drafter", ORG_ID, "cto", null, "cto");
		expect(await target.get({ requestId: request.id })).toMatchObject({
			latestDraft: { body: "Second", drafterName: "cto" },
		});
	});
});

it("regenerates display copy only for the addressed person, preserving decisions and rejecting stale versions", async () => {
	const { owner, target, other } = await fixture();
	const request = await ask(owner);
	const input = {
		requestId: request.id,
		expectedRequestVersion: request.version,
	};
	await expect(other.regenerateCard(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await expect(
		target.regenerateCard({ ...input, requestId: crypto.randomUUID() }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	const generator = await import("../../services/decision-card-generator");
	const spy = vi.spyOn(generator, "generateDecisionCard").mockResolvedValue({
		version: 1,
		title: "Keep the reviewed boundary?",
		body: "The reviewed boundary is ready for a decision.",
		recommendation:
			"Review the boundary because the source asks for an exact answer.",
		model: "fictional-small-model",
		generatedAt: "2026-10-18T11:00:00.000Z",
	});
	try {
		expect(await target.regenerateCard(input)).toMatchObject({
			state: "open",
			prompt: request.prompt,
			subject: request.subject,
			version: request.version,
			metadata: { cardPresentation: { title: "Keep the reviewed boundary?" } },
		});
		expect(
			(await owner.get({ requestId: request.id })).request.metadata
				.cardPresentation,
		).toBeUndefined();
		await target.respond(answer(request, "Keep the reviewed scope."));
		await expect(target.regenerateCard(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	} finally {
		spy.mockRestore();
	}
});

it("lets only the addressed person snooze an unchanged open card without answering it", async () => {
	const { core, owner, target, other } = await fixture();
	const request = await ask(owner);
	const input = {
		requestId: request.id,
		expectedVersion: request.version,
		until: "2099-01-01T09:00:00.000Z",
	};
	await expect(owner.snooze(input)).rejects.toThrow();
	await expect(other.snooze(input)).rejects.toThrow();
	await expect(
		target.snooze({ ...input, expectedVersion: request.version + 1 }),
	).rejects.toThrow();
	const snoozed = await target.snooze(input);
	expect(snoozed).toMatchObject({ state: "open", version: request.version });
	expect((await target.listInbox({ states: ["open"] })).data).toEqual([]);
	expect(
		(
			await core.engine.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM work_interaction_responses",
			)
		).rows[0]?.n,
	).toBe(0);
});

it.each([
	["owner-sub", true],
	["target-sub", true],
	[undefined, false],
	["other-sub", false],
])(
	"cancels an exact interaction only with an active owner/admin approver (%s)",
	async (approver, allowed) => {
		const { owner, kernel } = await fixture();
		const request = await ask(owner);
		const cancel = kernel(approver).cancel({
			requestId: request.id,
			expectedRequestVersion: request.version,
		});
		if (allowed) expect((await cancel).state).toBe("cancelled");
		else await expect(cancel).rejects.toMatchObject({ code: "FORBIDDEN" });
	},
);
