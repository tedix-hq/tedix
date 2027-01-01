import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import {
	saveNewOutput,
	saveOutputRevision,
} from "../../services/workspace-output-revisions";
import { proposeOsAppFileEdits } from "@tedix/db/queries/os-workspaces/collaboration-app-edit";
import { getOsGadgetCode } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { appRuntimeCodeDigest } from "@tedix/api-contract/utils/app-runtime";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { validateAppSourceFixture } from "../../../test/app-source-validation-fixture";
import type { DbClient } from "@tedix/db/client";
import {
	auditDeliveryOutbox,
	organizationMembers,
	organizations,
} from "@tedix/db/schema-pg/tables/access";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "@tedix/db/schema-pg/tables/external-agents";
import {
	kernelConversations,
	kernelRuntimeRuns,
} from "@tedix/db/schema-pg/tables/kernel";
import {
	osGadgetCode,
	osGadgetCodeBlobs,
	osGadgetExecutions,
	osGadgetOutputPins,
	osGadgetRevisions,
	osGadgets,
} from "@tedix/db/schema-pg/tables/os-apps";
import { tediObjectives, tedis } from "@tedix/db/schema-pg/tables/tedis";
import {
	projects,
	workAttemptOutcomes,
	workAttempts,
	workCaseItems,
	workCases,
	workEvents,
	workEvidence,
	workItemRelations,
	workItems,
} from "@tedix/db/schema-pg/tables/work";
import {
	osCollaborationProposals,
	osShareLinks,
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
	osWorkspaceResources,
	osWorkspaces,
	workspaceOutputIndex,
	outputCommentNotices,
} from "@tedix/db/schema-pg/tables/workspaces";
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	osOutputs,
	osOutputRevisions,
} from "@tedix/db/tenant-store/outputs-schema";
import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-session-schemas";
import { bindForwardedOwnerHostSession } from "../owner-host-session-binding";
import { osCollaborationProcedures } from "./os-workspace-collaboration";
import { eq, sql } from "drizzle-orm";
import {
	mintWorkspaceAppSession,
	verifyWorkspaceAppSession,
	mintAppCallGrant,
	verifyAppCallGrant,
} from "@tedix/auth/workspace-app-session";
import { env as workerEnv } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	userContext as testUserContext,
	apiKeyContext as testApiKeyContext,
	type UserContextOptions,
	type ApiKeyContextOptions,
} from "../test-context";
import { createOsAppRuntimeRouter } from "./os-app-runtime";
import { workspaceUnreadRouter } from "./workspace-unread";
import { inboxUpdateRef } from "@tedix/api-contract/schemas/workspace-unread";
import { savePushConfig } from "@tedix/db/queries/web-push";
import { getWorkspaceReadMarker } from "@tedix/db/queries/workspace-unread";
import { splitOsGadgetCodeRow } from "@tedix/db/queries/os-workspaces/gadget-code";

/** Store an app revision's files the way the product does: a shared blob and a pointer row. */
async function insertGadgetCode(
	db: DbClient,
	row: typeof osGadgetCode.$inferInsert,
) {
	const { blob, code } = await splitOsGadgetCodeRow(row);
	await db.insert(osGadgetCodeBlobs).values(blob).onConflictDoNothing();
	await db.insert(osGadgetCode).values(code);
}

const workspaceId = "11111111-1111-4111-8111-111111111111";
const gadgetId = "22222222-2222-4222-8222-222222222222";
const revisionId = "33333333-3333-4333-8333-333333333333";
const previewId = "44444444-4444-4444-8444-444444444444";
const key = "fictional-api-app-key";
const createdBy = { createdByKind: "user", createdById: "user-1" } as const;
const appOwner = { organizationId: "org-1", ...createdBy };
const scope = { workspaceId, gadgetId };
const appFiles = { "server.js": "export class App {}", "client.js": "" };
const manifest = {
	entry: "tedix:runtime/v1",
	capabilities: [],
	config: { version: 1, settings: { tags: ["Relevant"] } },
	resourceGrants: [{ slot: "sheet", operations: ["outputs.read"] }],
};
const countCall = (session: string) => ({
	...scope,
	session,
	method: "count",
	args: [],
});
function expectErrorCode(result: Promise<unknown>, code: string) {
	return expect(result).rejects.toMatchObject({ code });
}

async function fixture(
	manifestOverrides: Record<string, unknown> = {},
	organizationId = "org-1",
	files: { "server.js": string; [path: string]: string } = appFiles,
) {
	const { db, engine, url } = await createWorkspaceTestCore();
	const outputs = workspaceOutputFixture(db);
	await db
		.insert(organizations)
		.values({ id: organizationId, name: "Fictional Org", slug: "fictional" });
	await db.insert(organizationMembers).values(
		[
			{ id: "1", role: "member" },
			{ id: "2", role: "viewer" },
		].map(({ id, role }) => ({
			id: "member-" + id,
			organizationId,
			userId: "user-" + id,
			email: "user" + id + "@example.test",
			name: "User " + id,
			role,
			status: "active",
		})),
	);
	const author = { organizationId, ...createdBy };
	await db.insert(osWorkspaces).values({
		id: workspaceId,
		...author,
		name: "Fictional apps",
	});
	await db.insert(osGadgets).values({
		id: gadgetId,
		...author,
		workspaceId,
		name: "Counter",
		currentRevisionId: revisionId,
	});
	await db.insert(osGadgetRevisions).values({
		id: revisionId,
		...author,
		gadgetId,
		revision: 1,
		manifest: JSON.stringify({ ...manifest, ...manifestOverrides }),
	});
	const fetch = vi.fn(async (_request: Request) => Response.json({ count: 1 }));
	const env = {
		ENVIRONMENT: "test",
		OS_URL: "https://os.example.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		testDb: db,
		SECRETS_MASTER_KEY: key,
		TEDI_SERVICE: {
			fetch: (request: Request) =>
				new URL(request.url).pathname.endsWith("/validate")
					? validateAppSourceFixture(request)
					: fetch(request),
		},
	} as unknown as CloudflareEnv & { testDb: DbClient };
	await insertGadgetCode(db, {
		revisionId,
		organizationId,
		gadgetId,
		files: JSON.stringify(files),
		codeLength: files["server.js"].length,
	});
	const router = createOsAppRuntimeRouter();
	const context = userContext({
		env,
		organizationId,
		permissions: ["os:read", "os:author"],
		sub: "user-1",
	});
	const client = createRouterClient(router, {
		context,
		interceptors: [workspaceTestRequest],
	});
	return { db, env, router, context, client, fetch, engine, outputs };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function userContext(options: UserContextOptions & { env: Fixture["env"] }) {
	return testUserContext({ db: options.env.testDb, ...options });
}

function apiKeyContext(
	options: ApiKeyContextOptions & { env: Fixture["env"] },
) {
	return testApiKeyContext({ db: options.env.testDb, ...options });
}

const draftEdit = {
	...scope,
	expectedRevisionId: revisionId,
	summary: "The count now starts at two.",
	edits: [
		{
			path: "server.js",
			before: appFiles["server.js"],
			after: "export class App { count() { return 2; } }",
		},
	],
};

function setProposal(
	db: Fixture["db"],
	id: string,
	values: Partial<typeof osCollaborationProposals.$inferInsert>,
) {
	const proposals = osCollaborationProposals;
	return db.update(proposals).set(values).where(eq(proposals.id, id));
}

function setCurrentRevision(db: Fixture["db"], currentRevisionId: string) {
	const gadgets = osGadgets;
	return db
		.update(gadgets)
		.set({ currentRevisionId })
		.where(eq(gadgets.id, gadgetId));
}

async function revisionFiles(db: Fixture["db"], revisionId: string) {
	const code = await getOsGadgetCode(db, {
		organizationId: "org-1",
		revisionId,
	});
	return JSON.parse(code!.files) as Record<string, string>;
}

function appUser(
	{ router, env, context }: Fixture,
	options: UserContextOptions,
) {
	return createRouterClient(router, {
		interceptors: [workspaceTestRequest],
		context: userContext({
			organizationId: context.organizationId,
			...options,
			env,
		}),
	});
}

function internalClient(f: Fixture) {
	return appUser(f, { headers: { "X-Service-Binding": "true" } });
}

function viewerClient(f: Fixture) {
	return appUser(f, { sub: "user-2" });
}

it("tells an app who administers the workspace, and stops a session that outlives it", async () => {
	const { client, db } = await fixture();
	const admin = async () =>
		(await verifyWorkspaceAppSession(key, (await client.open(scope)).session))
			.workspaceAdmin;
	const setRole = (role: string) =>
		db
			.update(organizationMembers)
			.set({ role })
			.where(eq(organizationMembers.userId, "user-1"));
	expect(await admin()).toBe(false);
	await setRole("admin");
	expect(await admin()).toBe(true);
	const { session } = await client.open(scope);
	await setRole("member");
	await expect(client.call(countCall(session))).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
});

it("limits quarter goal reads to authorized callers and the selected quarter", async () => {
	const slot = "organization_goals";
	const f = await fixture({
		resourceGrants: [{ slot, operations: ["goals.read"] }],
		operations: [
			{
				name: "goals",
				description: "Read goals for a quarter",
				effect: "read",
				input: { type: "object" },
			},
		],
	});
	const id = crypto.randomUUID();
	const otherOrgGoal = crypto.randomUUID();
	const source = "https://metrics.example.test/quarter";
	await f.db.insert(organizations).values({
		id: "org-2",
		name: "Other fictional organization",
		slug: "other-fictional",
	});
	await f.db.insert(tediObjectives).values(
		[
			[id, "org-1"],
			[otherOrgGoal, "org-2"],
		].map(([id, orgId]) => ({
			id: id!,
			orgId: orgId!,
			title: "Reduce response time",
			accountableOwnerType: "user" as const,
			accountableOwnerId: "user-1",
			status: "completed" as const,
			createdAt: "2026-10-01",
			metric: {
				revision: crypto.randomUUID(),
				plan: {
					baseline: 12,
					baselineDate: "2026-10-01",
					target: 5,
					targetDate: "2026-12-31",
					unit: "hours",
					source,
				},
				readings: [
					{ date: "2027-01-01", value: 4 },
					{ date: "2026-12-31", value: 7 },
					{ date: "2026-10-01", value: 12 },
				].map((reading) => ({
					...reading,
					source,
					origin: "manual" as const,
					recordedAt: "2027-01-02T00:00:00Z",
				})),
			},
		})),
	);
	const sender = appUser(f, {
		sub: "user-1",
		permissions: ["os:read", "os:author", "tedis:read"],
	});
	await f.db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: "tedi-quarter",
		organizationId: "org-1",
		name: "Quarter helper",
		slug: "quarter-helper",
		scope: "personal",
		ownerUserId: "user-1",
		status: "active",
	});
	const context = apiKeyContext({ env: f.env, scopes: [] });
	context.authType = "tedi";
	context.tediId = "tedi-quarter";
	context.tediScopes = ["apps:read", "apps:write", "mcp:memory.read"];
	const tedi = createRouterClient(f.router, {
		context,
		interceptors: [workspaceTestRequest],
	});
	const internal = internalClient(f);
	for (const caller of [sender, tedi]) {
		expect(await caller.listOperations(scope)).toMatchObject({
			operations: [{ name: "goals", effect: "read" }],
		});
		const { session } = await caller.open(scope);
		await caller.invokeOperation({
			...scope,
			session,
			name: "goals",
			input: {},
		});
		const { callGrant } = (await f.fetch.mock.calls.at(-1)![0].json()) as {
			callGrant: string;
		};
		const args = { view: "list", quarter: "2026-Q4", offset: 0 };
		const read = {
			session,
			callGrant,
			slot,
			operation: "goals.read" as const,
			args,
		};
		expect(await internal.capability(read)).toMatchObject({
			goals: [
				{
					id,
					title: "Reduce response time",
					target: { value: 5 },
					actual: { value: 7, date: "2026-12-31", source },
					result: "missed",
				},
			],
			nextOffset: null,
		});
		await expectErrorCode(
			internal.capability({ ...read, callGrant: undefined }),
			"FORBIDDEN",
		);
		await expectErrorCode(
			internal.capability({ ...read, slot: "other" }),
			"FORBIDDEN",
		);
		await expectErrorCode(
			internal.capability({
				...read,
				args: { view: "selected", quarter: "2026-Q4", ids: [otherOrgGoal] },
			}),
			"NOT_FOUND",
		);
	}
	context.tediScopes = ["apps:read", "apps:write", "mcp:work.read"];
	const { session } = await tedi.open(scope);
	await tedi.invokeOperation({ ...scope, session, name: "goals", input: {} });
	const { callGrant } = (await f.fetch.mock.calls.at(-1)![0].json()) as {
		callGrant: string;
	};
	await expectErrorCode(
		internal.capability({
			session,
			callGrant,
			slot,
			operation: "goals.read",
			args: { view: "access" },
		}),
		"FORBIDDEN",
	);
});

it("returns the browser files without server code or README", async () => {
	const browserFiles = {
		"client.ts":
			'import { value } from "./data.js"; document.body.textContent = value;',
		"data.js": 'export const value = "Shared app opened";',
	};
	const { client } = await fixture({}, "org-1", {
		"server.js": appFiles["server.js"],
		"server.ts": "export class App { privateValue = 42; }",
		"README.md": "Private builder notes",
		...browserFiles,
	});
	const opened = await client.client(scope);
	expect(opened.client).toBe(browserFiles["client.ts"]);
	expect(opened.files).toEqual(browserFiles);
});

