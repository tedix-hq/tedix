import { workspaceOutputIndex } from "@tedix/db/schema/workspace-feed";
import { auditDeliveryOutbox } from "@tedix/db/schema/audit-events";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import { createOsOutput } from "../../services/os-workspace-outputs";
import { proposeOsAppFileEdits } from "@tedix/db/queries/os-workspaces/collaboration-app-edit";
import * as gadgetRevisionQueries from "@tedix/db/queries/os-workspaces/gadget-revisions";
import * as gadgetQueries from "@tedix/db/queries/os-workspaces/gadgets";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interactions";
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { appRuntimeCodeDigest } from "@tedix/api-contract/utils/app-runtime";
import { validateAppSourceFixture } from "../../../test/app-source-validation-fixture";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	osWorkspaces,
	osCollaborationProposals,
	osGadgets,
	osGadgetRevisions,
	osGadgetCode,
	osGadgetCodeBlobs,
	osGadgetExecutions,
	osWorkspaceResources,
} from "@tedix/db/schema/os-workspaces";
import {
	osOutputs,
	osOutputRevisions,
} from "@tedix/db/tenant-store/outputs-schema";
import {
	kernelConversations,
	kernelRuntimeRuns,
} from "@tedix/db/schema/cognitive-runtime";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "@tedix/db/schema/external-agent-identity";
import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-identity";
import { bindForwardedOwnerHostSession } from "../orpc-authentication";
import { osCollaborationProcedures } from "./os-workspace-collaboration";
import { organizations } from "@tedix/db/schema/organizations";
import { tedis } from "@tedix/db/schema/tedis";
import { projects } from "@tedix/db/schema/projects";
import {
	workAttemptOutcomes,
	workAttempts,
	workEvents,
	workEvidence,
	workItemRelations,
	workItems,
} from "@tedix/db/schema/work-items";
import { workCaseItems, workCases } from "@tedix/db/schema/work-factory";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
} from "@tedix/db/schema/os-collaborators";
import { eq } from "drizzle-orm";
import {
	mintWorkspaceAppSession,
	verifyWorkspaceAppSession,
	mintAppCallGrant,
	verifyAppCallGrant,
} from "@tedix/auth/workspace-app-session";
import { describe, expect, it, vi } from "vite-plus/test";
import { userContext, apiKeyContext } from "../test-context";
import { createOsAppRuntimeRouter } from "./os-app-runtime";
import { splitOsGadgetCodeRow } from "@tedix/db/queries/os-workspaces/gadget-code";

/** Store an app revision's files the way the product does: a shared blob and a pointer row. */
async function insertGadgetCode(
	db: Pick<ReturnType<typeof createDbQueryClient>, "insert">,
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

const outputStores = new WeakMap<
	object,
	ReturnType<typeof workspaceOutputFixture>
>();
function outputDb(db: object) {
	return outputStores.get(db)!.tenant;
}

async function fixture(
	manifestOverrides: Record<string, unknown> = {},
	organizationId = "org-1",
	files: { "server.js": string; [path: string]: string } = appFiles,
) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
	outputStores.set(
		db,
		workspaceOutputFixture(sqlite, { coreSchemaExists: true }),
	);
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
			descopeUserId: "user-" + id,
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
		DB: facade,
		SECRETS_MASTER_KEY: key,
		TEDI_SERVICE: {
			fetch: (request: Request) =>
				new URL(request.url).pathname.endsWith("/validate")
					? validateAppSourceFixture(request)
					: fetch(request),
		},
	} as unknown as CloudflareEnv;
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
	const client = createRouterClient(router, { context });
	return { db, env, router, context, client, fetch, sqlite };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const draftEdit = {
	...scope,
	expectedRevisionId: revisionId,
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
	return db
		.update(osCollaborationProposals)
		.set(values)
		.where(eq(osCollaborationProposals.id, id));
}

function setCurrentRevision(db: Fixture["db"], currentRevisionId: string) {
	return db
		.update(osGadgets)
		.set({ currentRevisionId })
		.where(eq(osGadgets.id, gadgetId));
}

async function revisionFiles(db: Fixture["db"], revisionId: string) {
	const code = await gadgetRevisionQueries.getOsGadgetCode(db, {
		organizationId: "org-1",
		revisionId,
	});
	return JSON.parse(code!.files) as Record<string, string>;
}

function internalClient({ router, env, context }: Fixture) {
	return createRouterClient(router, {
		context: userContext({
			env,
			organizationId: context.organizationId,
			headers: { "X-Service-Binding": "true" },
		}),
	});
}

it("returns NOT_FOUND when the app disappears while listing triggers", async () => {
	const { client } = await fixture({
		config: {
			...manifest.config,
			triggers: [{ id: "inbound", kind: "webhook", method: "receive" }],
		},
	});
	const getOsGadget = gadgetQueries.getOsGadget;
	const lookup = vi
		.spyOn(gadgetQueries, "getOsGadget")
		.mockImplementationOnce(getOsGadget)
		.mockResolvedValueOnce(null);
	try {
		await expect(client.listTriggers(scope)).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "App not found",
		});
	} finally {
		lookup.mockRestore();
	}
});