describe("workspace app operation discovery and invocation", () => {
	const operation = {
		name: "count",
		description: "Count cards matching a status",
		input: {
			type: "object",
			properties: { status: { type: "string", enum: ["open", "done"] } },
			required: ["status"],
			additionalProperties: false,
		},
		effect: "read",
		outputSlot: "sheet",
	};
	it("refuses undeclared methods, invalid input and forged sessions before runtime execution", async () => {
		const { client, fetch } = await fixture({ operations: [operation] });
		const { session } = await client.open(scope);
		const invoke = (input: unknown, name = "count", token = session) =>
			client.invokeOperation({ ...scope, session: token, name, input });
		await expectErrorCode(invoke({}, "secret"), "NOT_FOUND");
		await expectErrorCode(invoke({ status: "unknown" }), "BAD_REQUEST");
		await expectErrorCode(
			invoke({ status: "open" }, "count", "forged"),
			"FORBIDDEN",
		);
		expect(fetch).not.toHaveBeenCalled();
	});
	it("requires machine write access for invocation while permitting discovery without code in the same organization", async () => {
		const { env, router, fetch, db } = await fixture({
			operations: [operation],
		});
		const reader = createRouterClient(router, {
			interceptors: [workspaceTestRequest],
			context: apiKeyContext({ env, scopes: ["apps:read"] }),
		});
		const { session } = await reader.open(scope);
		await expectErrorCode(
			reader.invokeOperation({
				...scope,
				session,
				name: "count",
				input: { status: "open" },
			}),
			"FORBIDDEN",
		);
		// Discovery reads only the manifest; an older one declares no operations.
		await db
			.delete(osGadgetCode)
			.where(eq(osGadgetCode.revisionId, revisionId));
		expect(await reader.listOperations(scope)).toEqual({
			revisionId,
			operations: [operation],
		});
		const outsider = createRouterClient(router, {
			interceptors: [workspaceTestRequest],
			context: apiKeyContext({
				env,
				organizationId: "other-org",
				scopes: ["apps:read", "apps:write"],
			}),
		});
		await expectErrorCode(outsider.listOperations(scope), "NOT_FOUND");
		await db
			.update(osGadgetRevisions)
			.set({ manifest: JSON.stringify(manifest) })
			.where(eq(osGadgetRevisions.id, revisionId));
		expect(await reader.listOperations(scope)).toMatchObject({
			operations: [],
		});
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("workspace app runtime API admission", () => {
	it("asks users to republish an app whose stored manifest is invalid", async () => {
		const { client, db } = await fixture();
		await db
			.update(osGadgetRevisions)
			.set({ manifest: "{}" })
			.where(eq(osGadgetRevisions.id, revisionId));
		await expect(client.open(scope)).rejects.toMatchObject({
			code: "UNPROCESSABLE_CONTENT",
			message: "App revision data is invalid; republish the app",
		});
	});

	it("forwards the verified external agent identity despite forged arguments", async () => {
		const f = await fixture();
		const client = createRouterClient(f.router, {
			context: {
				...apiKeyContext({ env: f.env, scopes: ["apps:read"] }),
				externalAgentPrincipalId: "verified-agent",
				externalAgentSessionId: "verified-session",
			},
			interceptors: [workspaceTestRequest],
		});
		const { session } = await client.open(scope);
		const forgedCaller = {
			principal: { kind: "user", id: "owner" },
			actorUserId: "owner",
			role: "owner",
		};
		await client.call({ ...countCall(session), args: [forgedCaller] });
		const body = (await f.fetch.mock.calls[0]![0].json()) as {
			session: string;
			callGrant: string;
		};
		const signed = await verifyWorkspaceAppSession(key, body.session);
		expect(
			await verifyAppCallGrant(key, body.callGrant, signed.sessionId),
		).toMatchObject({ revisionId });
		expect(signed.principal).toEqual({
			kind: "external_agent",
			id: "verified-agent",
		});
		expect(signed.role).toBe("use");
		expect(signed.actorUserId).toBeUndefined();
	});
	it("records no run for a declared read that only read, and tells open screens about a change", async () => {
		const operation = (name: string, effect: string) => ({
			name,
			description: name,
			input: { type: "object" },
			effect,
		});
		const { client, db, fetch } = await fixture({
			operations: [operation("list", "read"), operation("add", "write")],
		});
		const { session } = await client.open(scope);
		const room = vi.fn(
			async (_request: Request) => new Response(null, { status: 204 }),
		);
		const binding = workerEnv.APP_DRAFT_ROOM;
		workerEnv.APP_DRAFT_ROOM = {
			getByName: () => ({ fetch: room }),
		} as unknown as typeof binding;
		const host = (headers: Record<string, string>, status = 200) =>
			fetch.mockResolvedValueOnce(
				Response.json(
					status === 200
						? []
						: { error: { code: "CONFLICT", message: "row_changed" } },
					{ status, headers },
				),
			);
		const call = (method: string) =>
			client.call({ ...scope, session, method, args: [] });
		const runs = async () =>
			(await db.select().from(osGadgetExecutions)).map(
				({ input, status }) => `${JSON.parse(input!).method} ${status}`,
			);
		const readOnly = { "X-Tedix-App-Read-Only": "1" };
		const changed = { "X-Tedix-App-Changed": "1" };
		try {
			host(readOnly);
			await call("list");
			expect(await runs()).toEqual([]);
			// The declaration alone is not enough: the host saw something else.
			host({});
			await call("list");
			expect(await runs()).toEqual(["list completed"]);
			// Nor is a quiet write: only a declared read may leave no run.
			host(readOnly);
			await call("add");
			expect(room).not.toHaveBeenCalled();
			host(changed);
			await call("add");
			host(changed, 409);
			await expect(call("list")).rejects.toMatchObject({ code: "CONFLICT" });
			expect((await runs()).sort()).toEqual([
				"add completed",
				"add completed",
				"list completed",
				"list failed",
			]);
			// Both changes are announced, the one that then failed too.
			expect(
				await Promise.all(
					room.mock.calls.map(async ([request]) => [
						new URL(request.url).pathname,
						await request.json(),
					]),
				),
			).toEqual([
				["/__internal/app-state", { appId: gadgetId }],
				["/__internal/app-state", { appId: gadgetId }],
			]);
		} finally {
			workerEnv.APP_DRAFT_ROOM = binding;
		}
	});
	it("dispatches a pinned invocation and records successful and failed calls", async () => {
		const f = await fixture();
		const { fetch, db } = f;
		const client = viewerClient(f);
		const { session } = await client.open(scope);
		expect(await client.call(countCall(session))).toEqual({
			result: { count: 1 },
		});
		const [completed] = await db.select().from(osGadgetExecutions);
		expect(completed).toMatchObject({
			gadgetId,
			revisionId,
			status: "completed",
			createdByKind: "user",
			createdById: "user-2",
			output: JSON.stringify({ count: 1 }),
		});
		const request = fetch.mock.calls[0]![0];
		expect(request.headers.get("X-Service-Binding")).toBe("true");
		const body = (await request.json()) as { session: string };
		expect(body).toMatchObject({ callId: completed!.id, method: "count" });
		expect(await verifyWorkspaceAppSession(key, body.session)).toMatchObject({
			organizationId: "org-1",
			...scope,
			revisionId,
			principal: { kind: "user", id: "user-2" },
			actorUserId: "user-2",
			role: "use",
			config: manifest.config,
			grants: manifest.resourceGrants,
		});
		// A published revision's code is read by the host, never sent per call.
		expect(body).not.toHaveProperty("files");

		const failures = [
			{
				reply: new Response("Unavailable", { status: 503 }),
				code: "BAD_GATEWAY",
			},
			{ reply: new Response("not JSON"), code: "BAD_GATEWAY" },
			{
				reply: Response.json(
					{ error: { code: "CONFLICT", message: "row_changed" } },
					{ status: 409 },
				),
				code: "CONFLICT",
				message: "row_changed",
			},
		];
		for (const { reply, code, message } of failures) {
			fetch.mockResolvedValueOnce(reply);
			await expect(client.call(countCall(session))).rejects.toMatchObject(
				message ? { code, message } : { code },
			);
			const { callId } = (await fetch.mock.calls.at(-1)![0].json()) as {
				callId: string;
			};
			const [failed] = await db
				.select()
				.from(osGadgetExecutions)
				.where(eq(osGadgetExecutions.id, callId));
			expect(failed).toMatchObject({
				status: "failed",
				output: null,
			});
			if (message) expect(failed!.error).toBe(message);
		}
		expect(await db.select().from(osGadgetExecutions)).toHaveLength(
			1 + failures.length,
		);
	});
	it("keeps private call data out of receipts while returning it to the caller", async () => {
		const { client, db, fetch } = await fixture({
			config: { version: 1, privateCallData: true },
		});
		const { session } = await client.open(scope);
		const call = { ...countCall(session), args: [{ reason: "Private input" }] };
		fetch.mockResolvedValueOnce(Response.json({ reason: "Private result" }));
		expect(await client.call(call)).toEqual({
			result: { reason: "Private result" },
		});
		fetch.mockResolvedValueOnce(
			Response.json(
				{ error: { code: "CONFLICT", message: "Private failure" } },
				{ status: 409 },
			),
		);
		await expectErrorCode(client.call(call), "CONFLICT");
		const receipts = await db.select().from(osGadgetExecutions);
		expect(receipts).toHaveLength(2);
		for (const { input, output } of receipts) {
			expect(JSON.parse(input!)).toEqual({ method: "count" });
			expect(output).toBeNull();
		}
		expect(receipts.find(({ status }) => status === "failed")?.error).toBe(
			"Workspace app call failed",
		);
	});
	it("lists and deletes server.js storage only for a signed-in builder, and audits the delete", async () => {
		const { router, env, client, fetch, db } = await fixture();
		fetch.mockResolvedValueOnce(Response.json({ items: [], nextAfter: null }));
		fetch.mockResolvedValueOnce(Response.json({ deleted: true }));
		for (const context of [
			userContext({ env, sub: "user-2" }),
			apiKeyContext({ env, scopes: ["apps:read", "apps:write"] }),
		]) {
			const refused = createRouterClient(router, {
				context,
				interceptors: [workspaceTestRequest],
			});
			await expectErrorCode(refused.listStorage(scope), "FORBIDDEN");
			await expectErrorCode(
				refused.deleteStorage({ ...scope, key: "n" }),
				"FORBIDDEN",
			);
		}
		expect(fetch).not.toHaveBeenCalled();
		await client.listStorage({ ...scope, prefix: "n" });
		const sent = (await fetch.mock.calls[0]![0].json()) as { session: string };
		expect(sent).toMatchObject({ operation: "list", prefix: "n" });
		expect(sent).not.toHaveProperty("files");
		expect(await verifyWorkspaceAppSession(key, sent.session)).toMatchObject({
			role: "build",
			revisionId,
			principal: { kind: "user", id: "user-1" },
		});
		await client.deleteStorage({ ...scope, key: "n" });
		expect(await fetch.mock.calls[1]![0].json()).toMatchObject({
			operation: "delete",
			key: "n",
		});
		expect(
			(await db.select().from(auditDeliveryOutbox))
				.filter((row) => row.action === "os.app_storage.deleted")
				.map((row) => ({
					actor: row.actorId,
					resource: row.resourceId,
					key: (row.metadata as { key?: string } | null)?.key,
				})),
		).toEqual([{ actor: "user-1", resource: gadgetId, key: "n" }]);
	});
	it("returns BAD_GATEWAY for unreadable storage replies or invalid operation results", async () => {
		const { client, fetch } = await fixture();
		fetch.mockResolvedValueOnce(new Response("not JSON"));
		await expectErrorCode(client.listStorage(scope), "BAD_GATEWAY");
		fetch.mockResolvedValueOnce(Response.json({}));
		await expectErrorCode(client.listStorage(scope), "BAD_GATEWAY");
		fetch.mockResolvedValueOnce(Response.json({}));
		await expectErrorCode(
			client.deleteStorage({ ...scope, key: "n" }),
			"BAD_GATEWAY",
		);
	});
	it("rejects another tenant, workspace, app, caller and invalid sessions before dispatch", async () => {
		const f = await fixture();
		const { client, db, fetch } = f;
		const { session } = await client.open(scope);
		const otherTenant = appUser(f, {
			organizationId: "org-2",
			sub: "stranger",
			permissions: ["os:read"],
		});
		await expectErrorCode(otherTenant.open(scope), "FORBIDDEN");
		await expectErrorCode(
			viewerClient(f).call(countCall(session)),
			"FORBIDDEN",
		);
		await expectErrorCode(
			client.call({ ...countCall(session), workspaceId: previewId }),
			"NOT_FOUND",
		);
		await db.insert(osGadgets).values({
			...appOwner,
			id: previewId,
			workspaceId,
			name: "Other",
			currentRevisionId: revisionId,
		});
		await expectErrorCode(
			client.call({ ...countCall(session), gadgetId: previewId }),
			"FORBIDDEN",
		);
		const {
			expiresAt: _expiresAt,
			sessionId: _sessionId,
			readMethods: _readMethods,
			...claims
		} = await verifyWorkspaceAppSession(key, session);
		const wrongActor = await mintWorkspaceAppSession(key, {
			...claims,
			actorUserId: "another-user",
		});
		await expectErrorCode(
			client.call(countCall(wrongActor.token)),
			"FORBIDDEN",
		);
		const forged = await mintWorkspaceAppSession("fictional-forged-key", {
			...claims,
			role: "owner",
		});
		await expectErrorCode(client.call(countCall(forged.token)), "FORBIDDEN");
		await expect(
			internalClient(f).capability({
				session: forged.token,
				operation: "outputs.read",
				slot: "sheet",
				args: null,
			}),
		).rejects.toThrow();
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(Date.now() + 301_000);
			await expectErrorCode(client.call(countCall(session)), "FORBIDDEN");
		} finally {
			vi.useRealTimers();
		}
		expect(fetch).not.toHaveBeenCalled();
		expect(await db.select().from(osGadgetExecutions)).toEqual([]);
	});
	it("denies preview to use-only callers and machine read scopes", async () => {
		const { router, env } = await fixture();
		for (const context of [
			userContext({
				env,
				sub: "user-2",
				permissions: ["os:read", "os:author"],
			}),
			apiKeyContext({ env, scopes: ["apps:read"] }),
		]) {
			const reader = createRouterClient(router, {
				context,
				interceptors: [workspaceTestRequest],
			});
			await expectErrorCode(
				reader.preview({ ...scope, revisionId, previewId }),
				"FORBIDDEN",
			);
		}
	});
	it("keeps capability and trace writes behind the service boundary", async () => {
		const { client } = await fixture();
		const { session } = await client.open(scope);
		await expectErrorCode(
			client.capability({
				session,
				operation: "outputs.read",
				slot: "sheet",
				args: null,
			}),
			"UNAUTHORIZED",
		);
		await expectErrorCode(
			client.recordTail({
				...scope,
				organizationId: "org-1",
				tailId: crypto.randomUUID(),
				revisionId,
				events: [],
			}),
			"UNAUTHORIZED",
		);
	});
	it("requires a granted, bound connection slot", async () => {
		const connectionGrants = [
			{ slot: "calendar", operations: ["connections.call"] },
		];
		const f = await fixture({ resourceGrants: connectionGrants });
		const { session } = await f.client.open(scope);
		const internal = internalClient(f);
		const request = {
			session,
			operation: "connections.call" as const,
			slot: "calendar",
			args: null,
		};
		await expectErrorCode(internal.capability(request), "NOT_FOUND");
		await expectErrorCode(
			internal.capability({ ...request, slot: "another-slot" }),
			"FORBIDDEN",
		);
	});
	it("links app traces to the exact call and never to foreign or non-call receipts", async () => {
		const f = await fixture();
		const { db } = f;
		const { session } = await f.client.open(scope);
		await f.client.call(countCall(session));
		const [call] = await db.select().from(osGadgetExecutions);
		const internal = internalClient(f);
		const trace = {
			...scope,
			organizationId: "org-1",
			revisionId,
			tailId: crypto.randomUUID(),
			callId: call!.id,
			events: [{ outcome: "ok", logs: [{ level: "info", message: "hello" }] }],
		};
		for (const overrides of [
			{ organizationId: "org-2" },
			{ workspaceId: previewId },
		])
			expect(await internal.recordTail({ ...trace, ...overrides })).toEqual({
				recorded: false,
			});
		expect(await db.select().from(osGadgetExecutions)).toEqual([call]);
		expect(await internal.recordTail(trace)).toEqual({ recorded: true });
		expect(await internal.recordTail(trace)).toEqual({ recorded: true });
		const rows = await db.select().from(osGadgetExecutions);
		expect(rows).toHaveLength(2);
		expect(
			JSON.parse(rows.find((row) => row.id === trace.tailId)!.output!),
		).toEqual({ callId: call!.id, events: trace.events });
		const expectUnlinked = async (callId: string) => {
			const tailId = crypto.randomUUID();
			expect(await internal.recordTail({ ...trace, tailId, callId })).toEqual({
				recorded: true,
			});
			const [row] = await db
				.select()
				.from(osGadgetExecutions)
				.where(eq(osGadgetExecutions.id, tailId));
			expect(JSON.parse(row!.output!)).toEqual({ events: trace.events });
		};
		await expectUnlinked(trace.tailId);
		await db.insert(organizations).values({
			id: "org-2",
			name: "Other organization",
			slug: "org-2",
		});
		for (const overrides of [
			{ organizationId: "org-2" },
			{ workspaceId: previewId },
			{ gadgetId: previewId },
			{ revisionId: previewId },
		]) {
			await db
				.update(osGadgetExecutions)
				.set(overrides)
				.where(eq(osGadgetExecutions.id, call!.id));
			await expectUnlinked(call!.id);
			await db
				.update(osGadgetExecutions)
				.set({ organizationId: "org-1", workspaceId, gadgetId, revisionId })
				.where(eq(osGadgetExecutions.id, call!.id));
		}
	});
	async function browserErrorsFixture() {
		const { db, router, env } = await fixture();
		const limit = vi.fn(async () => ({ success: true }));
		const reader = createRouterClient(router, {
			interceptors: [workspaceTestRequest],
			context: {
				...userContext({ env, sub: "user-2" }),
				rateLimiter: { limit },
			} as ReturnType<typeof userContext>,
		});
		const { session } = await reader.open(scope);
		const report = (
			errors: Parameters<typeof reader.reportClientErrors>[0]["errors"],
			token = session,
		) => reader.reportClientErrors({ ...scope, session: token, errors });
		const receipts = () =>
			db
				.select()
				.from(osGadgetExecutions)
				.where(eq(osGadgetExecutions.createdById, "workspace-app-client"));
		return { db, reader, limit, report, receipts };
	}

	it("admits, rate limits and caps browser error receipts for the failing revision", async () => {
		const { db, reader, limit, report, receipts } =
			await browserErrorsFixture();
		const error = [{ kind: "error" as const, message: "x" }];
		limit.mockResolvedValueOnce({ success: false });
		await expectErrorCode(report(error), "TOO_MANY_REQUESTS");
		await expectErrorCode(report(error, "not-a-session"), "FORBIDDEN");
		await report([
			{ kind: "error", message: "boom for viewer@example.com", line: 7 },
			{ kind: "error", message: "boom again", line: 7 },
		]);
		await report([{ kind: "error", message: "boom", line: 7 }]);
		const rows = await receipts();
		expect(rows).toHaveLength(1);
		const [receipt] = rows;
		expect(receipt).toMatchObject({ status: "failed", gadgetId, revisionId });
		expect(JSON.parse(receipt!.output!)).toMatchObject({
			kind: "error",
			line: 7,
			count: 3,
		});
		expect(JSON.stringify(receipt)).not.toContain("viewer@example.com");
		expect(JSON.stringify(receipt)).not.toContain("user-2");
		expect(await reader.clientErrorStatus(scope)).toMatchObject({
			failingSinceRevision: 1,
		});
		// 20 distinct lines is the cap per revision; later ones are dropped.
		for (let line = 100; line < 130; line += 10)
			await report(
				Array.from({ length: 10 }, (_, i) => ({
					kind: "console" as const,
					message: "x",
					line: line + i,
				})),
			);
		expect(await receipts()).toHaveLength(20);
		await db
			.update(osGadgetExecutions)
			.set({ revision: 0 })
			.where(eq(osGadgetExecutions.createdById, "workspace-app-client"));
		expect(await reader.clientErrorStatus(scope)).toMatchObject({
			failingSinceRevision: null,
		});
		// A gap breaks the failing streak; the query suite covers large histories.
		await db
			.update(osGadgetRevisions)
			.set({ revision: 4 })
			.where(eq(osGadgetRevisions.id, revisionId));
		await db.insert(osGadgetExecutions).values(
			[1, 3, 4].map((revision) => ({
				...receipt!,
				id: crypto.randomUUID(),
				revision,
			})),
		);
		expect(await reader.clientErrorStatus(scope)).toMatchObject({
			failingSinceRevision: 3,
		});
	});
	it("counts both concurrent first reports in a single receipt", async () => {
		const { report, receipts } = await browserErrorsFixture();
		const same = [{ kind: "error" as const, message: "x", line: 7 }];
		await Promise.all([report(same), report(same)]);
		const rows = await receipts();
		expect(rows).toHaveLength(1);
		expect(JSON.parse(rows[0]!.output!)).toMatchObject({ count: 2 });
	});
});

describe("workspace app runtime API under attack", () => {
	const outputId = "77777777-7777-4777-8777-777777777777";
	const outputRevisionId = "88888888-8888-4888-8888-888888888888";
	const otherGadgetId = "99999999-9999-4999-8999-999999999999";
	const document = {
		kind: "document",
		blocks: [{ type: "paragraph", text: "Granted content" }],
	};

	async function collaborator(f: Fixture, role: "use" | "build" = "use") {
		await f.db.insert(osWorkspaceCollaborators).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			userId: "outside",
		});
		await f.db.insert(osWorkspaceAccessEdges).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			targetUserId: "outside",
			kind: "user",
			edgeKey: "user:user-1",
			sharerUserId: "user-1",
			role,
		});
		return createRouterClient(f.router, {
			interceptors: [workspaceTestRequest],
			context: userContext({
				env: f.env,
				sub: "outside",
				organizationId: "org-other",
			}),
		});
	}

	it("serves only client code and granted sourceless Outputs to a cross-org collaborator", async () => {
		const f = await outputFixture();
		const outside = await collaborator(f);
		const opened = await outside.client(scope);
		expect(opened).toMatchObject({
			role: "use",
			revisionId,
			client: appFiles["client.js"],
		});
		expect(JSON.stringify(opened)).not.toContain("server.js");
		expect(JSON.stringify(opened)).not.toContain(appFiles["server.js"]);
		const read = { ...scope, session: opened.session, slot: "sheet" };
		expect(await outside.readOutput(read)).toMatchObject(document);
		await outside.call(countCall(opened.session));
		expect(f.fetch).toHaveBeenCalledOnce();
		await expectErrorCode(
			outside.readOutput({ ...read, slot: "ungranted" }),
			"FORBIDDEN",
		);
		await expectErrorCode(f.client.readOutput(read), "FORBIDDEN");
		await expectErrorCode(
			outside.readOutput({ ...read, session: read.session + "x" }),
			"FORBIDDEN",
		);
		await f.db.delete(osWorkspaceAccessEdges);
		await expectErrorCode(outside.client(scope), "FORBIDDEN");
		await expectErrorCode(outside.readOutput(read), "FORBIDDEN");
	});

	it("denies cross-org Output reads with absent, malformed or sourced envelopes", async () => {
		const f = await outputFixture();
		const outside = await collaborator(f);
		const { session } = await outside.client(scope);
		for (const accessEnvelope of [
			null,
			"invalid",
			JSON.stringify({
				version: 1,
				sources: [
					{
						workspaceId,
						workspaceResourceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
						providerId: "notion",
						connectionScope: "tenant",
						resourceType: "page",
						providerResourceId: "page-1",
						requiredScopes: [],
						operations: ["read"],
					},
				],
			}),
		]) {
			await f.outputs.tenant
				.update(osOutputRevisions)
				.set({ accessEnvelope })
				.where(eq(osOutputRevisions.id, outputRevisionId));
			await expectErrorCode(
				outside.readOutput({ ...scope, session, slot: "sheet" }),
				"FORBIDDEN",
			);
			await expectErrorCode(f.internal.capability(read(session)), "FORBIDDEN");
		}
	});

	it("rechecks grants, role, revision, expiry and workspace binding on browser Output reads", async () => {
		const f = await outputFixture({}, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
		const outside = await collaborator(f, "build");
		const { session, role } = await outside.client(scope);
		expect(role).toBe("build");
		const readBrowser = (token: string) =>
			outside.readOutput({ ...scope, session: token, slot: "sheet" });
		await expectErrorCode(readBrowser(session), "NOT_FOUND");
		const internalSession = await f.client.open(scope);
		await expectErrorCode(
			f.internal.capability(read(internalSession.session)),
			"NOT_FOUND",
		);
		await f.outputs.tenant
			.update(osOutputs)
			.set({ workspaceId })
			.where(eq(osOutputs.id, outputId));
		await f.db
			.update(workspaceOutputIndex)
			.set({ workspaceId })
			.where(eq(workspaceOutputIndex.outputId, outputId));
		await f.db.update(osWorkspaceAccessEdges).set({ role: "use" });
		await expectErrorCode(readBrowser(session), "FORBIDDEN");
		const current = await outside.client(scope);
		expect(await readBrowser(current.session)).toMatchObject(document);
		await f.db
			.update(osGadgetRevisions)
			.set({
				manifest: JSON.stringify({ ...manifest, resourceGrants: [] }),
			})
			.where(eq(osGadgetRevisions.id, revisionId));
		await expectErrorCode(readBrowser(current.session), "FORBIDDEN");
		await f.db
			.update(osGadgetRevisions)
			.set({ manifest: JSON.stringify(manifest) })
			.where(eq(osGadgetRevisions.id, revisionId));
		await setCurrentRevision(f.db, otherGadgetId);
		await expectErrorCode(readBrowser(current.session), "FORBIDDEN");
		await expectErrorCode(
			f.internal.capability(read(internalSession.session)),
			"FORBIDDEN",
		);
		await setCurrentRevision(f.db, revisionId);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(Date.now() + 301_000);
			await expectErrorCode(readBrowser(current.session), "FORBIDDEN");
		} finally {
			vi.useRealTimers();
		}
	});

	const outputGrants = (...operations: string[]) => ({
		resourceGrants: [{ slot: "sheet", operations }],
	});
	const readWrite = outputGrants("outputs.read", "outputs.write");

	async function outputFixture(
		grants: Record<string, unknown> = {},
		outputWorkspaceId = workspaceId,
		content:
			| typeof document
			| { kind: "sheet"; columns: string[]; rows: string[][] } = document,
	) {
		const f = await fixture(grants);
		await saveNewOutput(
			f.db,
			{
				...appOwner,
				id: outputId,
				workspaceId: outputWorkspaceId,
				kind: content.kind,
				title: "Granted Output",
				currentRevisionId: outputRevisionId,
			},
			{
				...appOwner,
				id: outputRevisionId,
				outputId,
				revision: 1,
				content: JSON.stringify(content),
				accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
			},
		);
		await f.db.insert(osWorkspaceResources).values({
			...appOwner,
			id: crypto.randomUUID(),
			workspaceId,
			slot: "sheet",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "output",
			providerResourceId: outputId,
			name: "Granted Output",
		});
		return { ...f, internal: internalClient(f) };
	}

	it("offers sign-off only to people who can open the document and notifies the next one", async () => {
		const f = await outputFixture({
			resourceGrants: [
				{ slot: "sheet", operations: ["outputs.read", "outputs.signoff"] },
			],
		});
		await f.db.insert(organizationMembers).values({
			id: "member-3",
			organizationId: "org-1",
			userId: "user-3",
			email: "user3@example.test",
			name: "User 3",
			role: "member",
			status: "active",
		});
		const { session } = await f.client.open(scope);
		const signoff = (args: Record<string, unknown>) =>
			f.internal.capability({
				session,
				operation: "outputs.signoff",
				slot: "sheet",
				args,
			});
		expect(await signoff({ action: "people" })).toMatchObject({
			people: [{ id: "user-1" }, { id: "user-3" }],
			mayStart: true,
		});
		const ask = { action: "ask", appName: "Sign-off" };
		await expectErrorCode(signoff({ ...ask, userId: "user-2" }), "FORBIDDEN");
		expect(await signoff({ ...ask, userId: "user-3" })).toEqual({
			asked: true,
		});
		expect(await f.db.select().from(outputCommentNotices)).toMatchObject([
			{ userId: "user-3", mentioned: true },
		]);
		await f.db
			.update(osWorkspaces)
			.set({ visibility: "private", ownerUserId: "user-1" });
		expect(await signoff({ action: "people" })).toMatchObject({
			people: [{ id: "user-1" }],
		});
	});

	it("sends only selected programme contacts for the reviewed public revision", async () => {
		const f = await outputFixture({
			resourceGrants: [
				{ slot: "sheet", operations: ["outputs.notice"] },
				{ slot: "contacts", operations: ["outputs.read"] },
			],
		});
		const contactsId = crypto.randomUUID();
		const contactsRevision = crypto.randomUUID();
		const latestRevision = crypto.randomUUID();
		const shareId = crypto.randomUUID();
		const accessEnvelope = JSON.stringify({ version: 1, sources: [] });
		const now = Date.now();
		const date = (secondsAgo: number) =>
			new Date(now - secondsAgo * 1000).toISOString();
		await f.outputs.tenant
			.update(osOutputRevisions)
			.set({ createdAt: date(60) })
			.where(eq(osOutputRevisions.id, outputRevisionId));
		expect(
			await saveOutputRevision(f.db, {
				...appOwner,
				id: latestRevision,
				outputId,
				expectedRevision: 1,
				accessEnvelope,
				content: JSON.stringify({
					kind: "document",
					blocks: [{ type: "paragraph", text: "New venue" }],
				}),
			}),
		).toMatchObject({ ok: true });
		await f.db.insert(osShareLinks).values({
			...appOwner,
			id: shareId,
			publicId: "FictionalPublicShareId",
			resourceType: "output",
			resourceId: outputId,
			tokenHash: "fictional-programme-token",
			createdAt: date(30),
		});
		await saveNewOutput(
			f.db,
			{
				...appOwner,
				id: contactsId,
				workspaceId,
				kind: "sheet",
				title: "Private contacts",
				currentRevisionId: contactsRevision,
			},
			{
				...appOwner,
				id: contactsRevision,
				outputId: contactsId,
				revision: 1,
				accessEnvelope,
				content: JSON.stringify(
					canonicalizeOutputContent({
						kind: "sheet",
						columns: ["Name", "Email", "Role", "Dietary", "Access"],
						rows: [
							["Ada Guest", "ada@example.test", "guest", "Private diet", ""],
							["Jo Helper", "jo@example.test", "helper", "", "Private access"],
							["Lee Guest", "lee@example.test", "guest", "", ""],
						],
					}),
				),
			},
		);
		await f.db.insert(osWorkspaceResources).values({
			...appOwner,
			id: crypto.randomUUID(),
			workspaceId,
			slot: "contacts",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "output",
			providerResourceId: contactsId,
			name: "Private contacts",
		});
		const send = vi.fn(async (_message: unknown) => ({
			messageId: "fictional-message",
		}));
		send.mockRejectedValueOnce(
			new Error("Test transport refused first message"),
		);
		Object.assign(f.env, {
			EMAIL: { send },
			SHARE_EMAIL_FROM: "sender@example.test",
		});
		const { session } = await f.client.open(scope);
		const notice = (args: object) =>
			f.internal.capability({
				session,
				operation: "outputs.notice",
				slot: "sheet",
				args: { contactsSlot: "contacts", ...args },
			});
		const review = {
			shareId,
			programmeRevision: latestRevision,
			contactsRevision,
		};
		const preview = await notice({ action: "review" });
		expect(preview).toMatchObject({
			status: "review",
			review,
			before: "Granted content",
			after: "New venue",
			contacts: [
				{ name: "Ada Guest", email: "ada@example.test", role: "guest" },
				{ name: "Jo Helper", email: "jo@example.test", role: "helper" },
				{ name: "Lee Guest", email: "lee@example.test", role: "guest" },
			],
		});
		expect(JSON.stringify(preview)).not.toMatch(/Private diet|Private access/);
		const request = {
			action: "send",
			review,
			emails: ["jo@example.test", "ada@example.test"],
		};
		await expect(
			notice({
				...request,
				review: { ...review, programmeRevision: outputRevisionId },
			}),
		).resolves.toEqual({ status: "changed" });
		await expectErrorCode(
			notice({ ...request, emails: ["unknown@example.test"] }),
			"BAD_REQUEST",
		);
		Object.assign(f.env, { TEDIX_LOCAL_DEMO_ENABLED: "true" });
		await expect(notice(request)).resolves.toEqual({ status: "disabled" });
		expect(send).not.toHaveBeenCalled();

		Object.assign(f.env, { TEDIX_LOCAL_DEMO_ENABLED: "false" });
		await expect(notice(request)).resolves.toEqual({
			status: "results",
			results: [
				{ email: "jo@example.test", status: "unconfirmed" },
				{ email: "ada@example.test", status: "sent" },
			],
		});
		const message = {
			from: "sender@example.test",
			subject: "The programme has changed",
			text: "See the latest programme: https://fictional.os.example.test/s/FictionalPublicShareId",
		};
		expect(send.mock.calls).toEqual([
			[{ ...message, to: ["jo@example.test"] }],
			[{ ...message, to: ["ada@example.test"] }],
		]);
		f.fetch.mockResolvedValueOnce(Response.json(preview));
		await expect(
			f.client.call({
				...scope,
				session,
				method: "review",
				args: [request],
			}),
		).resolves.toEqual({ result: preview });
		const [execution] = await f.db.select().from(osGadgetExecutions);
		expect(execution).toMatchObject({
			input: '{"method":"review"}',
			output: null,
		});
	});

	const write = (session: string, expectedRevision = 1) => ({
		session,
		operation: "outputs.write" as const,
		slot: "sheet",
		args: {
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: `Edit ${expectedRevision}` }],
			},
			expectedRevision,
		},
	});
	const read = (session: string) => ({
		session,
		operation: "outputs.read" as const,
		slot: "sheet",
		args: null,
	});

	it("resolves a saved workspace file version without an individual binding or file body", async () => {
		const f = await outputFixture({
			resourceGrants: [
				{ slot: "workspace_files", operations: ["outputs.versions"] },
			],
		});
		const { session } = await f.client.open(scope);
		const versions = {
			session,
			operation: "outputs.versions" as const,
			slot: "workspace_files",
		};
		const file = {
			outputId,
			revisionId: outputRevisionId,
			revision: 1,
			title: "Granted Output",
			folder: null,
			kind: "document",
			status: "active",
		};
		expect(
			await f.internal.capability({ ...versions, args: { view: "list" } }),
		).toEqual({ files: [file], nextOffset: null });
		expect(
			await f.internal.capability({
				...versions,
				args: {
					view: "resolve",
					files: [
						{ outputId, revisionId: outputRevisionId },
						{ outputId: crypto.randomUUID(), revisionId: outputRevisionId },
					],
				},
			}),
		).toEqual({ files: [file], nextOffset: null });
		await expectErrorCode(
			f.internal.capability({
				...versions,
				slot: "sheet",
				args: { view: "list" },
			}),
			"FORBIDDEN",
		);

		const pins = () => f.db.select().from(osGadgetOutputPins);
		const pin = {
			view: "pin",
			files: [
				{ outputId, revisionId: outputRevisionId },
				{ outputId, revisionId: crypto.randomUUID() },
			],
		};
		const viewer = await viewerClient(f).open(scope);
		await expectErrorCode(
			f.internal.capability({
				...versions,
				session: viewer.session,
				args: pin,
			}),
			"FORBIDDEN",
		);
		expect(await pins()).toEqual([]);
		for (let attempt = 0; attempt < 2; attempt++)
			expect(await f.internal.capability({ ...versions, args: pin })).toEqual({
				files: [file],
				nextOffset: null,
			});
		expect(await pins()).toMatchObject([
			{ gadgetId, outputId, revisionId: outputRevisionId },
		]);
	});

	it("reads a granted Output beyond 200 resources and returns NOT_FOUND for a missing slot", async () => {
		const f = await outputFixture({
			resourceGrants: ["sheet", "missing"].map((slot) => ({
				slot,
				operations: ["outputs.read"],
			})),
		});
		for (let index = 0; index < 200; index++) {
			const slot = `earlier-${index}`;
			await f.db.insert(osWorkspaceResources).values({
				...appOwner,
				id: crypto.randomUUID(),
				workspaceId,
				slot,
				providerId: "notion",
				connectionScope: "tenant",
				resourceType: "page",
				providerResourceId: slot,
				name: `Earlier resource ${index}`,
			});
		}
		const { session } = await f.client.open(scope);
		const browserRead = (slot: string) =>
			f.client.readOutput({ ...scope, session, slot });
		const capabilityRead = (slot: string) =>
			f.internal.capability({ ...read(session), slot });

		expect(await browserRead("sheet")).toMatchObject(document);
		expect(await capabilityRead("sheet")).toMatchObject({
			output: { id: outputId },
			revision: { content: document },
		});
		await expectErrorCode(browserRead("missing"), "NOT_FOUND");
		await expectErrorCode(capabilityRead("missing"), "NOT_FOUND");
	});

	it.each([
		{
			name: "membership deactivation",
			user: "2",
			change: { status: "deactivated" },
		},
		{ name: "builder role downgrade", user: "1", change: { role: "viewer" } },
	])("revokes call and Output access after $name", async ({ user, change }) => {
		const f = await outputFixture(readWrite);
		const caller = appUser(f, { sub: "user-" + user });
		const { session } = await caller.open(scope);
		const { internal } = f;
		const builder = user === "1";
		const before = builder ? write(session) : read(session);
		const after = builder ? write(session, 2) : before;
		expect(await internal.capability(before)).toMatchObject(
			builder ? { ok: true } : { output: { id: outputId } },
		);
		await f.db
			.update(organizationMembers)
			.set(change)
			.where(eq(organizationMembers.id, "member-" + user));
		await expectErrorCode(caller.call(countCall(session)), "FORBIDDEN");
		await expectErrorCode(internal.capability(after), "FORBIDDEN");
		expect(f.fetch).not.toHaveBeenCalled();
		expect(
			await f.outputs.tenant.select().from(osOutputRevisions),
		).toHaveLength(builder ? 2 : 1);
	});

	it("allows a use session only granted Output reads", async () => {
		const f = await outputFixture(readWrite);
		const { session } = await viewerClient(f).open(scope);
		const { internal } = f;
		const { sessionId } = await verifyWorkspaceAppSession(key, session);
		const callGrant = await mintAppCallGrant(key, {
			sessionId,
			role: "use",
			revisionId,
		});
		expect(
			await internal.capability({ ...read(session), callGrant }),
		).toMatchObject({
			output: { id: outputId },
		});
		await expectErrorCode(
			internal.capability({ ...read(session), slot: "ungranted" }),
			"FORBIDDEN",
		);
		await expectErrorCode(internal.capability(write(session)), "FORBIDDEN");
		for (const operation of [
			"skills.run",
			"connections.call",
			"outputs.notice",
		] as const)
			await expectErrorCode(
				internal.capability({ ...read(session), operation }),
				"FORBIDDEN",
			);

		const machine = createRouterClient(f.router, {
			interceptors: [workspaceTestRequest],
			context: apiKeyContext({ env: f.env, scopes: ["apps:read"] }),
		});
		const machineSession = await machine.open(scope);
		await expectErrorCode(
			internal.capability(read(machineSession.session)),
			"FORBIDDEN",
		);

		const wrongRevision = await mintAppCallGrant(key, {
			sessionId,
			role: "use",
			revisionId: otherGadgetId,
		});
		await expectErrorCode(
			internal.capability({ ...read(session), callGrant: wrongRevision }),
			"FORBIDDEN",
		);
	});

	it("keeps preview sessions read-only even for a builder with a write grant", async () => {
		const f = await outputFixture(readWrite);
		const { session } = await f.client.preview({
			...scope,
			revisionId,
			previewId,
		});
		const { internal } = f;
		expect(await internal.capability(read(session))).toMatchObject({
			output: { id: outputId },
		});
		await expectErrorCode(internal.capability(write(session)), "FORBIDDEN");
	});

	it("announces committed publications once to authorized followers in Inbox", async () => {
		const f = await outputFixture(readWrite);
		const { session } = await f.client.open(scope);
		const inbox = (userId: string) =>
			createRouterClient(workspaceUnreadRouter, {
				context: userContext({
					env: f.env,
					sub: userId,
					userId,
					permissions: ["os:read"],
				}),
				interceptors: [workspaceTestRequest],
			});
		await f.db.insert(organizationMembers).values({
			id: "member-3",
			organizationId: appOwner.organizationId,
			userId: "user-3",
			email: "user3@example.test",
			role: "member",
			status: "active",
		});
		const follower = inbox("user-2");
		const bystander = inbox("user-3");
		const target = { type: "file", id: outputId, workspaceId } as const;
		await follower.setResourceNews({ target, choice: "follow" });
		await bystander.markRead({ workspaceId, target: { type: "visit" } });
		await savePushConfig(
			f.db,
			{ organizationId: appOwner.organizationId, userId: "user-2" },
			"preferences",
			{ mutedProjectIds: [], mutedWorkspaceIds: [workspaceId] },
		);
		const first = {
			passage: "Keep access logs for 14 days.",
			effectiveDate: "2027-03-01",
		};
		const second = {
			passage: "Keep access logs for 10 days.",
			effectiveDate: "2027-04-01",
		};
		const publish = (expectedRevision: number, readerNotice: typeof first) => {
			const input = write(session, expectedRevision);
			return f.internal.capability({
				...input,
				args: {
					...input.args,
					content: {
						kind: "document",
						blocks: [{ type: "paragraph", text: readerNotice.passage }],
					},
					readerNotice,
				},
			});
		};
		await expect(publish(1, first)).resolves.toMatchObject({ ok: true });
		await expectErrorCode(publish(1, first), "CONFLICT");
		await expect(publish(2, second)).resolves.toMatchObject({ ok: true });
		await f.outputs.runtime.refreshOutputProjection(
			{ organizationId: appOwner.organizationId, workspaceId },
			outputId,
		);
		const notices = async () =>
			(await follower.list({})).groups.flatMap(({ items }) => items);
		const both = await notices();
		expect(both.map(({ readerNotice }) => readerNotice)).toEqual([
			second,
			first,
		]);
		expect((await bystander.list({})).total).toBe(0);
		await follower.markInboxUpdatesRead({
			updates: [inboxUpdateRef(both[0]!, workspaceId)],
		});
		expect(
			await getWorkspaceReadMarker(
				f.db,
				{
					organizationId: appOwner.organizationId,
					userId: "user-2",
				},
				workspaceId,
			),
		).toMatchObject({ inboxReads: { [both[0]!.id]: Number(both[0]!.id) } });
		expect((await notices()).map(({ readerNotice }) => readerNotice)).toEqual([
			first,
		]);
		await follower.setResourceNews({ target, choice: "mute" });
		expect(await notices()).toEqual([]);
		await follower.setResourceNews({ target, choice: "follow" });
		await expect(publish(3, first)).resolves.toMatchObject({ ok: true });
		expect((await notices()).map(({ readerNotice }) => readerNotice)).toEqual([
			first,
		]);
		await f.db
			.update(osWorkspaces)
			.set({ visibility: "private", ownerUserId: "user-1" })
			.where(eq(osWorkspaces.id, workspaceId));
		expect(await notices()).toEqual([]);
	});

	it("lets a patch grant patch a granted Output but never write its whole body", async () => {
		const f = await outputFixture(
			outputGrants("outputs.read", "outputs.patch"),
		);
		const { session } = await f.client.open(scope);
		const { internal } = f;
		const patch = {
			session,
			operation: "outputs.patch" as const,
			slot: "sheet",
			args: {
				kind: "document",
				ops: [
					{
						op: "replace",
						index: 0,
						block: { type: "paragraph", text: "Edited by the app" },
					},
				],
				expectedRevision: 1,
			},
		};
		expect(await internal.capability(patch)).toMatchObject({
			revision: { revision: 2 },
		});
		await expectErrorCode(internal.capability(write(session, 2)), "FORBIDDEN");
		await expectErrorCode(
			internal.capability({
				...patch,
				args: {
					kind: "sheet",
					startRow: 0,
					startColumn: 0,
					cells: [["x"]],
					expectedRevision: 2,
				},
			}),
			"BAD_REQUEST",
		);
	});

	it("reads committed sheet saves despite a stale index and rejects stale writes", async () => {
		const sheet = {
			kind: "sheet" as const,
			columns: ["Review ID", "Feedback"],
			rows: [["r-1", "Original"]],
		};
		const f = await outputFixture(readWrite, workspaceId, sheet);
		const { session } = await f.client.open(scope);
		const { internal } = f;
		const updated = {
			...sheet,
			rows: [["r-1", "Saved clarification"]],
		};
		// Commit revision 2, then read immediately while the shared index still holds revision 1.
		const save = (content: typeof sheet) =>
			internal.capability({
				...write(session),
				args: { content, expectedRevision: 1 },
			});
		await save(updated);
		await f.db
			.delete(workspaceOutputIndex)
			.where(eq(workspaceOutputIndex.revision, 2));
		const committed = {
			revision: { revision: 2, content: { rows: updated.rows } },
		};
		await expect(save(sheet)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Output revision changed",
		});
		expect(await internal.capability(read(session))).toMatchObject(committed);
	});
});

describe("app chat drafts", () => {
	async function chatFixture(manifestOverrides?: Record<string, unknown>) {
		const f = await fixture(manifestOverrides);
		// The workspace store holds this workspace's chats.
		Object.assign(f.outputs.runtime, {
			hasConversation: async (
				at: { organizationId: string; workspaceId: string },
				conversationId: string,
			) =>
				at.organizationId === "org-1" &&
				at.workspaceId === workspaceId &&
				conversationId === "chat-1",
		});
		const collaboration = createRouterClient(osCollaborationProcedures, {
			interceptors: [workspaceTestRequest],
			context: f.context,
		});
		const input = { ...draftEdit, conversationId: "chat-1" };
		return { ...f, collaboration, input };
	}
	it.each(["tedi", "external_agent", "apikey"] as const)(
		"requires build access for %s draft decisions",
		async (kind) => {
			const f = await chatFixture();
			const { proposal } = await f.client.proposeEdit(f.input);
			const setRole = (role: "member" | "viewer") =>
				f.db
					.update(organizationMembers)
					.set({ role })
					.where(eq(organizationMembers.id, "member-2"));
			const context = apiKeyContext({ env: f.env, scopes: ["apps:write"] });
			if (kind === "tedi") {
				await f.db.insert(tedis).values({
					runtimeProfileId: "fixture-runtime",
					id: "tedi-viewer",
					organizationId: "org-1",
					name: "Viewer",
					slug: "viewer",
					scope: "personal",
					ownerUserId: "user-2",
					status: "active",
				});
				context.authType = "tedi";
				context.tediId = "tedi-viewer";
				context.tediScopes = ["apps:read", "apps:write"];
			} else if (kind === "external_agent") {
				context.externalAgentPrincipalId = "external-1";
				context.externalAgentSessionId = "session-1";
			}
			const caller = createRouterClient(osCollaborationProcedures, {
				context,
				interceptors: [workspaceTestRequest],
			});
			const decision = {
				proposalId: proposal.id,
				expectedSequence: 0,
				rationale: "Reviewed",
				evidenceRefs: [],
			};
			const denial = kind === "tedi" ? "NOT_FOUND" : "FORBIDDEN";
			await expectErrorCode(caller.accept(decision), denial);
			if (kind === "tedi") await setRole("member");
			const approver = kind === "tedi" ? caller : f.collaboration;
			const accepted = await approver.accept(decision);
			const merge = {
				...decision,
				expectedSequence: accepted.proposal.sequence,
			};
			if (kind === "tedi") await setRole("viewer");
			await expectErrorCode(caller.merge(merge), denial);
			expect(
				(await f.collaboration.get({ proposalId: proposal.id })).proposal
					.status,
			).toBe("accepted");
			expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
			if (kind === "tedi") {
				await setRole("member");
				const merged = await caller.merge(merge);
				expect(merged.proposal.status).toBe("merged");
			}
		},
	);
	it("accumulates exact replacements in one chat draft and accepts one validated revision", async () => {
		const f = await chatFixture();
		const { proposal } = await f.client.proposeEdit(f.input);
		const edit = (expectedSequence: number, before: string, after: string) =>
			f.client.proposeEdit({
				...f.input,
				proposalId: proposal.id,
				expectedSequence,
				summary: undefined,
				edits: [{ path: "server.js", before, after }],
			});
		expect(
			(await edit(proposal.sequence, "return 2", "return 3")).proposal,
		).toMatchObject({ id: proposal.id, sequence: 1 });
		// New files drop the sentence that described the old ones.
		expect(
			(await f.collaboration.get({ proposalId: proposal.id })).proposal,
		).toMatchObject({ summary: null });
		await expectErrorCode(edit(0, "return 3", "return 9"), "CONFLICT");
		const list = (sourceId: string) =>
			f.collaboration.list({
				workspaceId,
				sourceKind: "chat",
				sourceId,
				limit: 10,
			});
		expect((await list("chat-1")).items.map(({ id }) => id)).toEqual([
			proposal.id,
		]);
		expect((await list("another-chat")).items).toEqual([]);
		await expectErrorCode(
			edit(1, "return 3", "return ; } } broken("),
			"BAD_REQUEST",
		);
		const accepted = await f.client.acceptEdit({
			...scope,
			proposalId: proposal.id,
			expectedSequence: 1,
			rationale: "Reviewed changes",
		});
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(2);
		expect(
			(await revisionFiles(f.db, accepted.revision.id))["server.js"],
		).toContain("return 3");
	});
	it("catches up waiting drafts after publish and restore, keeping approvals and overlaps", async () => {
		const f = await chatFixture();
		const save = (expectedRevisionId: string, added: Record<string, string>) =>
			f.client.saveDraft({
				...scope,
				expectedRevisionId,
				content: { manifest, files: { ...appFiles, ...added } },
			});
		const draft = await save(revisionId, { "notes.txt": "Added in draft" });
		const waiting = await save(revisionId, { "waiting.txt": "Waiting" });
		const overlap = await save(revisionId, { "notes.txt": "Different notes" });
		const accepted = await f.client.acceptEdit({
			...scope,
			proposalId: draft.proposal.id,
			expectedSequence: 0,
			rationale: "Review added file",
		});
		const get = async (proposalId: string) =>
			(await f.collaboration.get({ proposalId })).proposal;
		expect(await get(waiting.proposal.id)).toMatchObject({
			status: "open",
			baseRevisionId: accepted.revision.id,
			baseRevision: 2,
			sequence: 1,
			content: {
				files: {
					...appFiles,
					"waiting.txt": "Waiting",
					"notes.txt": "Added in draft",
				},
			},
		});
		const approved = await save(accepted.revision.id, {
			"notes.txt": "Added in draft",
			"approved.txt": "Approved",
		});
		await f.collaboration.accept({
			proposalId: approved.proposal.id,
			expectedSequence: 0,
			rationale: "Keep this approval",
			evidenceRefs: ["test:reviewed"],
		});
		const restored = await f.client.restoreRevision({
			...scope,
			revisionId,
			expectedRevisionId: accepted.revision.id,
		});
		expect(await revisionFiles(f.db, restored.revision.id)).toEqual(appFiles);
		expect(restored.revision.revision).toBe(3);
		expect(await get(approved.proposal.id)).toMatchObject({
			status: "merged",
			baseRevisionId: restored.revision.id,
			sequence: 1,
			resultRevision: 4,
			decisionRationale: "Keep this approval",
			mergeEvidenceRefs: ["test:reviewed"],
			mergeRationale: expect.stringContaining("using the existing approval"),
		});
		expect(await get(overlap.proposal.id)).toMatchObject({
			status: "open",
			baseRevisionId: revisionId,
			sequence: 1,
			content: { conflictingPaths: ["notes.txt"] },
		});
	});

	it("fences simultaneous first edits instead of creating two pending drafts", async () => {
		const f = await chatFixture();
		const results = await Promise.allSettled([
			f.client.proposeEdit(f.input),
			f.client.proposeEdit(f.input),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(await f.db.select().from(osCollaborationProposals)).toHaveLength(1);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
	});

	it("surfaces database failures from proposeEdit as internal errors", async () => {
		const f = await chatFixture();
		await f.engine.exec("DROP TABLE os_collaboration_proposals");
		const error = await f.client.proposeEdit(f.input).catch((e: unknown) => e);
		expect(error).toMatchObject({ name: "DrizzleQueryError" });
		expect(error).not.toHaveProperty("code", "CONFLICT");
	});

	it("dispatches only the pinned draft without changing mainline", async () => {
		const f = await chatFixture({
			config: {
				version: 1,
				triggers: [
					{
						id: "saved",
						kind: "interaction",
						methods: ["count"],
						method: "sync",
					},
				],
			},
		});
		const { proposal } = await f.client.proposeEdit(f.input);
		expect(await revisionFiles(f.db, revisionId)).toEqual(appFiles);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
		const { session } = await f.client.draft({
			...scope,
			proposalId: proposal.id,
		});
		expect(await verifyWorkspaceAppSession(key, session)).toMatchObject({
			previewId: proposal.id,
			proposalId: proposal.id,
		});
		await f.client.call(countCall(session));
		expect(await (f.fetch.mock.calls[0]![0] as Request).json()).toMatchObject({
			files: { "server.js": f.input.edits[0]!.after },
		});
		// A draft runs its own code once without emitting the owner's trigger.
		expect(await f.db.select().from(osGadgetExecutions)).toHaveLength(1);
		const invoke = () => f.client.call(countCall(session));
		await setProposal(f.db, proposal.id, { sequence: proposal.sequence + 1 });
		await expectErrorCode(invoke(), "CONFLICT");

		await setProposal(f.db, proposal.id, {
			sequence: proposal.sequence,
			content: JSON.stringify({
				...(proposal.content as object),
				files: { "server.js": "changed", "client.js": "" },
			}),
		});
		await expectErrorCode(invoke(), "CONFLICT");
		expect(f.fetch).toHaveBeenCalledTimes(1);
	});
	it("rejects stale, ambiguous and unlinked chat edits, and use-only previews", async () => {
		const f = await chatFixture();
		await expectErrorCode(
			f.client.proposeEdit({ ...f.input, conversationId: "unknown" }),
			"FORBIDDEN",
		);
		await expectErrorCode(
			f.client.proposeEdit({ ...f.input, expectedRevisionId: previewId }),
			"CONFLICT",
		);
		await expectErrorCode(
			f.client.proposeEdit({
				...f.input,
				edits: [{ path: "server.js", before: "missing", after: "x" }],
			}),
			"BAD_REQUEST",
		);
		const { proposal } = await f.client.proposeEdit(f.input);
		const reader = viewerClient(f);
		await expectErrorCode(
			reader.draft({ ...scope, proposalId: proposal.id }),
			"FORBIDDEN",
		);
		await expectErrorCode(reader.proposeEdit(f.input), "FORBIDDEN");
		await f.db.insert(osWorkspaces).values({
			...appOwner,
			id: previewId,
			name: "Another workspace",
		});
		await setProposal(f.db, proposal.id, { workspaceId: previewId });
		await expectErrorCode(
			f.client.draft({ ...scope, proposalId: proposal.id }),
			"NOT_FOUND",
		);
	});
	it.each(["reject", "merge"] as const)(
		"retries %s cleanup, invalidates the draft and keeps the right live revision",
		async (decision) => {
			const f = await chatFixture();
			const old = await f.client.open(scope);
			const { proposal } = await f.client.proposeEdit(f.input);
			const input = {
				proposalId: proposal.id,
				expectedSequence: 0,
				rationale: "Reviewed",
				evidenceRefs: [],
			};
			const draft = { ...scope, proposalId: proposal.id };
			const { session } = await f.client.draft(draft);
			if (decision === "merge") await f.collaboration.accept(input);
			f.fetch.mockResolvedValueOnce(
				new Response("Unavailable", { status: 503 }),
			);
			await expectErrorCode(f.collaboration[decision](input), "BAD_GATEWAY");
			const result = await f.collaboration[decision](input);
			expect(result.proposal.status).toBe(
				decision === "merge" ? "merged" : "rejected",
			);
			expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(
				decision === "merge" ? 2 : 1,
			);
			expect(f.fetch).toHaveBeenCalledTimes(2);
			expect(await f.fetch.mock.calls[1]![0].json()).toMatchObject({
				proposalId: proposal.id,
				merged: decision === "merge",
			});
			await expectErrorCode(f.client.draft(draft), "NOT_FOUND");
			await expectErrorCode(f.client.call(countCall(session)), "NOT_FOUND");
			if (decision === "merge") {
				const next = await f.client.open(scope);
				expect(next.revisionId).toBe(result.proposal.resultRevisionId);
				const files = await revisionFiles(f.db, next.revisionId);
				expect(files["server.js"]).toBe(f.input.edits[0].after);
				const signed = await verifyWorkspaceAppSession(key, next.session);
				expect(signed.codeDigest).toBe(await appRuntimeCodeDigest(files));
				await expectErrorCode(
					f.client.call(countCall(old.session)),
					"FORBIDDEN",
				);
			}
		},
	);
});

describe("Code drafts and rebasing", () => {
	async function seedMainline(
		db: Fixture["db"],
		manifest: object,
		files: Record<string, string>,
	) {
		await db.insert(osGadgetRevisions).values({
			...appOwner,
			id: previewId,
			gadgetId,
			revision: 2,
			manifest: JSON.stringify(manifest),
		});
		await insertGadgetCode(db, {
			...appOwner,
			revisionId: previewId,
			gadgetId,
			files: JSON.stringify(files),
			codeLength: Object.values(files).join("").length,
		});
		await setCurrentRevision(db, previewId);
	}
	async function draftFixture() {
		const f = await fixture();
		const content = { manifest, files: { ...appFiles, "client.js": "draft" } };
		const saved = await f.client.saveDraft({
			...scope,
			expectedRevisionId: revisionId,
			content,
		});
		const proposal = saved.proposal;
		const draft = {
			...scope,
			proposalId: proposal.id,
			expectedSequence: proposal.sequence,
		};
		const collaboration = createRouterClient(osCollaborationProcedures, {
			interceptors: [workspaceTestRequest],
			context: f.context,
		});
		return { ...f, content, proposal, draft, collaboration };
	}
	it("requires build access for decisions on a draft saved with the old navigation format", async () => {
		const f = await draftFixture();
		await setProposal(f.db, f.proposal.id, {
			content: JSON.stringify({
				...f.content,
				manifest: { ...manifest, navigation: { board: true } },
			}),
		});
		const member = createRouterClient(osCollaborationProcedures, {
			interceptors: [workspaceTestRequest],
			context: userContext({
				env: f.env,
				sub: "user-2",
				permissions: ["os:read", "os:author"],
			}),
		});
		const decision = { ...f.draft, rationale: "Reviewed", evidenceRefs: [] };
		for (const action of ["accept", "reject", "merge"] as const)
			await expectErrorCode(member[action](decision), "FORBIDDEN");
		await expect(f.client.mergeDraft(f.draft)).rejects.toMatchObject({
			code: "UNPROCESSABLE_CONTENT",
			message: expect.stringContaining("Create a new draft"),
		});
	});
	it("keeps a permitted source manifest.json intact when shared editing refuses its reserved path", async () => {
		const f = await draftFixture();
		const content = {
			...f.content,
			files: { ...f.content.files, "manifest.json": '{"source":true}' },
		};
		const saved = await f.client.saveDraft({
			...f.draft,
			expectedRevisionId: revisionId,
			content,
		});
		await expect(
			f.client.readDraftRoom({
				...f.draft,
				expectedRevisionId: revisionId,
				expectedSequence: saved.proposal.sequence,
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("source file named manifest.json"),
		});
		const [stored] = await f.db
			.select()
			.from(osCollaborationProposals)
			.where(eq(osCollaborationProposals.id, saved.proposal.id));
		expect(JSON.parse(stored!.content).files["manifest.json"]).toBe(
			content.files["manifest.json"],
		);
		expect((await f.client.open(scope)).revisionId).toBe(revisionId);
		expect(await revisionFiles(f.db, revisionId)).toEqual(appFiles);
	});
	it("admits attributed agent edits to the exact browser room without publishing or forwarding credentials", async () => {
		const f = await draftFixture();
		const requests: Request[] = [];
		const idFromName = vi.fn((name: string) => name);
		f.env.APP_DRAFT_ROOM = {
			idFromName,
			get: () => ({
				fetch: async (request: Request) => {
					requests.push(request);
					return Response.json({
						snapshot: {
							position: { generation: 0, revision: 1 },
							canonical: { revision: f.proposal.sequence, revisionId },
							files: { "client.js": "shared" },
						},
						result: { ok: true, duplicate: false, generation: 0, revision: 1 },
					});
				},
			}),
		} as unknown as DurableObjectNamespace;
		const agent = createRouterClient(f.router, {
			interceptors: [workspaceTestRequest],
			context: {
				...apiKeyContext({
					env: f.env,
					scopes: ["apps:write"],
					headers: { Authorization: "Bearer fictional-agent-token" },
				}),
				externalAgentPrincipalId: "verified-agent",
				externalAgentSessionId: "verified-session",
			},
		});
		const input = { ...f.draft, expectedRevisionId: revisionId };
		await agent.submitDraftChange({
			...input,
			submission: {
				generation: 0,
				revision: 0,
				clientId: "agent-client",
				seq: 1,
				change: [["client.js", { set: "shared" }]],
			},
		});
		expect(idFromName).toHaveBeenCalledWith(
			`fictional:${workspaceId}:app-draft:${gadgetId}:${f.proposal.id}:${revisionId}`,
		);
		const body = (await requests[0]!.clone().json()) as {
			actor: unknown;
			canonical: unknown;
		};
		expect(body.actor).toMatchObject({
			kind: "external_agent",
			role: "build",
			verified: true,
			key: expect.any(String),
		});
		expect(JSON.stringify(body.actor)).not.toContain("verified-agent");
		expect(body.canonical).toMatchObject({
			revision: f.proposal.sequence,
			revisionId,
		});
		expect(requests[0]!.headers.has("Authorization")).toBe(false);
		expect((await f.client.open(scope)).revisionId).toBe(revisionId);
		for (const overrides of [
			{ expectedSequence: input.expectedSequence + 1 },
			{ expectedRevisionId: previewId },
		])
			await expectErrorCode(
				agent.readDraftRoom({ ...input, ...overrides }),
				"CONFLICT",
			);
		const viewer = appUser(f, {
			sub: "user-2",
			permissions: ["os:read", "os:author"],
		});
		const machineReader = createRouterClient(f.router, {
			interceptors: [workspaceTestRequest],
			context: apiKeyContext({ env: f.env, scopes: ["apps:read"] }),
		});
		await expectErrorCode(viewer.mergeDraft(f.draft), "FORBIDDEN");
		for (const caller of [viewer, machineReader]) {
			await expectErrorCode(caller.readDraftRoom(input), "FORBIDDEN");
			await expectErrorCode(
				caller.saveDraft({
					...scope,
					expectedRevisionId: revisionId,
					content: f.content,
				}),
				"FORBIDDEN",
			);
		}
		const foreign = createRouterClient(f.router, {
			interceptors: [workspaceTestRequest],
			context: apiKeyContext({
				env: f.env,
				organizationId: "org-2",
				scopes: ["apps:write"],
			}),
		});
		await expectErrorCode(foreign.readDraftRoom(input), "NOT_FOUND");
		await setProposal(f.db, f.proposal.id, { status: "merged" });
		await expectErrorCode(agent.readDraftRoom(input), "CONFLICT");
		expect(requests).toHaveLength(1);
	});
	it("rebases independent files and resets accepted drafts for review under sequence CAS", async () => {
		const f = await draftFixture();
		const mainline = {
			...appFiles,
			"server.js": "export class App { count() { return 3; } }",
		};
		await seedMainline(f.db, f.content.manifest, mainline);
		const merged = await f.client.mergeDraft(f.draft);
		expect(merged.conflicts).toEqual([]);
		expect(merged.files).toEqual({ ...mainline, "client.js": "draft" });
		await setProposal(f.db, f.proposal.id, {
			status: "accepted",
			decidedById: "user-1",
			decidedByKind: "user",
		});
		const save = { ...f.draft, expectedRevisionId: previewId };
		const saved = await f.client.saveDraft({
			...save,
			content: { manifest: JSON.parse(merged.manifest), files: merged.files },
		});
		expect(saved.proposal).toMatchObject({
			id: f.proposal.id,
			sequence: 1,
			status: "open",
			baseRevisionId: previewId,
			decidedById: null,
		});
		await expectErrorCode(
			f.client.saveDraft({ ...save, content: f.content }),
			"CONFLICT",
		);
	});
	it("shows overlapping file and manifest edits, then publishes the resolved revision", async () => {
		const f = await draftFixture();
		const withTag = (tag: string) => ({
			...manifest,
			config: { version: 1, settings: { tags: [tag] } },
		});
		const changedManifest = withTag("Main");
		await seedMainline(f.db, changedManifest, {
			...appFiles,
			"client.js": "main",
		});
		await setProposal(f.db, f.proposal.id, {
			content: JSON.stringify({ ...f.content, manifest: withTag("Draft") }),
		});
		const merged = await f.client.mergeDraft(f.draft);
		expect(merged.conflicts).toEqual(["client.js", "manifest.json"]);
		expect(merged.files["client.js"]).toContain("<<<<<<< Draft\ndraft");
		expect(merged.files["client.js"]).toContain("=======\nmain");
		expect(merged.manifest).toContain(">>>>>>> Mainline");
		const saved = await f.client.saveDraft({
			...f.draft,
			expectedRevisionId: previewId,
			content: {
				manifest: changedManifest,
				files: { ...f.content.files, "client.js": "resolved" },
			},
		});
		const decision = {
			proposalId: f.proposal.id,
			expectedSequence: saved.proposal.sequence,
			rationale: "Reviewed conflict resolution",
			evidenceRefs: [],
		};
		await f.collaboration.accept(decision);
		const applied = await f.collaboration.merge(decision);
		expect(applied.revision.revision).toBe(3);
		expect((await f.client.open(scope)).revisionId).toBe(applied.revision.id);
		expect((await revisionFiles(f.db, applied.revision.id))["client.js"]).toBe(
			"resolved",
		);
	});
	it("never applies unresolved markers from a producer preview", async () => {
		const f = await draftFixture();
		await setProposal(f.db, f.proposal.id, {
			status: "accepted",
			content: JSON.stringify({
				...f.content,
				files: {
					...f.content.files,
					"client.js": "<<<<<<< Draft\ndraft\n=======\nmain\n>>>>>>> Mainline",
				},
			}),
		});
		await expectErrorCode(
			f.collaboration.merge({
				proposalId: f.proposal.id,
				expectedSequence: f.proposal.sequence,
				rationale: "Apply preview",
				evidenceRefs: [],
			}),
			"BAD_REQUEST",
		);
		expect((await f.client.open(scope)).revisionId).toBe(revisionId);
	});
	it("rejects stale Code bases, unresolved markers and another app's proposals", async () => {
		const f = await draftFixture();
		const save = {
			...scope,
			expectedRevisionId: revisionId,
			content: f.content,
		};
		await expectErrorCode(
			f.client.saveDraft({ ...save, expectedRevisionId: previewId }),
			"CONFLICT",
		);
		const files = {
			...f.content.files,
			"client.js": "<<<<<<< Draft\nx\n=======\ny\n>>>>>>> Mainline",
		};
		await expectErrorCode(
			f.client.saveDraft({ ...save, content: { ...f.content, files } }),
			"BAD_REQUEST",
		);
		await setProposal(f.db, f.proposal.id, { documentId: previewId });
		await expectErrorCode(f.client.mergeDraft(f.draft), "NOT_FOUND");
	});
});

describe("MCP app editing", () => {
	function agentClient(f: Fixture, scopes = ["apps:read", "apps:write"]) {
		return createRouterClient(f.router, {
			interceptors: [workspaceTestRequest],
			context: {
				...apiKeyContext({ env: f.env, scopes }),
				externalAgentPrincipalId: "agent-1",
				externalAgentSessionId: "session-1",
			},
		});
	}
	it("drafts with an attested agent and requires a builder to accept without rewriting history", async () => {
		const f = await fixture();
		const agent = agentClient(f);
		const { proposal } = await agent.proposeEdit(draftEdit);
		expect(proposal).toMatchObject({
			sourceKind: "agent_session",
			sourceId: "session-1",
			createdByKind: "external_agent",
			createdById: "agent-1",
			status: "open",
		});
		const decision = {
			...scope,
			proposalId: proposal.id,
			expectedSequence: 0,
			rationale: "Preview checked",
		};
		await expectErrorCode(agent.acceptEdit(decision), "FORBIDDEN");
		await expectErrorCode(
			agent.acceptEdit({ ...decision, expectedSequence: 1 }),
			"CONFLICT",
		);
		const restore = { ...scope, revisionId, expectedRevisionId: revisionId };
		const { session } = await agent.draft({
			...scope,
			proposalId: proposal.id,
		});
		const reduced = agentClient(f, ["apps:read"]);
		await expectErrorCode(reduced.proposeEdit(draftEdit), "FORBIDDEN");
		await expectErrorCode(reduced.restoreRevision(restore), "FORBIDDEN");
		await expectErrorCode(reduced.call(countCall(session)), "FORBIDDEN");
		expect(f.fetch).not.toHaveBeenCalled();
		await expectErrorCode(
			agent.restoreRevision({ ...restore, revisionId: previewId }),
			"NOT_FOUND",
		);
		await expectErrorCode(
			agent.restoreRevision({ ...restore, expectedRevisionId: previewId }),
			"CONFLICT",
		);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
		const published = await f.client.acceptEdit(decision);
		expect((await f.client.acceptEdit(decision)).revision.id).toBe(
			published.revision.id,
		);
		const restored = await agent.restoreRevision({
			...restore,
			expectedRevisionId: published.revision.id,
		});
		expect(await revisionFiles(f.db, restored.revision.id)).toEqual(appFiles);
		expect(
			(await agent.revisions(scope)).revisions.map((r) => [r.id, r.note]),
		).toEqual([
			[restored.revision.id, "Restored from version 1."],
			[published.revision.id, draftEdit.summary],
			[revisionId, null],
		]);
	});
});

describe("owner-host app collaboration provenance", () => {
	const sessionId = "55555555-5555-4555-8555-555555555555";
	async function ownerHostFixture(userId = "user-1") {
		const f = await fixture();
		await f.db.insert(externalAgentPrincipals).values({
			id: "owner-host-principal",
			organizationId: "org-1",
			key: "owner-host-fixture",
			displayName: "Owner hosts",
			credentialBindingType: "owner_user",
			credentialBindingId: userId,
			createdByType: "user",
			createdById: userId,
		});
		await f.db.insert(externalAgentSessions).values({
			id: sessionId,
			organizationId: "org-1",
			principalId: "owner-host-principal",
			externalSessionKey: "codex:fictional-owner-host",
			harness: "codex",
			harnessVersion: "test",
			modelProvider: "example",
			modelId: "fixture",
			modelVersion: "fixture",
			identitySource: "explicit",
			creditEligible: false,
			startedAt: "2026-01-01T00:00:00.000Z",
			lastSeenAt: "2026-01-01T00:00:00.000Z",
		});
		const context = userContext({
			env: f.env,
			sub: userId,
			permissions: ["os:read", "os:author"],
		});
		context.headers.set(OWNER_HOST_SESSION_HEADER, sessionId);
		await bindForwardedOwnerHostSession(context, "org-1", {
			status: "active",
			userId,
		});
		const content = { manifest, files: appFiles };
		const client = createRouterClient(f.router, {
			context,
			interceptors: [workspaceTestRequest],
		});
		const draft = { ...scope, expectedRevisionId: revisionId, content };
		const attested = {
			workspaceId,
			documentType: "gadget" as const,
			documentId: gadgetId,
			sourceKind: "agent_session" as const,
			sourceId: sessionId,
			content,
		};
		return {
			...f,
			content,
			attested,
			client,
			saveDraft: () => client.saveDraft(draft),
			collaboration: createRouterClient(osCollaborationProcedures, {
				context,
				interceptors: [workspaceTestRequest],
			}),
		};
	}
	it("records the verified session as producer while keeping user accountability", async () => {
		const f = await ownerHostFixture();
		const input = f.attested;
		const { proposal } = await f.collaboration.create(input);
		const producer = {
			sourceKind: "agent_session",
			sourceId: sessionId,
			createdByKind: "user",
			createdById: "user-1",
		};
		expect(proposal).toMatchObject(producer);
		expect(await f.db.select().from(osCollaborationProposals)).toMatchObject([
			{ id: proposal.id, sourceAttestationVersion: 1 },
		]);
		await expectErrorCode(
			f.collaboration.create({ ...input, sourceId: previewId }),
			"FORBIDDEN",
		);
		const saved = await f.saveDraft();
		await expect(f.client.proposeEdit(draftEdit)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Multiple pending"),
		});
		for (const pending of [proposal, saved.proposal])
			await f.collaboration.reject({
				proposalId: pending.id,
				expectedSequence: pending.sequence,
				rationale: "Discard earlier draft",
				evidenceRefs: [],
			});
		const proposed = await f.client.proposeEdit(draftEdit);
		for (const draft of [saved.proposal, proposed.proposal])
			expect(draft).toMatchObject(producer);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
	});
	it("does not treat a raw header or a claimed source id as attestation", async () => {
		const f = await ownerHostFixture();
		const context = userContext({
			env: f.env,
			permissions: ["os:read", "os:author"],
		});
		context.headers.set(OWNER_HOST_SESSION_HEADER, sessionId);
		const client = createRouterClient(osCollaborationProcedures, {
			context,
			interceptors: [workspaceTestRequest],
		});
		await expectErrorCode(client.create(f.attested), "FORBIDDEN");
		expect(await f.db.select().from(osCollaborationProposals)).toHaveLength(0);
	});
	it("does not grant a validated owner-host user the builder role", async () => {
		const f = await ownerHostFixture("user-2");
		await expectErrorCode(f.saveDraft(), "FORBIDDEN");
		await expectErrorCode(f.client.proposeEdit(draftEdit), "FORBIDDEN");
		expect(await f.db.select().from(osCollaborationProposals)).toHaveLength(0);
	});
	it("attributes room edits to the verified host session, separately from the human", async () => {
		const f = await ownerHostFixture();
		const { proposal } = await f.saveDraft();
		const actors: Array<{ kind: string; key: string }> = [];
		f.env.APP_DRAFT_ROOM = {
			idFromName: (name: string) => name,
			get: () => ({
				fetch: async (request: Request) => {
					const input = (await request.json()) as {
						actor: { kind: string; key: string };
					};
					actors.push(input.actor);
					return Response.json({
						snapshot: {
							position: { generation: 0, revision: 0 },
							canonical: { revision: 0, revisionId },
							files: f.content.files,
						},
					});
				},
			}),
		} as unknown as DurableObjectNamespace;
		const input = {
			...scope,
			proposalId: proposal.id,
			expectedRevisionId: revisionId,
			expectedSequence: 0,
		};
		await f.client.readDraftRoom(input);
		const human = createRouterClient(f.router, {
			interceptors: [workspaceTestRequest],
			context: userContext({
				env: f.env,
				permissions: ["os:read", "os:author"],
			}),
		});
		await human.readDraftRoom(input);
		expect(actors.map(({ kind }) => kind)).toEqual(["external_agent", "human"]);
		expect(actors[0]!.key).not.toBe(actors[1]!.key);
		expect(JSON.stringify(actors)).not.toContain(sessionId);
	});
});

describe("app edits from a delegated tedi", () => {
	const tediId = "55555555-5555-4555-8555-555555555555";
	const homeRunId = "66666666-6666-4666-8666-666666666666";
	const childRunId = `${tediId}:mcp:${homeRunId}_workstation_${tediId}`;
	async function delegated(
		conversationWorkspace: string | null,
		conversationId = "home:os:fix-app",
	) {
		const f = await fixture();
		// The delegated tedi reaches the workspace through its own builder grant.
		await f.db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: tediId,
			organizationId: "org-1",
			name: "App fixer",
			slug: "app-fixer",
			status: "active",
			scope: "organization",
		});
		await f.db.insert(osWorkspaceAccessEdges).values({
			id: "edge-delegated-tedi",
			organizationId: "org-1",
			workspaceId,
			targetUserId: tediId,
			kind: "tedi",
			edgeKey: "user:user-1",
			sharerUserId: "user-1",
			role: "build",
		});
		await f.db.insert(kernelConversations).values({
			id: `org-1:${conversationId}`,
			organizationId: "org-1",
			conversationId,
			workspaceId: conversationWorkspace,
			lastMessageAt: new Date().toISOString(),
		});
		await f.db.insert(kernelRuntimeRuns).values({
			id: homeRunId,
			organizationId: "org-1",
			conversationId,
			childRunId,
			delegatedTediId: tediId,
		} as typeof kernelRuntimeRuns.$inferInsert);
		const tedi = (runId?: string) =>
			createRouterClient(f.router, {
				interceptors: [workspaceTestRequest],
				context: {
					...f.context,
					authType: "service-binding",
					user: undefined,
					tediId,
					tediScopes: ["mcp:apps.read", "mcp:apps.write", "apps:write"],
					headers: new Headers({
						"X-Service-Binding": "true",
						...(runId ? { "X-Tedix-Kernel-Run-Id": runId } : {}),
					}),
				} as typeof f.context,
			});
		return { ...f, tedi, input: draftEdit };
	}

	it.each([
		{ workspace: workspaceId, conversation: "home:os:fix-app" },
		{ workspace: previewId, conversation: "home:main" },
	])(
		"opens a reviewable draft attributed to $conversation",
		async ({ workspace, conversation }) => {
			const f = await delegated(workspace, conversation);
			const { proposal } = await f.tedi(childRunId).proposeEdit(f.input);
			expect(proposal).toMatchObject({
				status: "open",
				sourceKind: "chat",
				sourceId: conversation,
				documentId: gadgetId,
			});
			expect((await f.client.open(scope)).revisionId).toBe(revisionId);
		},
	);

	it("refuses a tedi turn from another workspace or with no attested Home turn", async () => {
		const elsewhere = await delegated(previewId);
		await expectErrorCode(
			elsewhere.tedi(childRunId).proposeEdit(elsewhere.input),
			"FORBIDDEN",
		);
		const f = await delegated(workspaceId);
		await expectErrorCode(f.tedi().proposeEdit(f.input), "FORBIDDEN");
		await expectErrorCode(
			f.tedi("not-a-run").proposeEdit(f.input),
			"FORBIDDEN",
		);
	});
});