it("returns 404 when a workspace app revision has no client.js", async () => {
	const { router, context } = await fixture({}, "org-1", {
		"server.js": appFiles["server.js"],
		"client.tsx": "",
	});
	const result = await new RPCHandler(router).handle(
		new Request("https://api.example.test/rpc/client", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ json: scope }),
		}),
		{ prefix: "/rpc", context },
	);
	expect(result.response?.status).toBe(404);
	await expect(result.response?.json()).resolves.toMatchObject({
		json: { code: "NOT_FOUND", message: "This app has no client code" },
	});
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
		for (const input of [
			{},
			{ status: 1 },
			{ status: "unknown" },
			{ status: "open", extra: true },
		])
			await expectErrorCode(invoke(input), "BAD_REQUEST");
		await expectErrorCode(
			invoke({ status: "open" }, "count", "forged"),
			"FORBIDDEN",
		);
		expect(fetch).not.toHaveBeenCalled();
	});
	it("requires machine write access for invocation while permitting discovery without code", async () => {
		const { env, router, fetch, db } = await fixture({
			operations: [operation],
		});
		const reader = createRouterClient(router, {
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
		const discovered = (operations: unknown[]) => ({ revisionId, operations });
		expect(await reader.listOperations(scope)).toEqual(discovered([operation]));
		await db
			.update(osGadgetRevisions)
			.set({ manifest: JSON.stringify(manifest) })
			.where(eq(osGadgetRevisions.id, revisionId));
		expect(await reader.listOperations(scope)).toEqual(discovered([]));
		expect(fetch).not.toHaveBeenCalled();
	});
	it("rejects cross-organization discovery and stale revision calls", async () => {
		const { env, router, client, db, fetch } = await fixture({
			operations: [operation],
		});
		const outsider = createRouterClient(router, {
			context: apiKeyContext({
				env,
				organizationId: "other-org",
				scopes: ["apps:read", "apps:write"],
			}),
		});
		await expectErrorCode(outsider.listOperations(scope), "NOT_FOUND");
		const { session } = await client.open(scope);
		await setCurrentRevision(db, previewId);
		await expectErrorCode(
			client.invokeOperation({
				...scope,
				session,
				name: "count",
				input: { status: "open" },
			}),
			"FORBIDDEN",
		);
		expect(fetch).not.toHaveBeenCalled();
		expect(await db.select().from(osGadgetExecutions)).toEqual([]);
	});
});

describe("workspace app runtime API admission", () => {
	it.each([
		{ problem: "malformed JSON", storedManifest: "{" },
		{ problem: "invalid schema", storedManifest: "{}" },
	])(
		"asks users to republish a manifest with $problem",
		async ({ storedManifest }) => {
			const { client } = await fixture();
			const getRevision = gadgetRevisionQueries.getOsGadgetRevision;
			// The manifest index rejects malformed JSON on write.
			const lookup = vi
				.spyOn(gadgetRevisionQueries, "getOsGadgetRevision")
				.mockImplementationOnce(async (...args) => {
					const revision = await getRevision(...args);
					return { ...revision!, manifest: storedManifest };
				});
			try {
				await expect(client.open(scope)).rejects.toMatchObject({
					code: "UNPROCESSABLE_CONTENT",
					message: "App revision data is invalid; republish the app",
				});
			} finally {
				lookup.mockRestore();
			}
		},
	);

	it.each(["user", "external_agent"] as const)(
		"forwards authenticated %s identity despite forged arguments",
		async (kind) => {
			const f = await fixture();
			const context =
				kind === "user"
					? f.context
					: {
							...apiKeyContext({ env: f.env, scopes: ["apps:read"] }),
							externalAgentPrincipalId: "verified-agent",
							externalAgentSessionId: "verified-session",
						};
			const client = createRouterClient(f.router, { context });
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
			expect(Object.keys(body).sort()).toEqual([
				"args",
				"callGrant",
				"callId",
				"method",
				"session",
			]);
			const signed = await verifyWorkspaceAppSession(key, body.session);
			expect(
				await verifyAppCallGrant(key, body.callGrant, signed.sessionId),
			).toMatchObject({ revisionId });
			expect(signed.principal).toEqual({
				kind,
				id: kind === "user" ? "user-1" : "verified-agent",
			});
			expect(signed.role).toBe(kind === "user" ? "build" : "use");
			expect(signed.actorUserId).toBe(kind === "user" ? "user-1" : undefined);
		},
	);
	it("pins resolved claims and refuses a mismatched signed acting user", async () => {
		const f = await fixture();
		const opened = await f.client.open(scope);
		const signed = await verifyWorkspaceAppSession(key, opened.session);

		expect(signed).toMatchObject({
			organizationId: "org-1",
			...scope,
			revisionId,
			principal: { kind: "user", id: "user-1" },
			config: { version: 1, settings: { tags: ["Relevant"] } },
			grants: [{ slot: "sheet", operations: ["outputs.read"] }],
		});
		const { expiresAt: _expiresAt, sessionId: _sessionId, ...claims } = signed;
		const wrongActor = await mintWorkspaceAppSession(key, {
			...claims,
			actorUserId: "another-user",
		});
		await expectErrorCode(
			f.client.call({
				...scope,
				session: wrongActor.token,
				method: "feedback",
				args: [],
			}),
			"FORBIDDEN",
		);
		expect(f.fetch).not.toHaveBeenCalled();
		expect(await f.db.select().from(osGadgetExecutions)).toEqual([]);
	});
	it("dispatches a pinned invocation and records successful and failed calls", async () => {
		const { router, env, fetch, db } = await fixture();
		const client = createRouterClient(router, {
			context: userContext({ env, sub: "user-2" }),
		});
		const { session } = await client.open(scope);
		expect(await client.call(countCall(session))).toEqual({
			result: { count: 1 },
		});
		const receipts = await db.select().from(osGadgetExecutions);
		expect(receipts).toMatchObject([
			{
				gadgetId,
				revisionId,
				status: "completed",
				createdByKind: "user",
				createdById: "user-2",
				grantedCapabilities: JSON.stringify(["app.call"]),
				input: JSON.stringify({ method: "count", args: [] }),
				output: JSON.stringify({ count: 1 }),
			},
		]);
		const request = fetch.mock.calls[0]![0] as Request;
		expect(new URL(request.url).pathname).toBe(
			"/__internal/workspace-app/call",
		);
		expect(request.headers.get("X-Service-Binding")).toBe("true");
		const body = await request.json();
		expect(body).toMatchObject({ callId: receipts[0]!.id, method: "count" });
		// A published revision's code is read by the host, never sent per call.
		expect(body).not.toHaveProperty("files");

		fetch.mockResolvedValueOnce(new Response("Unavailable", { status: 503 }));
		await expectErrorCode(
			client.call({ ...scope, session, method: "rate", args: [] }),
			"BAD_GATEWAY",
		);
		const finalReceipts = await db.select().from(osGadgetExecutions);
		expect(finalReceipts).toHaveLength(2);
		const receipt = finalReceipts.find((row) => row.id !== receipts[0]!.id);
		expect(receipt).toMatchObject({
			status: "failed",
			revisionId,
			createdById: "user-2",
			output: null,
		});
	});
	it("returns BAD_GATEWAY and fails the call receipt when the host replies with non-JSON", async () => {
		const { client, fetch, db } = await fixture();
		const { session } = await client.open(scope);
		fetch.mockResolvedValueOnce(new Response("not JSON", { status: 200 }));

		await expectErrorCode(client.call(countCall(session)), "BAD_GATEWAY");
		expect(await db.select().from(osGadgetExecutions)).toMatchObject([
			{
				status: "failed",
				error: "Workspace app host returned an invalid call response",
				output: null,
			},
		]);
	});
	it("lists and deletes server.js storage only for a signed-in builder, and audits the delete", async () => {
		const { router, env, client, fetch, db } = await fixture();
		fetch.mockResolvedValueOnce(Response.json({ items: [], nextAfter: null }));
		fetch.mockResolvedValueOnce(Response.json({ deleted: true }));
		for (const context of [
			userContext({ env, sub: "user-2" }),
			apiKeyContext({ env, scopes: ["apps:read", "apps:write"] }),
		]) {
			const refused = createRouterClient(router, { context });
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
	it.each([
		["non-JSON", () => new Response("not JSON", { status: 200 })],
		["invalid JSON shape", () => Response.json({})],
	] as const)(
		"returns BAD_GATEWAY for a storage reply with %s",
		async (_, reply) => {
			const { client, fetch } = await fixture();
			fetch.mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply());

			await expectErrorCode(client.listStorage(scope), "BAD_GATEWAY");
			await expectErrorCode(
				client.deleteStorage({ ...scope, key: "n" }),
				"BAD_GATEWAY",
			);
		},
	);
	it("rejects another tenant, workspace, caller and invalid sessions before dispatch", async () => {
		const f = await fixture();
		const { client, router, env, fetch } = f;
		const { session } = await client.open(scope);
		const otherTenant = createRouterClient(router, {
			context: userContext({
				env,
				organizationId: "org-2",
				sub: "stranger",
				permissions: ["os:read"],
			}),
		});
		await expectErrorCode(otherTenant.open(scope), "FORBIDDEN");
		const otherCaller = createRouterClient(router, {
			context: userContext({ env, sub: "user-2", permissions: ["os:read"] }),
		});
		await expectErrorCode(otherCaller.call(countCall(session)), "FORBIDDEN");
		await expectErrorCode(
			client.call({ ...countCall(session), workspaceId: previewId }),
			"NOT_FOUND",
		);
		await expectErrorCode(client.call(countCall(session + "bad")), "FORBIDDEN");
		const {
			expiresAt: _expiresAt,
			sessionId: _sessionId,
			...claims
		} = await verifyWorkspaceAppSession(key, session);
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
			const reader = createRouterClient(router, { context });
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
	it("rechecks connection slots and current grants before the provider adapter", async () => {
		const connectionGrants = [
			{ slot: "calendar", operations: ["connections.call"] },
		];
		const f = await fixture({ resourceGrants: connectionGrants });
		const { db } = f;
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
		// Grants change only with a new revision; a session for the old one is stale.
		const [current] = await db
			.select()
			.from(osGadgetRevisions)
			.where(eq(osGadgetRevisions.id, revisionId));
		await db.insert(osGadgetRevisions).values({
			...current!,
			id: "00000000-0000-4000-8000-0000000000f2",
			revision: current!.revision + 1,
			manifest: JSON.stringify({ ...manifest, resourceGrants: [] }),
		});
		await setCurrentRevision(db, "00000000-0000-4000-8000-0000000000f2");
		await expectErrorCode(internal.capability(request), "FORBIDDEN");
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
	it("admits, rate limits and caps browser error receipts for the failing revision", async () => {
		const { db, router, env } = await fixture();
		const limit = vi.fn(async () => ({ success: true }));
		const reader = createRouterClient(router, {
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
		const error = [{ kind: "error" as const, message: "x" }];
		limit.mockResolvedValueOnce({ success: false });
		await expectErrorCode(report(error), "TOO_MANY_REQUESTS");
		await expectErrorCode(report(error, "not-a-session"), "FORBIDDEN");
		await report([
			{ kind: "error", message: "boom for viewer@example.com", line: 7 },
			{ kind: "error", message: "boom again", line: 7 },
		]);
		await report([{ kind: "error", message: "boom", line: 7 }]);
		const receipts = () =>
			db
				.select()
				.from(osGadgetExecutions)
				.where(eq(osGadgetExecutions.createdById, "workspace-app-client"));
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
		const status = await reader.clientErrorStatus(scope);
		expect(status.failingSinceRevision).toBe(status.revision);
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
		// Over 1000 receipts: 20 on each of revisions 11-70 except 59, so the
		// unbroken failing run behind revision 70 starts at 60.
		await db
			.update(osGadgetRevisions)
			.set({ revision: 70 })
			.where(eq(osGadgetRevisions.id, revisionId));
		const [template] = await receipts();
		for (let revision = 11; revision <= 70; revision++) {
			if (revision === 59) continue;
			for (let n = 0; n < 20; n++)
				await db.insert(osGadgetExecutions).values({
					...template!,
					id: crypto.randomUUID(),
					revision,
				});
		}
		expect(await reader.clientErrorStatus(scope)).toMatchObject({
			revision: 70,
			failingSinceRevision: 60,
		});
	});
	it("loads existing receipts once per report and survives a concurrent first report", async () => {
		const { db, router, env } = await fixture();
		const reader = createRouterClient(router, {
			context: {
				...userContext({ env, sub: "user-2" }),
				rateLimiter: { limit: async () => ({ success: true }) },
			} as ReturnType<typeof userContext>,
		});
		const { session } = await reader.open(scope);
		const prepare = vi.spyOn(
			env.DB as unknown as { prepare: (query: string) => unknown },
			"prepare",
		);
		await reader.reportClientErrors({
			...scope,
			session,
			errors: [1, 2, 3, 4, 5].map((line) => ({
				kind: "error" as const,
				message: "x",
				line,
			})),
		});
		const existenceSelects = prepare.mock.calls.filter(
			([query]) =>
				/^select .* from "os_gadget_executions"/i.test(query) &&
				/"id" in \(/i.test(query),
		);
		expect(existenceSelects).toHaveLength(1);
		prepare.mockRestore();
		const same = [{ kind: "error" as const, message: "x", line: 99 }];
		const results = await Promise.all([
			reader.reportClientErrors({ ...scope, session, errors: same }),
			reader.reportClientErrors({ ...scope, session, errors: same }),
		]);
		expect(results).toEqual([{ saved: 1 }, { saved: 1 }]);
		const rows = await db
			.select()
			.from(osGadgetExecutions)
			.where(eq(osGadgetExecutions.createdById, "workspace-app-client"));
		expect(rows).toHaveLength(6);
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
			context: userContext({
				env: f.env,
				sub: "outside",
				organizationId: "org-other",
			}),
		});
	}

	it.each(["use", "build"] as const)(
		"serves only client code and granted sourceless Outputs to a cross-org %s collaborator",
		async (role) => {
			const f = await fixture();
			await seedOutput(f.db);
			const outside = await collaborator(f, role);
			const opened = await outside.client(scope);
			expect(opened).toMatchObject({
				role,
				revisionId,
				client: appFiles["client.js"],
			});
			expect(JSON.stringify(opened)).not.toContain("server.js");
			expect(JSON.stringify(opened)).not.toContain(appFiles["server.js"]);
			const read = { ...scope, session: opened.session, slot: "sheet" };
			expect(await outside.readOutput(read)).toEqual(
				canonicalizeOutputContent(document),
			);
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
		},
	);

	it.each([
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
	])(
		"denies cross-org Output reads with absent, malformed or sourced envelopes: %s",
		async (accessEnvelope) => {
			const f = await fixture();
			await seedOutput(f.db);
			const outside = await collaborator(f);
			const { session } = await outside.client(scope);
			await outputDb(f.db)
				.update(osOutputRevisions)
				.set({ accessEnvelope })
				.where(eq(osOutputRevisions.id, outputRevisionId));
			await expectErrorCode(
				outside.readOutput({ ...scope, session, slot: "sheet" }),
				"FORBIDDEN",
			);
			await expectErrorCode(
				internalClient(f).capability(read(session)),
				"FORBIDDEN",
			);
		},
	);

	it("rechecks grants, role, revision, expiry and workspace binding on browser Output reads", async () => {
		const f = await fixture();
		await seedOutput(f.db, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
		const outside = await collaborator(f, "build");
		const { session } = await outside.client(scope);
		const readBrowser = (token: string) =>
			outside.readOutput({ ...scope, session: token, slot: "sheet" });
		await expectErrorCode(readBrowser(session), "NOT_FOUND");
		const internalSession = await f.client.open(scope);
		await expectErrorCode(
			internalClient(f).capability(read(internalSession.session)),
			"NOT_FOUND",
		);
		await outputDb(f.db)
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

	async function seedOutput(
		db: Fixture["db"],
		outputWorkspaceId = workspaceId,
		content:
			| typeof document
			| { kind: "sheet"; columns: string[]; rows: string[][] } = document,
	) {
		await createOsOutput(
			db,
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
		await db.insert(osWorkspaceResources).values({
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
	}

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

	it("reads a granted Output beyond 200 resources and returns NOT_FOUND for a missing slot", async () => {
		const f = await fixture({
			resourceGrants: ["sheet", "missing"].map((slot) => ({
				slot,
				operations: ["outputs.read"],
			})),
		});
		await seedOutput(f.db);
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
		const internal = internalClient(f);
		const browserRead = (slot: string) =>
			f.client.readOutput({ ...scope, session, slot });
		const capabilityRead = (slot: string) =>
			internal.capability({ ...read(session), slot });

		expect(await browserRead("sheet")).toEqual(
			canonicalizeOutputContent(document),
		);
		expect(await capabilityRead("sheet")).toMatchObject({
			output: { id: outputId },
			revision: { content: canonicalizeOutputContent(document) },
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
		const f = await fixture(readWrite);
		await seedOutput(f.db);
		const caller = createRouterClient(f.router, {
			context: userContext({ env: f.env, sub: "user-" + user }),
		});
		const { session } = await caller.open(scope);
		const internal = internalClient(f);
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
		expect(await outputDb(f.db).select().from(osOutputRevisions)).toHaveLength(
			builder ? 2 : 1,
		);
	});

	it("allows a use session only granted Output reads", async () => {
		const f = await fixture(readWrite);
		await seedOutput(f.db);
		const reader = createRouterClient(f.router, {
			context: userContext({ env: f.env, sub: "user-2" }),
		});
		const { session, role } = await reader.open(scope);
		expect(role).toBe("use");
		const internal = internalClient(f);
		expect(await internal.capability(read(session))).toMatchObject({
			output: { id: outputId },
			revision: { content: { kind: "document" } },
		});
		// A call's signed access check stands in for repeating it, but only for
		// the session it was minted for and the revision it checked.
		const { sessionId } = await verifyWorkspaceAppSession(key, session);
		const readWithGrant = (callGrant: string) =>
			internal.capability({ ...read(session), callGrant });
		expect(
			await readWithGrant(
				await mintAppCallGrant(key, { sessionId, role: "use", revisionId }),
			),
		).toMatchObject({ output: { id: outputId } });
		expect(
			await readWithGrant(
				await mintAppCallGrant(key, {
					sessionId: "another-session",
					role: "build",
					revisionId,
				}),
			),
		).toMatchObject({ output: { id: outputId } });
		await expectErrorCode(
			readWithGrant(
				await mintAppCallGrant(key, {
					sessionId,
					role: "use",
					revisionId: crypto.randomUUID(),
				}),
			),
			"FORBIDDEN",
		);
		await expectErrorCode(
			internal.capability({ ...read(session), slot: "ungranted" }),
			"FORBIDDEN",
		);
		await expectErrorCode(internal.capability(write(session)), "FORBIDDEN");
		for (const operation of ["skills.run", "connections.call"] as const)
			await expectErrorCode(
				internal.capability({ ...read(session), operation }),
				"FORBIDDEN",
			);

		const machine = createRouterClient(f.router, {
			context: apiKeyContext({ env: f.env, scopes: ["apps:read"] }),
		});
		const machineSession = await machine.open(scope);
		await expectErrorCode(
			internal.capability(read(machineSession.session)),
			"FORBIDDEN",
		);
	});

	it("keeps preview sessions read-only even for a builder with a write grant", async () => {
		const f = await fixture(readWrite);
		await seedOutput(f.db);
		const { session } = await f.client.preview({
			...scope,
			revisionId,
			previewId,
		});
		expect(await verifyWorkspaceAppSession(key, session)).toMatchObject({
			previewId,
			revisionId,
		});
		const internal = internalClient(f);
		expect(await internal.capability(read(session))).toMatchObject({
			output: { id: outputId },
		});
		await expectErrorCode(internal.capability(write(session)), "FORBIDDEN");
	});

	it("lets a patch grant patch a granted Output but never write its whole body", async () => {
		const f = await fixture(outputGrants("outputs.read", "outputs.patch"));
		await seedOutput(f.db);
		const { session } = await f.client.open(scope);
		const internal = internalClient(f);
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

	it("returns committed sheet saves immediately and surfaces stale row conflicts distinctly", async () => {
		const f = await fixture(readWrite);
		const sheet = {
			kind: "sheet" as const,
			columns: ["Review ID", "Feedback"],
			rows: [["r-1", "Original"]],
		};
		await seedOutput(f.db, workspaceId, sheet);
		const { session } = await f.client.open(scope);
		const internal = internalClient(f);
		const updated = {
			...sheet,
			rows: [["r-1", "Saved clarification"]],
		};
		// Commit revision 2, then read immediately while the shared index still holds revision 1.
		const written = (await internal.capability({
			session,
			operation: "outputs.write",
			slot: "sheet",
			args: { content: updated, expectedRevision: 1 },
		})) as { revision: { revision: number } };
		expect(written.revision.revision).toBe(2);
		await f.db
			.delete(workspaceOutputIndex)
			.where(eq(workspaceOutputIndex.revision, 2));
		const readBack = (await internal.capability(read(session))) as {
			revision: { revision: number; content: typeof updated };
		};
		expect(readBack.revision.revision).toBe(2);
		expect(readBack.revision.content.rows).toEqual(updated.rows);

		// A stale expectedRevision is rejected with CONFLICT without overwriting revision 2.
		await expect(
			internal.capability({
				session,
				operation: "outputs.write",
				slot: "sheet",
				args: {
					content: { ...sheet, rows: [["r-1", "Stale write"]] },
					expectedRevision: 1,
				},
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Output revision changed",
		});

		// A runtime-app stale row rejection surfaces as CONFLICT with its distinct reason, not generic BAD_GATEWAY.
		f.fetch.mockResolvedValueOnce(
			Response.json(
				{ error: { code: "CONFLICT", message: "row_changed" } },
				{ status: 409 },
			),
		);
		await expect(
			f.client.call({
				...scope,
				session,
				method: "save",
				args: ["r-1", JSON.stringify(["r-1", "Original"]), { Feedback: "New" }],
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "row_changed",
		});
		const [receipt] = await f.db.select().from(osGadgetExecutions);
		expect(receipt).toMatchObject({
			status: "failed",
			error: "row_changed",
			output: null,
		});
	});

	it("does not let one app's session call another app in the same workspace", async () => {
		const f = await fixture();
		await f.db.insert(osGadgets).values({
			id: otherGadgetId,
			...appOwner,
			workspaceId,
			name: "Other",
			currentRevisionId: revisionId,
		});
		const { session } = await f.client.open(scope);
		await expectErrorCode(
			f.client.call({ ...countCall(session), gadgetId: otherGadgetId }),
			"FORBIDDEN",
		);
		expect(f.fetch).not.toHaveBeenCalled();
	});
});

describe("app chat drafts", () => {
	async function chatFixture(manifestOverrides?: Record<string, unknown>) {
		const f = await fixture(manifestOverrides);
		// The workspace store holds this workspace's chats.
		Object.assign(outputStores.get(f.db)!.runtime, {
			hasConversation: async (
				at: { organizationId: string; workspaceId: string },
				conversationId: string,
			) =>
				at.organizationId === "org-1" &&
				at.workspaceId === workspaceId &&
				conversationId === "chat-1",
		});
		const collaboration = createRouterClient(osCollaborationProcedures, {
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
			await f.db.insert(tedis).values({
				id: "tedi-viewer",
				organizationId: "org-1",
				name: "Viewer",
				slug: "viewer",
				scope: "personal",
				ownerUserId: "user-2",
				status: "active",
			});
			const setRole = (role: "member" | "viewer") =>
				f.db
					.update(organizationMembers)
					.set({ role })
					.where(eq(organizationMembers.id, "member-2"));
			const context = apiKeyContext({ env: f.env, scopes: ["apps:write"] });
			if (kind === "tedi") {
				context.authType = "tedi";
				context.tediId = "tedi-viewer";
				context.tediScopes = ["apps:read", "apps:write"];
				await expect(
					createRouterClient(f.router, { context }).open(scope),
				).resolves.toMatchObject({ role: "use" });
			} else if (kind === "external_agent") {
				context.externalAgentPrincipalId = "external-1";
				context.externalAgentSessionId = "session-1";
			}
			const caller = createRouterClient(osCollaborationProcedures, { context });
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
				edits: [{ path: "server.js", before, after }],
			});
		expect(
			(await edit(proposal.sequence, "return 2", "return 3")).proposal,
		).toMatchObject({ id: proposal.id, sequence: 1 });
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
		expect(await f.db.select().from(osCollaborationProposals)).toHaveLength(1);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
		await expectErrorCode(
			edit(1, "return 3", "return ; } } broken("),
			"BAD_REQUEST",
		);
		const current = await f.collaboration.get({ proposalId: proposal.id });
		expect(current.proposal.sequence).toBe(1);
		const accepted = await f.client.acceptEdit({
			...scope,
			proposalId: proposal.id,
			expectedSequence: 1,
			rationale: "Reviewed changes",
		});
		expect(accepted.revision.revision).toBe(2);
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
		f.sqlite.exec("DROP TABLE os_collaboration_proposals");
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
		const reader = createRouterClient(f.router, {
			context: userContext({ env: f.env, sub: "user-2" }),
		});
		await expectErrorCode(
			reader.draft({ ...scope, proposalId: proposal.id }),
			"FORBIDDEN",
		);
		await expectErrorCode(reader.proposeEdit(f.input), "FORBIDDEN");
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
			context: f.context,
		});
		return { ...f, content, proposal, draft, collaboration };
	}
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
			context: {
				...apiKeyContext({ env: f.env, scopes: ["apps:write"] }),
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
			key: expect.stringMatching(/^p_[a-f0-9]{32}$/),
		});
		expect(JSON.stringify(body.actor)).not.toContain("verified-agent");
		expect(body.canonical).toMatchObject({
			revision: f.proposal.sequence,
			revisionId,
		});
		for (const header of ["Authorization", "Cookie", "X-API-Key"])
			expect(requests[0]!.headers.has(header)).toBe(false);
		expect((await f.client.open(scope)).revisionId).toBe(revisionId);
		for (const overrides of [
			{ expectedSequence: input.expectedSequence + 1 },
			{ expectedRevisionId: previewId },
		])
			await expectErrorCode(
				agent.readDraftRoom({ ...input, ...overrides }),
				"CONFLICT",
			);
		for (const context of [
			apiKeyContext({ env: f.env, scopes: ["apps:read"] }),
			userContext({ env: f.env, sub: "user-2" }),
		]) {
			const denied = createRouterClient(f.router, { context });
			await expectErrorCode(denied.readDraftRoom(input), "FORBIDDEN");
		}
		const foreign = createRouterClient(f.router, {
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
	it("denies viewers and machines Code writes and draft comparison", async () => {
		const f = await draftFixture();
		const save = {
			...scope,
			expectedRevisionId: revisionId,
			content: f.content,
		};
		const viewer = createRouterClient(f.router, {
			context: userContext({
				env: f.env,
				sub: "user-2",
				permissions: ["os:read", "os:author"],
			}),
		});
		const machine = createRouterClient(f.router, {
			context: apiKeyContext({ env: f.env }),
		});
		await expectErrorCode(viewer.saveDraft(save), "FORBIDDEN");
		await expectErrorCode(machine.saveDraft(save), "FORBIDDEN");
		await expectErrorCode(
			viewer.mergeDraft({
				...scope,
				proposalId: f.proposal.id,
				expectedSequence: 0,
			}),
			"FORBIDDEN",
		);
	});
});

describe("MCP app editing", () => {
	async function agentFixture() {
		const f = await fixture();
		const context = {
			...apiKeyContext({ env: f.env, scopes: ["apps:read", "apps:write"] }),
			externalAgentPrincipalId: "agent-1",
			externalAgentSessionId: "session-1",
		};
		return { ...f, agent: createRouterClient(f.router, { context }) };
	}
	it("drafts with an attested agent and requires a builder to accept without rewriting history", async () => {
		const f = await agentFixture();
		const { proposal } = await f.agent.proposeEdit(draftEdit);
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
		await expectErrorCode(f.agent.acceptEdit(decision), "FORBIDDEN");
		await expectErrorCode(
			f.agent.acceptEdit({ ...decision, expectedSequence: 1 }),
			"CONFLICT",
		);
		const restore = { ...scope, revisionId, expectedRevisionId: revisionId };
		await expectErrorCode(
			f.agent.restoreRevision({ ...restore, revisionId: previewId }),
			"NOT_FOUND",
		);
		await expectErrorCode(
			f.agent.restoreRevision({ ...restore, expectedRevisionId: previewId }),
			"CONFLICT",
		);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
		const published = await f.client.acceptEdit(decision);
		expect((await f.client.acceptEdit(decision)).revision.id).toBe(
			published.revision.id,
		);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(2);
		const restored = await f.agent.restoreRevision({
			...scope,
			revisionId,
			expectedRevisionId: published.revision.id,
		});
		expect(restored.revision.revision).toBe(3);
		expect(await revisionFiles(f.db, restored.revision.id)).toEqual(appFiles);
		expect(
			(await f.agent.revisions(scope)).revisions.map((r) => r.revision),
		).toEqual([3, 2, 1]);
	});
	it("denies draft editing and reuse after a machine loses write scope", async () => {
		const f = await agentFixture();
		const { proposal } = await f.agent.proposeEdit(draftEdit);
		const { session } = await f.agent.draft({
			...scope,
			proposalId: proposal.id,
		});
		const reduced = createRouterClient(f.router, {
			context: {
				...apiKeyContext({ env: f.env, scopes: ["apps:read"] }),
				externalAgentPrincipalId: "agent-1",
				externalAgentSessionId: "session-1",
			},
		});
		expect((await reduced.open(scope)).role).toBe("use");
		await expectErrorCode(reduced.proposeEdit(draftEdit), "FORBIDDEN");
		await expectErrorCode(
			reduced.restoreRevision({
				...scope,
				revisionId,
				expectedRevisionId: revisionId,
			}),
			"FORBIDDEN",
		);
		await expectErrorCode(reduced.call(countCall(session)), "FORBIDDEN");
		expect(f.fetch).not.toHaveBeenCalled();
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
		const client = createRouterClient(f.router, { context });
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
			collaboration: createRouterClient(osCollaborationProcedures, { context }),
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
		const client = createRouterClient(osCollaborationProcedures, { context });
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

	function seedAttempts(
		f: Fixture,
		orgId: string,
		startedAt: string,
		attempts: Array<
			Pick<typeof workAttempts.$inferInsert, "workItemId"> &
				Partial<typeof workAttempts.$inferInsert>
		>,
	) {
		// These tests read Attempt history without running admission.
		f.sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
		return f.db.insert(workAttempts).values(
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
		const reader = createRouterClient(f.router, {
			context: userContext({ env: f.env, organizationId, sub: "user-2" }),
		});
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

	it("allows scoped machine Work reads only through a grant for this call and bound project", async () => {
		const f = await boardFixture([
			{ slot: "board", operations: ["work.read", "outputs.read"] },
		]);
		const machineContext = apiKeyContext({
			env: f.env,
			scopes: ["apps:read", "mcp:work.read"],
		});
		const machine = createRouterClient(f.router, { context: machineContext });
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
		const { expiresAt: _expiresAt, sessionId: _sessionId, ...claims } = signed;
		const { token } = await mintWorkspaceAppSession(key, {
			...claims,
			role: "viewer",
		});
		await expectErrorCode(f.internal.capability(request(token)), "FORBIDDEN");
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
				.where(eq(organizationMembers.descopeUserId, `user-${suffix}`));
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
			.where(eq(organizationMembers.descopeUserId, "user-2"));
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
		await f.db.insert(workCases).values(
			[
				[epicId, projectId],
				[otherEpicId, otherProjectId],
			].map(([id, projectId]) => ({
				id: id!,
				projectId,
				orgId,
				title: "Test group",
				kind: "delivery",
				accountableOwnerType: "system" as const,
				accountableOwnerId: "tedix",
				openedAt: at,
				createdAt: at,
				updatedAt: at,
			})),
		);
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
		await f.db.insert(workCaseItems).values(
			[boardItem, second, otherItem].map((workItemId) => ({
				id: crypto.randomUUID(),
				orgId,
				caseId: epicId,
				workItemId,
				discoveredAt: at,
			})),
		);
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
		expect(await f.readBoard({ view: "groups", projectId })).toMatchObject({
			groups: [{ id: epicId }],
			nextCursor: null,
		});
		expect(await f.readBoard({ ...group, limit: 1 })).toMatchObject({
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
					cost: { usd: 0.125, runs: 1, unreported: 0 },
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
		await f.db.insert(workCases).values({
			id: epicId,
			orgId: "org-1",
			projectId,
			title: "Test epic",
			kind: "delivery",
			accountableOwnerType: "system",
			accountableOwnerId: "tedix",
			openedAt: at,
			createdAt: at,
			updatedAt: at,
		});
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
		await f.db.insert(workCaseItems).values(
			[earlier, boardItem, otherItem].map((workItemId) => ({
				id: crypto.randomUUID(),
				orgId: "org-1",
				caseId: epicId,
				workItemId,
				discoveredAt: at,
			})),
		);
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
		for (const overrides of [
			{ conversationId: turnId },
			{ expectedSequence: proposal.sequence + 1 },
		])
			await expect(
				publishWorkspaceAppDraft(f.env, { ...input, ...overrides }),
			).rejects.toThrow("not staged by this conversation");
		await f.db
			.update(osWorkspaces)
			.set({ highestApprovalMode: "ask_for_changes" })
			.where(eq(osWorkspaces.id, workspaceId));
		await expect(publishWorkspaceAppDraft(f.env, input)).rejects.toThrow(
			"chat card",
		);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
		await f.db
			.update(osWorkspaces)
			.set({ highestApprovalMode: "auto", visibility: "org" })
			.where(eq(osWorkspaces.id, workspaceId));
		const published = await publishWorkspaceAppDraft(f.env, input);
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