describe("workspace app live Work board reads", () => {
	const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const otherProjectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const boardItem = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
	const otherItem = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
	const at = "2026-10-01T00:00:00.000Z";
	const workDefaults = {
		disposition: "accepted",
		workKind: "coding",
		admissionSpecRevision: "test",
	} as const;

	async function seedAttempts(
		f: Fixture,
		orgId: string,
		startedAt: string,
		attempts: Array<
			Pick<typeof workAttempts.$inferInsert, "workItemId"> &
				Partial<typeof workAttempts.$inferInsert>
		>,
	) {
		// These tests read Attempt history without running admission.
		await f.engine.exec(
			"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard",
		);
		try {
			await f.db.insert(workAttempts).values(
				attempts.map((attempt) => ({
					id: crypto.randomUUID(),
					orgId,
					executorType: "tedi",
					executorId: "tedi-1",
					attemptNumber: 1,
					startedAt,
					heartbeatAt: startedAt,
					...attempt,
				})),
			);
		} finally {
			await f.engine.exec(
				"ALTER TABLE work_attempts ENABLE TRIGGER work_attempt_admission_insert_guard",
			);
		}
	}

	async function boardFixture(
		grants = [{ slot: "board", operations: ["work.read"] }],
		organizationId = "org-1",
	) {
		const f = await fixture({ resourceGrants: grants }, organizationId);
		await f.db.insert(projects).values(
			[projectId, otherProjectId].map((id) => ({
				id,
				orgId: organizationId,
				name: "Fictional board",
				key: id.slice(0, 4),
				createdAt: at,
			})),
		);
		await f.db.insert(workItems).values(
			[
				{ id: boardItem, projectId },
				{ id: otherItem, projectId: otherProjectId },
			].map((item) => ({
				...workDefaults,
				...item,
				orgId: organizationId,
				title: "Board task",
				createdAt: at,
				updatedAt: at,
			})),
		);
		await f.db.insert(osWorkspaceResources).values({
			id: crypto.randomUUID(),
			organizationId,
			workspaceId,
			slot: "board",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "project",
			providerResourceId: projectId,
			name: "Fictional work board",
			...createdBy,
		});
		const internal = internalClient(f);
		const reader = viewerClient(f);
		const { session } = await reader.open(scope);
		const readBoard = (args?: unknown) =>
			internal.capability(request(session, args));
		return { ...f, internal, reader, session, readBoard };
	}
	const request = (session: string, args: unknown = {}) => ({
		session,
		operation: "work.read" as const,
		slot: "board",
		args,
	});

	function seedGroups(f: Fixture, groups: { id: string; projectId: string }[]) {
		return f.db.insert(workCases).values(
			groups.map((group) => ({
				...group,
				orgId: "org-1",
				title: "Test group",
				kind: "delivery",
				accountableOwnerType: "system",
				accountableOwnerId: "tedix",
				openedAt: at,
				createdAt: at,
				updatedAt: at,
			})),
		);
	}

	function seedGroupMembers(f: Fixture, caseId: string, workItemIds: string[]) {
		return f.db.insert(workCaseItems).values(
			workItemIds.map((workItemId) => ({
				id: crypto.randomUUID(),
				orgId: "org-1",
				caseId,
				workItemId,
				discoveredAt: at,
			})),
		);
	}

	it("fences event prep due-date writes to the granted project and reviewed version", async () => {
		const f = await boardFixture(
			[{ slot: "board", operations: ["work.read", "work.setDueDate"] }],
			crypto.randomUUID(),
		);
		const { session } = await f.client.open(scope);
		const { rows } = (await f.internal.capability(
			request(session, {
				view: "prepTasks",
				ids: [boardItem, otherItem],
			}),
		)) as { rows: { id: string; version: number; dueDate: string | null }[] };
		expect(rows).toEqual([
			{ id: boardItem, title: "Board task", version: 1, dueDate: null },
		]);
		const write = {
			session,
			slot: "board",
			operation: "work.setDueDate" as const,
			args: {
				projectId,
				id: boardItem,
				expectedWorkItemVersion: rows[0]!.version,
				dueDate: "2027-01-27",
			},
		};
		await expectErrorCode(
			f.internal.capability({ ...write, session: f.session }),
			"FORBIDDEN",
		);
		await expectErrorCode(
			f.internal.capability({
				...write,
				args: { ...write.args, id: otherItem },
			}),
			"FORBIDDEN",
		);
		await expectErrorCode(f.internal.capability(write), "FORBIDDEN");
		await f.db
			.update(organizationMembers)
			.set({ role: "owner" })
			.where(eq(organizationMembers.id, "member-1"));
		expect(await f.internal.capability(write)).toMatchObject({
			dueDate: "2027-01-27",
			version: 2,
		});
		await expectErrorCode(
			f.internal.capability({
				...write,
				args: { ...write.args, dueDate: "2027-01-28" },
			}),
			"CONFLICT",
		);
		expect(await f.readBoard({ view: "prepTasks" })).toMatchObject({
			rows: [{ id: boardItem, dueDate: "2027-01-27" }],
		});
	});

	it("projects only dated milestones from the linked project, even for explicit IDs", async () => {
		const f = await boardFixture(undefined, crypto.randomUUID());
		await f.db.update(workItems).set({
			dueDate: at,
			description: "Private staffing note",
		});
		const { rows } = (await f.readBoard({ view: "milestoneDates" })) as {
			rows: unknown[];
		};
		expect(rows).toEqual([
			{ id: boardItem, title: "Board task", day: "2026-10-01" },
		]);
		expect(
			await f.readBoard({
				view: "milestoneDates",
				ids: [otherItem, boardItem],
			}),
		).toMatchObject({ rows });
		await f.db
			.update(workItems)
			.set({ disposition: "proposed" })
			.where(eq(workItems.id, boardItem));
		expect(
			await f.readBoard({ view: "milestoneDates", ids: [boardItem] }),
		).toMatchObject({ rows: [] });
	});

	it("allows scoped machine Work reads only through a grant for this call and bound project", async () => {
		const f = await boardFixture([
			{ slot: "board", operations: ["work.read", "outputs.read"] },
		]);
		const machineContext = apiKeyContext({
			env: f.env,
			scopes: ["apps:read", "mcp:work.read"],
		});
		const machine = createRouterClient(f.router, {
			context: machineContext,
			interceptors: [workspaceTestRequest],
		});
		const { session } = await machine.open(scope);
		const call = { ...scope, session, method: "board", args: [] };
		async function getCallGrant() {
			await machine.call(call);
			const body = (await f.fetch.mock.calls.at(-1)![0].json()) as {
				callGrant: string;
			};
			return body.callGrant;
		}
		const callGrant = await getCallGrant();
		const read = { ...request(session), callGrant };
		expect(await f.internal.capability(read)).toMatchObject({
			project: { id: projectId },
			rows: [{ id: boardItem }],
		});
		const receipts = await f.db
			.select()
			.from(osGadgetExecutions)
			.where(eq(osGadgetExecutions.grantedCapabilities, '["work.read"]'));
		expect(receipts).toMatchObject([
			{ createdByKind: "service", createdById: "key-1" },
		]);
		expect(
			await f.internal.capability({ ...read, args: { view: "groups" } }),
		).toMatchObject({ project: { id: projectId }, groups: [] });
		for (const view of ["progress", "ship"])
			expect(
				await f.internal.capability({ ...read, args: { view, projectId } }),
			).toMatchObject({ project: { id: projectId } });
		const { session: otherSession } = await machine.open(scope);
		for (const denied of [
			request(session),
			{ ...read, session: otherSession },
			{ ...read, operation: "outputs.read" as const },
			{ ...read, slot: "ungranted" },
			{ ...read, args: { projectId: otherProjectId } },
			{ ...read, args: { view: "areaSummary", projectId } },
			{ ...read, args: { view: "groups", projectId: otherProjectId } },
		])
			await expectErrorCode(f.internal.capability(denied), "FORBIDDEN");
		machineContext.apiKey!.scopes = ["apps:read"];
		await expectErrorCode(
			f.internal.capability({ ...read, callGrant: await getCallGrant() }),
			"FORBIDDEN",
		);
		machineContext.apiKey!.scopes = ["mcp:work.read"];
		await expectErrorCode(machine.call(call), "FORBIDDEN");
		f.env.AGENT_REVIEW_PROJECT_ID = projectId;
		await expectErrorCode(f.internal.capability(read), "FORBIDDEN");
	});

	it("records only authorized reads of the bound Work board", async () => {
		const f = await boardFixture();
		const { session } = f;
		expect(await f.readBoard()).toMatchObject({
			project: { id: projectId },
			rows: [{ id: boardItem }],
			pagination: { total: 1 },
		});
		const receipts = await f.db.select().from(osGadgetExecutions);
		expect(receipts).toHaveLength(1);
		expect(JSON.parse(receipts[0]!.input!)).toMatchObject({
			kind: "connection_observation",
			slot: "board",
			resourceType: "project",
			providerResourceId: projectId,
			actingUserId: "user-2",
		});

		const signed = await verifyWorkspaceAppSession(key, session);
		const {
			expiresAt: _expiresAt,
			sessionId: _sessionId,
			readMethods: _readMethods,
			...claims
		} = signed;
		const { token } = await mintWorkspaceAppSession(key, {
			...claims,
			role: "viewer",
		});
		await expectErrorCode(f.internal.capability(request(token)), "FORBIDDEN");
		await f.db.insert(organizations).values({
			id: "org-other",
			name: "Other organization",
			slug: "org-other",
		});
		await f.db
			.update(projects)
			.set({ orgId: "org-other" })
			.where(eq(projects.id, projectId));
		await expectErrorCode(f.readBoard(), "FORBIDDEN");
		expect(await f.db.select().from(osGadgetExecutions)).toHaveLength(1);
		// A bound board slot granting only another operation still refuses Work reads.
		const outputsOnly = await boardFixture([
			{ slot: "board", operations: ["outputs.read"] },
		]);
		await expectErrorCode(outputsOnly.readBoard(), "FORBIDDEN");
	});

	it("counts the bound area's Work and returns only open decisions for the signed-in reader", async () => {
		const orgId = crypto.randomUUID();
		const f = await boardFixture(undefined, orgId);
		for (const suffix of ["1", "2"])
			await f.db
				.update(organizationMembers)
				.set({ userId: `account-${suffix}` })
				.where(eq(organizationMembers.userId, `user-${suffix}`));
		await f.db.run(
			sql.raw(
				signInIdentities({ "account-1": "user-1", "account-2": "user-2" }),
			),
		);
		const now = new Date().toISOString();
		const future = new Date(Date.now() + 60_000).toISOString();
		const runningItem = crypto.randomUUID();
		const areaTask = {
			...workDefaults,
			orgId,
			projectId,
			title: "Area task",
			workClass: "maintenance",
			purposeExceptionExpiresAt: future,
		} as const;
		await f.db.insert(workItems).values(
			[runningItem, crypto.randomUUID()].map((id) => ({
				...areaTask,
				id,
				createdAt: now,
			})),
		);
		await seedAttempts(f, orgId, now, [
			{ workItemId: runningItem, runtimeState: "running", expiresAt: future },
		]);
		const decisionId = crypto.randomUUID();
		for (const [id, workItemId, targetId] of [
			[decisionId, boardItem, "account-2"],
			[crypto.randomUUID(), otherItem, "account-2"],
			[crypto.randomUUID(), boardItem, "account-1"],
		] as const) {
			await createWorkInteraction(f.db, {
				id,
				orgId,
				workItemId,
				kind: "question",
				subject: "Choose the rollout date",
				prompt: "Request details stay in Work",
				creator: {
					type: "user",
					id: targetId === "account-2" ? "account-1" : "account-2",
				},
				targetType: "user",
				targetId,
				now,
			});
		}

		const args = { view: "areaSummary", projectId };
		const daysAgo = (days: number) =>
			new Date(Date.now() - days * 86_400_000).toISOString();
		await f.db.insert(workItems).values(
			[
				{ completedAt: daysAgo(1), landedAt: daysAgo(1) },
				{ completedAt: daysAgo(2), landedAt: null },
				{ completedAt: daysAgo(9), landedAt: daysAgo(9) },
			].map((dates) => ({
				...areaTask,
				...dates,
				id: crypto.randomUUID(),
				disposition: "completed" as const,
				createdAt: daysAgo(20),
			})),
		);
		expect(await f.readBoard(args)).toMatchObject({
			counts: { running: 1, ready: 1, blocked: 1 },
			decisions: [{ id: decisionId }],
			week: {
				completed: 2,
				landed: 1,
				open: 3,
				previous: { completed: 1, landed: 1 },
			},
		});
	});

	it("requires an exact organization slot and an active owner or admin for outcome summaries", async () => {
		const f = await boardFixture();
		const args = { view: "attemptOutcomes" };
		await expectErrorCode(f.readBoard(args), "FORBIDDEN");
		await f.db
			.update(osWorkspaceResources)
			.set({
				resourceType: "organization",
				providerResourceId: "org-1",
			})
			.where(eq(osWorkspaceResources.slot, "board"));
		await expectErrorCode(f.readBoard(args), "FORBIDDEN");
		await f.db
			.update(organizationMembers)
			.set({ role: "admin" })
			.where(eq(organizationMembers.userId, "user-2"));
		const reopened = await f.reader.open(scope);
		expect(
			await f.internal.capability(request(reopened.session, args)),
		).toMatchObject({ rows: [] });
		const [receipt] = await f.db.select().from(osGadgetExecutions);
		expect(JSON.parse(receipt!.input!)).toMatchObject({
			toolId: "read_work_attempt_outcomes",
			providerResourceId: "org-1",
		});
	});

	it("pages a granted Work group and refreshes only its current project members", async () => {
		const f = await boardFixture();
		const epicId = crypto.randomUUID();
		const otherEpicId = crypto.randomUUID();
		const second = crypto.randomUUID();
		const orgId = "org-1";
		const href = "https://github.com/example/project/actions/runs/12";
		const sha = "a".repeat(40);
		await seedGroups(f, [
			{ id: epicId, projectId },
			{ id: otherEpicId, projectId: otherProjectId },
		]);
		await f.db.insert(workItems).values(
			[
				{ id: second, title: "Second member", createdAt: at },
				{
					id: crypto.randomUUID(),
					title: "Observed push",
					createdAt: at,
					metadata: {
						repositoryObserver: 1,
						event: { kind: "push", sha },
						shipResults: {
							api: { green: true, occurredAt: at, evidenceUrl: href },
						},
					},
				},
			].map((item) => ({ ...workDefaults, orgId, projectId, ...item })),
		);
		await seedGroupMembers(f, epicId, [boardItem, second, otherItem]);
		await f.db.insert(workItemRelations).values(
			[second, otherItem].map((fromWorkItemId) => ({
				id: crypto.randomUUID(),
				orgId,
				fromWorkItemId,
				toWorkItemId: boardItem,
				relationType: "blocks" as const,
				createdAt: at,
			})),
		);
		const attemptId = crypto.randomUUID();
		const evidenceId = crypto.randomUUID();
		await seedAttempts(f, orgId, at, [
			{ workItemId: second, runtimeState: "running" },
			{
				id: attemptId,
				workItemId: boardItem,
				finishedAt: at,
				runtimeState: "finished",
				outcome: "succeeded",
				metadata: {
					settlement: { mode: "commit", commitShas: [sha] },
					laneResult: {
						repositoryProof: {
							repository: "example/project",
							commitSha: sha,
							runId: 12,
						},
						evidenceRefs: [evidenceId],
					},
				},
			},
		]);
		await f.db.insert(workEvidence).values({
			id: evidenceId,
			orgId,
			workItemId: boardItem,
			attemptId,
			claimKey: "verification",
			kind: "test_report",
			uri: href,
			submittedByType: "system",
			submittedById: "test",
			submittedAt: at,
		});
		await f.db.insert(workAttemptOutcomes).values({
			id: crypto.randomUUID(),
			orgId,
			attemptId,
			workItemId: boardItem,
			attemptNumber: 1,
			workKind: "coding",
			riskLevel: "low",
			projectId,
			executorType: "tedi",
			executorId: "tedi-1",
			outcome: "succeeded",
			startedAt: at,
			finishedAt: at,
			estimatedCostUsd: 0.125,
		});
		const query = { projectId, epicId };
		const group = { view: "group", ...query };
		const changes = { view: "groupChanges", ...query };
		const baseline = (await f.readBoard(changes)) as { afterSequence: number };
		const picker = (await f.readBoard({ view: "groups" })) as {
			project: { id: string };
			groups: { id: string }[];
		};
		expect(picker).toMatchObject({
			project: { id: projectId },
			groups: [{ id: epicId }],
			nextCursor: null,
		});
		expect(
			await f.readBoard({
				view: "group",
				projectId: picker.project.id,
				epicId: picker.groups[0]!.id,
				limit: 1,
			}),
		).toMatchObject({
			rows: [expect.anything()],
			nextOffset: 1,
		});
		expect(await f.readBoard({ ...group, limit: 1, offset: 1 })).toMatchObject({
			rows: [expect.anything()],
			nextOffset: null,
		});
		const refreshed = await f.readBoard({ ...group, workItemIds: [boardItem] });
		expect(refreshed).toMatchObject({
			rows: [
				{
					id: boardItem,
					readiness: { ready: false },
					blockers: [{ id: second }],
					activeAgent: null,
					ci: { href, commitSha: sha },
					ship: { sha, results: { api: { green: true, evidenceUrl: href } } },
					verification: {
						verifiedAt: at,
						evidence: [{ id: evidenceId, href }],
						hasMore: false,
					},
					cost: null,
				},
			],
		});
		expect(
			await f.readBoard({ ...group, workItemIds: [second] }),
		).toMatchObject({
			rows: [
				{
					id: second,
					activeAgent: { executorId: "tedi-1" },
					ci: null,
					ship: null,
					verification: { verifiedAt: null, evidence: [], hasMore: false },
					cost: null,
				},
			],
		});
		for (const denied of [
			{ ...group, workItemIds: [boardItem, otherItem] },
			{ ...group, projectId: otherProjectId },
			{ ...changes, epicId: otherEpicId },
		])
			await expectErrorCode(f.readBoard(denied), "FORBIDDEN");
		await f.db.insert(workEvents).values(
			[boardItem, otherItem, second].map((workItemId) => ({
				id: crypto.randomUUID(),
				orgId,
				workItemId,
				occurredAt: at,
				eventType: "work.specification_updated",
				actorType: "system" as const,
				actorId: "test",
				payload: { privateNote: "private" },
			})),
		);
		const delta = (await f.readBoard({
			...changes,
			afterSequence: baseline.afterSequence,
			limit: 1,
		})) as { afterSequence: number };
		expect(delta).toMatchObject({
			changes: [
				{
					workItemId: boardItem,
					timestamp: at,
					type: "work.specification_updated",
				},
			],
			hasMore: true,
		});
		expect(JSON.stringify(delta)).not.toContain("private");
		const last = (await f.readBoard({
			...changes,
			afterSequence: delta.afterSequence,
		})) as { afterSequence: number };
		expect(last).toMatchObject({
			changes: [{ workItemId: second }],
			hasMore: false,
		});
		expect(
			await f.readBoard({ ...changes, afterSequence: last.afterSequence }),
		).toMatchObject({ changes: [], hasMore: false });
	});

	it("reads epic progress only within the granted project and reports live dependencies", async () => {
		const f = await boardFixture();
		const epicId = crypto.randomUUID();
		const earlier = crypto.randomUUID();
		await seedGroups(f, [{ id: epicId, projectId }]);
		await f.db.insert(workItems).values({
			...workDefaults,
			id: earlier,
			orgId: "org-1",
			projectId,
			title: "Wave 3C2",
			createdAt: at,
			updatedAt: at,
		});
		await f.db
			.update(workItems)
			.set({ title: "Wave 3C10" })
			.where(eq(workItems.id, boardItem));
		await seedGroupMembers(f, epicId, [earlier, boardItem, otherItem]);
		await f.db.insert(workItemRelations).values({
			id: crypto.randomUUID(),
			orgId: "org-1",
			fromWorkItemId: earlier,
			toWorkItemId: boardItem,
			relationType: "blocks",
			createdAt: at,
		});
		await seedAttempts(f, "org-1", at, [
			{ workItemId: earlier },
			{
				workItemId: boardItem,
				finishedAt: at,
				runtimeState: "finished",
				outcome: "landed_unverified",
				metadata: { settlement: { mode: "commit" } },
			},
		]);
		const result = await f.readBoard({ view: "progress", projectId, epicId });
		expect(result).toMatchObject({
			epic: { id: epicId },
			counts: { total: 2, open: 2, moving: 1, landedUnverified: 1 },
			signalCoverage: 2,
			waves: [
				{ id: earlier, startedAt: at },
				{ id: boardItem, startedAt: at },
			],
			blockers: [
				{ blockedId: boardItem, blockerId: earlier, blockerTitle: "Wave 3C2" },
			],
		});
	});

	it("reads Ship results stamped on the deployed push, only within the granted project", async () => {
		const f = await boardFixture();
		const head = "a".repeat(40);
		const pushId = crypto.randomUUID();
		const pushedAt = new Date(Date.now() - 60_000).toISOString();
		await f.db.insert(workItems).values({
			id: pushId,
			orgId: "org-1",
			projectId,
			title: `Commit watch ${head.slice(0, 9)}`,
			disposition: "cancelled",
			workKind: "operations",
			admissionSpecRevision: "test",
			metadata: {
				repositoryObserver: 1,
				event: {
					kind: "push",
					sha: head,
					evidenceUrl: "https://example.com/push",
				},
			},
			createdAt: pushedAt,
			updatedAt: pushedAt,
		} as never);
		const { settleRecoveredRepositoryShipObservations } =
			await import("@tedix/db/queries/repository-observer-settlement");
		const ship = {
			orgId: "org-1",
			projectId,
			repository: "example/repo",
			branch: "main",
			sha: head,
			pushObservationId: pushId,
			evidenceUrl: "https://example.com/ship",
			now: pushedAt,
		};
		for (const [surface, green, occurredAt] of [
			["os", false, "2026-12-04T10:00:00.000Z"],
			["all", true, "2026-12-04T10:05:00.000Z"],
		] as const)
			await settleRecoveredRepositoryShipObservations(f.db, {
				...ship,
				surface,
				green,
				occurredAt,
			});

		expect(await f.readBoard({ view: "ship", projectId })).toMatchObject({
			pushes: [
				{
					workItemId: pushId,
					sha: head,
					shipResults: {
						os: { green: false, occurredAt: "2026-12-04T10:00:00.000Z" },
						all: {
							green: true,
							occurredAt: "2026-12-04T10:05:00.000Z",
							evidenceUrl: "https://example.com/ship",
						},
					},
				},
			],
		});
	});

	it("reads each surface's deployed commit live and reports a silent one as unknown", async () => {
		const f = await boardFixture();
		const [api, os, tedi] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
		// Workers throws on `redirect: "error"`; a read using it never reaches
		// the endpoint, so both fakes reject it the same way.
		const workersRedirect = (init?: RequestInit) => {
			if (init?.redirect === "error")
				throw new TypeError("Invalid redirect value");
		};
		Object.assign(f.env, {
			GIT_SHA: api,
			MCP_URL: "https://mcp.example.test",
			MCP_SERVICE: {
				fetch: async (_url: string, init?: RequestInit) => {
					workersRedirect(init);
					return new Response("down", { status: 503 });
				},
			},
			TEDI_SERVICE: {
				fetch: async (_url: string, init?: RequestInit) => {
					workersRedirect(init);
					return Response.json({
						deployedSha: tedi,
						runtimeDeployedSha: "not-a-sha",
					});
				},
			},
		});
		const osFetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (_url, init) => {
				workersRedirect(init);
				return Response.json({ sha: os });
			});
		try {
			expect(await f.readBoard({ view: "deployment" })).toMatchObject({
				surfaces: [
					{ surface: "api", sha: api },
					{ surface: "os", sha: os },
					{
						surface: "mcp",
						url: "https://mcp.example.test/health",
						sha: null,
					},
					{ surface: "tedi", url: null, sha: tedi },
					{ surface: "tedi-runtime", url: null, sha: null },
				],
			});
		} finally {
			osFetch.mockRestore();
		}
	});
});

describe("workspace chat app draft publication", () => {
	it("publishes only the sender's exact conversation draft and records the agent turn as its source", async () => {
		const f = await fixture();
		await f.db
			.update(osWorkspaces)
			.set({ visibility: "private", ownerUserId: "user-1" })
			.where(eq(osWorkspaces.id, workspaceId));
		const conversationId = "55555555-5555-4555-8555-555555555555";
		const turnId = "66666666-6666-4666-8666-666666666666";
		const proposal = await proposeOsAppFileEdits(
			f.db,
			{
				...appOwner,
				...scope,
				sourceKind: "chat",
				sourceId: conversationId,
				baseRevisionId: revisionId,
				baseRevision: 1,
				content: { manifest, files: appFiles },
				edits: [
					{ path: "client.js", after: "export default () => 'Updated';" },
				],
			},
			async () => {},
		);
		const { publishWorkspaceAppDraft } =
			await import("../../services/workspace-app-draft");
		const input = {
			organizationId: "org-1",
			workspaceId,
			appId: gadgetId,
			proposalId: proposal.id,
			expectedSequence: proposal.sequence,
			rationale: "Updated the screen",
			conversationId,
			turnId,
			userId: "user-1",
		};
		const publish = (params: typeof input) =>
			withCoreStore(f.env, () => publishWorkspaceAppDraft(f.env, params));
		for (const overrides of [
			{ conversationId: turnId },
			{ expectedSequence: proposal.sequence + 1 },
		])
			await expect(publish({ ...input, ...overrides })).rejects.toThrow(
				"not staged by this conversation",
			);
		await f.db
			.update(osWorkspaces)
			.set({ highestApprovalMode: "ask_for_changes" })
			.where(eq(osWorkspaces.id, workspaceId));
		await expect(publish(input)).rejects.toThrow("chat card");
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
		await f.db
			.update(osWorkspaces)
			.set({ highestApprovalMode: "auto", visibility: "org" })
			.where(eq(osWorkspaces.id, workspaceId));
		const published = await publish(input);
		expect(published).toMatchObject({ id: gadgetId, revision: 2 });
		const [record] = await f.db.select().from(osCollaborationProposals);
		expect(record).toMatchObject({
			status: "merged",
			decidedByKind: "user",
			decidedById: "user-1",
			mergedByKind: "user",
			mergedById: "user-1",
			resultRevisionId: published.revisionId,
		});
		expect(JSON.parse(record.decisionEvidenceRefs!)).toEqual([
			`workspace-turn:${turnId}`,
		]);
		expect(JSON.parse(record.mergeEvidenceRefs!)).toEqual([
			`workspace-turn:${turnId}`,
		]);
	});
});
