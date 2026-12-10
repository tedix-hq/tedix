import { workspaceOutputIndex } from "@tedix/db/schema/workspace-feed";
import { auditDeliveryOutbox } from "@tedix/db/schema/audit-events";
import { env as workerEnv } from "cloudflare:workers";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import { createOsOutput } from "../../services/os-workspace-outputs";
import { storeOutputRevisionBody } from "../../services/os-output-revision-body-store";
import { proposeOsAppFileEdits } from "@tedix/db/queries/os-workspaces/collaboration";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-workspaces";
import { getOsGadgetCode } from "@tedix/db/queries/os-workspaces/gadgets";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interactions";
import { createRouterClient } from "@orpc/server";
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
import { bindForwardedOwnerHostSession } from "../orpc";
import { osCollaborationProcedures } from "./os-workspace-collaboration";
import { organizations } from "@tedix/db/schema/organizations";
import { tedis } from "@tedix/db/schema/tedis";
import { projects } from "@tedix/db/schema/projects";
import {
	workAttempts,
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
import { upsertDispatcherHealthReport } from "@tedix/db/queries/work-items/dispatcher-health";
import { saveRunnerThroughput } from "@tedix/db/queries/runner-throughput";
import {
	mintWorkspaceAppSession,
	verifyWorkspaceAppSession,
	mintAppCallGrant,
	verifyAppCallGrant,
} from "@tedix/auth/workspace-app-session";
import { describe, expect, it, vi } from "vite-plus/test";
import { userContext, apiKeyContext } from "../test-context";
import { createOsAppRuntimeRouter } from "./os-app-runtime";
import { hydrateOutputRevision } from "../../services/os-output-revision-body-store";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-workspaces";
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
const scope = { workspaceId, gadgetId };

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
	await db.insert(organizationMembers).values([
		{
			id: "member-1",
			organizationId,
			descopeUserId: "user-1",
			email: "one@example.test",
			name: "One",
			role: "member",
			status: "active",
		},
		{
			id: "member-2",
			organizationId,
			descopeUserId: "user-2",
			email: "two@example.test",
			name: "Two",
			role: "viewer",
			status: "active",
		},
	]);
	await db.insert(osWorkspaces).values({
		id: workspaceId,
		organizationId,
		name: "Fictional apps",
		createdByKind: "user",
		createdById: "user-1",
	});
	await db.insert(osGadgets).values({
		id: gadgetId,
		organizationId,
		workspaceId,
		name: "Counter",
		currentRevisionId: revisionId,
		createdByKind: "user",
		createdById: "user-1",
	});
	await db.insert(osGadgetRevisions).values({
		id: revisionId,
		organizationId,
		gadgetId,
		revision: 1,
		manifest: JSON.stringify({
			entry: "tedix:runtime/v1",
			capabilities: [],
			config: { version: 1, settings: { tags: ["Relevant"] } },
			resourceGrants: [{ slot: "sheet", operations: ["outputs.read"] }],
			...manifestOverrides,
		}),
		createdByKind: "user",
		createdById: "user-1",
	});
	const fetch = vi.fn(async (_request: Request) => Response.json({ count: 1 }));
	const validateFetch = vi.fn(validateAppSourceFixture);
	const env = {
		ENVIRONMENT: "test",
		OS_URL: "https://os.example.test",
		DB: facade,
		SECRETS_MASTER_KEY: key,
		TEDI_SERVICE: {
			fetch: (request: Request) =>
				new URL(request.url).pathname.endsWith("/validate")
					? validateFetch(request)
					: fetch(request),
		},
	} as unknown as CloudflareEnv;
	const files = { "server.js": "export class App {}", "client.js": "" };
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
	return { db, env, router, context, client, fetch, validateFetch, sqlite };
}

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
	it("discovers the pinned manifest without loading or returning source code", async () => {
		const { client, db, fetch } = await fixture({ operations: [operation] });
		await db
			.delete(osGadgetCode)
			.where(eq(osGadgetCode.revisionId, revisionId));
		expect(await client.listOperations(scope)).toEqual({
			revisionId,
			operations: [operation],
		});
		expect(fetch).not.toHaveBeenCalled();
	});
	it("returns an empty list for an older app", async () => {
		const { client } = await fixture();
		expect(await client.listOperations(scope)).toEqual({
			revisionId,
			operations: [],
		});
	});
	it("invokes using only discovery and records the named input in the app ledger", async () => {
		const { client, fetch, db } = await fixture({ operations: [operation] });
		const discovered = await client.listOperations(scope);
		const { session } = await client.open(scope);
		expect(
			await client.invokeOperation({
				...scope,
				session,
				name: discovered.operations[0]!.name,
				input: { status: "open" },
			}),
		).toEqual({ result: { count: 1 } });
		expect(await fetch.mock.calls[0]![0].json()).toMatchObject({
			method: "count",
			args: [{ status: "open" }],
		});
		expect(await db.select().from(osGadgetExecutions)).toMatchObject([
			{
				status: "completed",
				input: JSON.stringify({ method: "count", args: [{ status: "open" }] }),
			},
		]);
	});
	it.each([
		{},
		{ status: 1 },
		{ status: "unknown" },
		{ status: "open", extra: true },
	])("rejects input that violates the published schema: %j", async (input) => {
		const { client, fetch } = await fixture({ operations: [operation] });
		const { session } = await client.open(scope);
		await expect(
			client.invokeOperation({ ...scope, session, name: "count", input }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(fetch).not.toHaveBeenCalled();
	});
	it("refuses undeclared methods and forged sessions before runtime execution", async () => {
		const { client, fetch } = await fixture({ operations: [operation] });
		const { session } = await client.open(scope);
		await expect(
			client.invokeOperation({ ...scope, session, name: "secret", input: {} }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			client.invokeOperation({
				...scope,
				session: "forged",
				name: "count",
				input: { status: "open" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetch).not.toHaveBeenCalled();
	});
	it("requires machine write access for invocation while permitting discovery with read access", async () => {
		const { env, router, fetch } = await fixture({ operations: [operation] });
		const reader = createRouterClient(router, {
			context: apiKeyContext({ env, scopes: ["apps:read"] }),
		});
		expect((await reader.listOperations(scope)).operations).toEqual([
			operation,
		]);
		const { session } = await reader.open(scope);
		await expect(
			reader.invokeOperation({
				...scope,
				session,
				name: "count",
				input: { status: "open" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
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
		await expect(outsider.listOperations(scope)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const { session } = await client.open(scope);
		await db
			.update(osGadgets)
			.set({ currentRevisionId: previewId })
			.where(eq(osGadgets.id, gadgetId));
		await expect(
			client.invokeOperation({
				...scope,
				session,
				name: "count",
				input: { status: "open" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("workspace app runtime API admission", () => {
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
			const args = [
				{
					principal: { kind: "user", id: "owner" },
					actorUserId: "owner",
					role: "owner",
					CALLER: { role: "owner" },
				},
			];
			await client.call({ ...scope, session, method: "feedback", args });
			const body = (await f.fetch.mock.calls[0]![0].json()) as {
				session: string;
				args: unknown[];
			};
			expect(Object.keys(body).sort()).toEqual([
				"args",
				"callGrant",
				"callId",
				"method",
				"session",
			]);
			expect(body.args).toEqual(args);
			const grantedTo = await verifyWorkspaceAppSession(key, body.session);
			expect(
				await verifyAppCallGrant(
					key,
					(body as unknown as { callGrant: string }).callGrant,
					grantedTo.sessionId,
				),
			).toMatchObject({ revisionId });
			const signed = await verifyWorkspaceAppSession(key, body.session);
			expect(signed.principal).toEqual({
				kind,
				id: kind === "user" ? "user-1" : "verified-agent",
			});
			expect(signed.role).toBe(kind === "user" ? "build" : "use");
			expect(signed.actorUserId).toBe(kind === "user" ? "user-1" : undefined);
		},
	);
	it("refuses a signed acting user that no longer matches the authenticated caller", async () => {
		const f = await fixture();
		const opened = await f.client.open(scope);
		const {
			expiresAt: _expiresAt,
			sessionId: _sessionId,
			...claims
		} = await verifyWorkspaceAppSession(key, opened.session);
		const wrongActor = await mintWorkspaceAppSession(key, {
			...claims,
			actorUserId: "another-user",
		});
		await expect(
			f.client.call({
				...scope,
				session: wrongActor.token,
				method: "feedback",
				args: [],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(f.fetch).not.toHaveBeenCalled();
		expect(await f.db.select().from(osGadgetExecutions)).toEqual([]);
	});
	it("signs the resolved principal, role, pinned revision and manifest grants", async () => {
		const { client } = await fixture();
		const opened = await client.open(scope);
		expect(opened.role).toBe("build");
		expect(await verifyWorkspaceAppSession(key, opened.session)).toMatchObject({
			organizationId: "org-1",
			...scope,
			revisionId,
			principal: { kind: "user", id: "user-1" },
			config: { version: 1, settings: { tags: ["Relevant"] } },
			grants: [{ slot: "sheet", operations: ["outputs.read"] }],
		});
	});
	it("forwards only stored code and the validated invocation over the runtime binding", async () => {
		const { router, env, fetch, db } = await fixture();
		const client = createRouterClient(router, {
			context: userContext({ env, sub: "user-2" }),
		});
		const { session } = await client.open(scope);
		expect(
			await client.call({ ...scope, session, method: "count", args: [] }),
		).toEqual({ result: { count: 1 } });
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
	});
	it("lists and deletes server.js storage only for a signed-in builder, and audits the delete", async () => {
		const { router, env, client, fetch, db } = await fixture();
		const sent: Array<Record<string, unknown>> = [];
		fetch.mockImplementation(async (request: Request) => {
			expect(new URL(request.url).pathname).toBe(
				"/__internal/workspace-app/storage",
			);
			const body = (await request.json()) as Record<string, unknown>;
			sent.push(body);
			return Response.json(
				body.operation === "list"
					? { items: [{ key: "n", value: 1, size: 1 }], nextAfter: null }
					: { deleted: true },
			);
		});
		for (const context of [
			userContext({ env, sub: "user-2" }),
			apiKeyContext({ env, scopes: ["apps:read", "apps:write"] }),
		]) {
			const refused = createRouterClient(router, { context });
			await expect(refused.listStorage(scope)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				refused.deleteStorage({ ...scope, key: "n" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(sent).toEqual([]);
		expect(await client.listStorage({ ...scope, prefix: "n" })).toEqual({
			items: [{ key: "n", value: 1, size: 1 }],
			nextAfter: null,
		});
		expect(sent[0]).toMatchObject({
			operation: "list",
			prefix: "n",
			limit: 50,
		});
		expect(sent[0]).not.toHaveProperty("files");
		expect(
			await verifyWorkspaceAppSession(key, sent[0]!.session as string),
		).toMatchObject({
			role: "build",
			revisionId,
			principal: { kind: "user", id: "user-1" },
		});
		expect(await client.deleteStorage({ ...scope, key: "n" })).toEqual({
			deleted: true,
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
	it("records a failed use-role call without claiming a successful write", async () => {
		const { router, env, db, fetch } = await fixture();
		const reader = createRouterClient(router, {
			context: userContext({ env, sub: "user-2" }),
		});
		const { session } = await reader.open(scope);
		fetch.mockResolvedValueOnce(new Response("Unavailable", { status: 503 }));
		await expect(
			reader.call({ ...scope, session, method: "rate", args: [] }),
		).rejects.toMatchObject({ code: "BAD_GATEWAY" });
		const [receipt] = await db.select().from(osGadgetExecutions);
		expect(receipt).toMatchObject({
			status: "failed",
			revisionId,
			createdById: "user-2",
			output: null,
		});
		expect(JSON.parse(receipt!.policyDecision)).toMatchObject({
			allowed: true,
			role: "use",
		});
	});
	it("rejects a stale pinned revision before dispatch or creating a receipt", async () => {
		const { client, db, fetch } = await fixture();
		const { session } = await client.open(scope);
		await db
			.update(osGadgets)
			.set({ currentRevisionId: previewId })
			.where(eq(osGadgets.id, gadgetId));
		await expect(
			client.call({ ...scope, session, method: "rate", args: [] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetch).not.toHaveBeenCalled();
		expect(await db.select().from(osGadgetExecutions)).toEqual([]);
	});
	it("rejects another tenant, workspace, caller and a tampered session before dispatch", async () => {
		const { client, router, env, fetch } = await fixture();
		const { session } = await client.open(scope);
		const otherTenant = createRouterClient(router, {
			context: userContext({
				env,
				organizationId: "org-2",
				sub: "stranger",
				permissions: ["os:read"],
			}),
		});
		await expect(otherTenant.open(scope)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const otherCaller = createRouterClient(router, {
			context: userContext({ env, sub: "user-2", permissions: ["os:read"] }),
		});
		await expect(
			otherCaller.call({ ...scope, session, method: "count", args: [] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client.call({
				...scope,
				workspaceId: previewId,
				session,
				method: "count",
				args: [],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			client.call({
				...scope,
				session: session + "bad",
				method: "count",
				args: [],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetch).not.toHaveBeenCalled();
	});
	it("denies preview to use-only callers and machine read scopes", async () => {
		const { router, env } = await fixture();
		const reader = createRouterClient(router, {
			context: userContext({
				env,
				sub: "user-2",
				permissions: ["os:read", "os:author"],
			}),
		});
		expect((await reader.open(scope)).role).toBe("use");
		await expect(
			reader.preview({ ...scope, revisionId, previewId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const machine = createRouterClient(router, {
			context: apiKeyContext({ env, scopes: ["apps:read"] }),
		});
		expect((await machine.open(scope)).role).toBe("use");
		await expect(
			machine.preview({ ...scope, revisionId, previewId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("pins a build preview to a separate facet identity", async () => {
		const { client } = await fixture();
		const { session } = await client.preview({
			...scope,
			revisionId,
			previewId,
		});
		expect(await verifyWorkspaceAppSession(key, session)).toMatchObject({
			previewId,
			revisionId,
		});
	});
	it("rechecks a build session against the caller's current role", async () => {
		const { client, db } = await fixture();
		const { session } = await client.open(scope);
		await db
			.update(organizationMembers)
			.set({ role: "viewer" })
			.where(eq(organizationMembers.id, "member-1"));
		await expect(
			client.call({ ...scope, session, method: "count", args: [] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("keeps capability and trace writes behind the service boundary", async () => {
		const { client } = await fixture();
		const { session } = await client.open(scope);
		await expect(
			client.capability({
				session,
				operation: "outputs.read",
				slot: "sheet",
				args: null,
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			client.recordTail({
				...scope,
				organizationId: "org-1",
				tailId: crypto.randomUUID(),
				revisionId,
				events: [],
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
	it("allows a use app to read its granted Output but denies writes and other slots", async () => {
		const { db, router, env } = await fixture();
		const reader = createRouterClient(router, {
			context: userContext({ env, sub: "user-2" }),
		});
		const { session } = await reader.open(scope);
		const internal = createRouterClient(router, {
			context: userContext({ env, headers: { "X-Service-Binding": "true" } }),
		});
		const outputId = "55555555-5555-4555-8555-555555555555";
		const outputRevisionId = "66666666-6666-4666-8666-666666666666";
		await createOsOutput(
			db,
			{
				id: outputId,
				organizationId: "org-1",
				workspaceId,
				kind: "document",
				title: "Granted document",
				currentRevisionId: outputRevisionId,
				createdByKind: "user",
				createdById: "user-1",
			},
			{
				id: outputRevisionId,
				organizationId: "org-1",
				outputId,
				revision: 1,
				content: JSON.stringify({
					kind: "document",
					blocks: [{ type: "paragraph", text: "Granted content" }],
				}),
				accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
				createdByKind: "user",
				createdById: "user-1",
			},
		);
		await db.insert(osWorkspaceResources).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			slot: "sheet",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "output",
			providerResourceId: outputId,
			name: "Document",
			createdByKind: "user",
			createdById: "user-1",
		});
		expect(
			await internal.capability({
				session,
				operation: "outputs.read",
				slot: "sheet",
				args: null,
			}),
		).toMatchObject({
			output: { id: outputId },
			revision: { content: { kind: "document" } },
		});
		// A call's signed access check stands in for repeating it, but only for
		// the session it was minted for and the revision it checked.
		const { sessionId } = await verifyWorkspaceAppSession(key, session);
		const read = (callGrant: string) =>
			internal.capability({
				session,
				callGrant,
				operation: "outputs.read",
				slot: "sheet",
				args: null,
			});
		expect(
			await read(
				await mintAppCallGrant(key, { sessionId, role: "use", revisionId }),
			),
		).toMatchObject({ output: { id: outputId } });
		expect(
			await read(
				await mintAppCallGrant(key, {
					sessionId: "another-session",
					role: "build",
					revisionId,
				}),
			),
		).toMatchObject({ output: { id: outputId } });
		await expect(
			read(
				await mintAppCallGrant(key, {
					sessionId,
					role: "use",
					revisionId: crypto.randomUUID(),
				}),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			internal.capability({
				session,
				operation: "outputs.write",
				slot: "sheet",
				args: null,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			internal.capability({
				session,
				operation: "outputs.read",
				slot: "ungranted",
				args: null,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("rechecks connection slots and current grants before the provider adapter", async () => {
		const { client, db, router, env } = await fixture();
		const manifest = {
			entry: "tedix:runtime/v1",
			capabilities: [],
			resourceGrants: [{ slot: "calendar", operations: ["connections.call"] }],
		};
		await db
			.update(osGadgetRevisions)
			.set({ manifest: JSON.stringify(manifest) })
			.where(eq(osGadgetRevisions.id, revisionId));
		const { session } = await client.open(scope);
		const internal = createRouterClient(router, {
			context: userContext({ env, headers: { "X-Service-Binding": "true" } }),
		});
		const request = {
			session,
			operation: "connections.call" as const,
			slot: "calendar",
			args: null,
		};
		await expect(internal.capability(request)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			internal.capability({ ...request, slot: "another-slot" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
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
		await db
			.update(osGadgets)
			.set({ currentRevisionId: "00000000-0000-4000-8000-0000000000f2" })
			.where(eq(osGadgets.id, gadgetId));
		await expect(internal.capability(request)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("refuses expired runtime sessions before dispatch", async () => {
		const { client, fetch } = await fixture();
		let session: string;
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(Date.now() - 301_000);
			session = (await client.open(scope)).session;
		} finally {
			vi.useRealTimers();
		}
		await expect(
			client.call({ ...scope, session, method: "count", args: [] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetch).not.toHaveBeenCalled();
	});
	it("links app traces to the exact call and rejects foreign or non-call receipts", async () => {
		const { db, router, env, client } = await fixture();
		const { session } = await client.open(scope);
		await client.call({ ...scope, session, method: "count", args: [] });
		const [call] = await db.select().from(osGadgetExecutions);
		const internal = createRouterClient(router, {
			context: userContext({ env, headers: { "X-Service-Binding": "true" } }),
		});
		const trace = {
			...scope,
			organizationId: "org-1",
			revisionId,
			tailId: crypto.randomUUID(),
			callId: call!.id,
			events: [{ outcome: "ok", logs: [{ level: "info", message: "hello" }] }],
		};
		expect(await internal.recordTail(trace)).toEqual({ recorded: true });
		expect(await internal.recordTail(trace)).toEqual({ recorded: true });
		const rows = await db.select().from(osGadgetExecutions);
		expect(
			JSON.parse(rows.find((row) => row.id === trace.tailId)!.output!),
		).toEqual({ callId: call!.id, events: trace.events });
		await expect(
			internal.recordTail({
				...trace,
				tailId: crypto.randomUUID(),
				callId: trace.tailId,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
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
			await expect(
				internal.recordTail({ ...trace, tailId: crypto.randomUUID() }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await db
				.update(osGadgetExecutions)
				.set({ organizationId: "org-1", workspaceId, gadgetId, revisionId })
				.where(eq(osGadgetExecutions.id, call!.id));
		}
	});
	it("records app trace failures in the existing gadget ledger", async () => {
		const { db, router, env } = await fixture();
		const internal = createRouterClient(router, {
			context: userContext({ env, headers: { "X-Service-Binding": "true" } }),
		});
		const trace = {
			...scope,
			organizationId: "org-1",
			tailId: crypto.randomUUID(),
			revisionId,
			events: [{ outcome: "exception" }],
		};
		expect(await internal.recordTail(trace)).toEqual({ recorded: true });
		expect(await internal.recordTail(trace)).toEqual({ recorded: true });
		const rows = await db.select().from(osGadgetExecutions);
		expect(rows).toMatchObject([
			{ gadgetId, revisionId, status: "failed", createdByKind: "service" },
		]);
	});
	it("saves one capped receipt per browser error and flags the revision failing", async () => {
		const { db, router, env } = await fixture();
		const reader = createRouterClient(router, {
			context: {
				...userContext({ env, sub: "user-2" }),
				rateLimiter: { limit: async () => ({ success: true }) },
			} as ReturnType<typeof userContext>,
		});
		const { session } = await reader.open(scope);
		const report = (
			errors: { kind: "error" | "console"; message: string; line?: number }[],
		) => reader.reportClientErrors({ ...scope, session, errors });
		expect(await reader.clientErrorStatus(scope)).toMatchObject({
			failingSinceRevision: null,
		});
		await report([
			{ kind: "error", message: "boom for viewer@example.com", line: 7 },
			{ kind: "error", message: "boom again", line: 7 },
		]);
		await report([{ kind: "error", message: "boom", line: 7 }]);
		const receipts = () =>
			db
				.select()
				.from(osGadgetExecutions)
				.then((rows) =>
					rows.filter((row) => row.createdById === "workspace-app-client"),
				);
		const [receipt, ...rest] = await receipts();
		expect(rest).toEqual([]);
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
	});
	it("rate limits browser error reports and refuses a bad session", async () => {
		const { router, env } = await fixture();
		const base = userContext({ env, sub: "user-2" });
		const limited = createRouterClient(router, {
			context: {
				...base,
				rateLimiter: { limit: async () => ({ success: false }) },
			} as typeof base,
		});
		const { session } = await limited.open(scope);
		await expect(
			limited.reportClientErrors({
				...scope,
				session,
				errors: [{ kind: "error", message: "x" }],
			}),
		).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
		await expect(
			limited.reportClientErrors({
				...scope,
				session: "not-a-session",
				errors: [{ kind: "error", message: "x" }],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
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
	type Fixture = Awaited<ReturnType<typeof fixture>>;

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
				revision: 1,
				client: "",
				settings: { tags: ["Relevant"] },
				grants: [{ slot: "sheet", operations: ["outputs.read"] }],
			});
			expect(Object.keys(opened).sort()).toEqual(
				[
					"client",
					"expiresAt",
					"grants",
					"revision",
					"revisionId",
					"role",
					"session",
					"settings",
				].sort(),
			);
			expect(JSON.stringify(opened)).not.toContain("server.js");
			expect(
				await outside.readOutput({
					...scope,
					session: opened.session,
					slot: "sheet",
				}),
			).toEqual(canonicalizeOutputContent(document));
			expect(
				await outside.call({
					...scope,
					session: opened.session,
					method: "count",
					args: [],
				}),
			).toEqual({ result: { count: 1 } });
			await expect(
				outside.readOutput({
					...scope,
					session: opened.session,
					slot: "ungranted",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				f.client.readOutput({
					...scope,
					session: opened.session,
					slot: "sheet",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				outside.readOutput({
					...scope,
					session: `${opened.session}x`,
					slot: "sheet",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await f.db.delete(osWorkspaceAccessEdges);
			await expect(outside.client(scope)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				outside.readOutput({
					...scope,
					session: opened.session,
					slot: "sheet",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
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
			if (accessEnvelope && accessEnvelope !== "invalid")
				OsDerivedAccessEnvelopeSchema.parse(JSON.parse(accessEnvelope));
			const f = await fixture();
			await seedOutput(f.db);
			const outside = await collaborator(f);
			const { session } = await outside.client(scope);
			await outputDb(f.db)
				.update(osOutputRevisions)
				.set({ accessEnvelope })
				.where(eq(osOutputRevisions.id, outputRevisionId));
			await expect(
				outside.readOutput({ ...scope, session, slot: "sheet" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				internalClient(f).capability(read(session)),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	it("rechecks grants, role, revision, expiry and workspace binding on browser Output reads", async () => {
		const f = await fixture();
		await seedOutput(f.db, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
		const outside = await collaborator(f, "build");
		const { session } = await outside.client(scope);
		await expect(
			outside.readOutput({ ...scope, session, slot: "sheet" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await outputDb(f.db)
			.update(osOutputs)
			.set({ workspaceId })
			.where(eq(osOutputs.id, outputId));
		await f.db
			.update(workspaceOutputIndex)
			.set({ workspaceId })
			.where(eq(workspaceOutputIndex.outputId, outputId));
		await f.db.update(osWorkspaceAccessEdges).set({ role: "use" });
		await expect(
			outside.readOutput({ ...scope, session, slot: "sheet" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const current = await outside.client(scope);
		await f.db
			.update(osGadgetRevisions)
			.set({
				manifest: JSON.stringify({
					entry: "tedix:runtime/v1",
					capabilities: [],
					resourceGrants: [],
				}),
			})
			.where(eq(osGadgetRevisions.id, revisionId));
		await expect(
			outside.readOutput({ ...scope, session: current.session, slot: "sheet" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await f.db
			.update(osGadgets)
			.set({ currentRevisionId: otherGadgetId })
			.where(eq(osGadgets.id, gadgetId));
		await expect(
			outside.readOutput({ ...scope, session: current.session, slot: "sheet" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await f.db
			.update(osGadgets)
			.set({ currentRevisionId: revisionId })
			.where(eq(osGadgets.id, gadgetId));
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(Date.now() + 301_000);
			await expect(
				outside.readOutput({
					...scope,
					session: current.session,
					slot: "sheet",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		} finally {
			vi.useRealTimers();
		}
	});

	async function grantAll(db: Fixture["db"]) {
		await db
			.update(osGadgetRevisions)
			.set({
				manifest: JSON.stringify({
					entry: "tedix:runtime/v1",
					capabilities: [],
					config: { version: 1 },
					resourceGrants: [
						{ slot: "sheet", operations: ["outputs.read", "outputs.write"] },
					],
				}),
			})
			.where(eq(osGadgetRevisions.id, revisionId));
	}

	async function seedOutput(
		db: Fixture["db"],
		outputWorkspaceId = workspaceId,
	) {
		await createOsOutput(
			db,
			{
				id: outputId,
				organizationId: "org-1",
				workspaceId: outputWorkspaceId,
				kind: "document",
				title: "Granted document",
				currentRevisionId: outputRevisionId,
				createdByKind: "user",
				createdById: "user-1",
			},
			{
				id: outputRevisionId,
				organizationId: "org-1",
				outputId,
				revision: 1,
				content: JSON.stringify(document),
				accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
				createdByKind: "user",
				createdById: "user-1",
			},
		);
		await db.insert(osWorkspaceResources).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			slot: "sheet",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "output",
			providerResourceId: outputId,
			name: "Document",
			createdByKind: "user",
			createdById: "user-1",
		});
	}

	function internalClient(f: Fixture) {
		return createRouterClient(f.router, {
			context: userContext({
				env: f.env,
				headers: { "X-Service-Binding": "true" },
			}),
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

	it.each(["outputs.write", "outputs.patch"] as const)(
		"refuses half characters in signed-in editor %s without a revision",
		async (operation) => {
			const f = await fixture();
			await grantAll(f.db);
			if (operation === "outputs.patch") {
				const [row] = await f.db
					.select()
					.from(osGadgetRevisions)
					.where(eq(osGadgetRevisions.id, revisionId));
				const manifest = JSON.parse(row!.manifest);
				manifest.resourceGrants[0].operations.push("outputs.patch");
				await f.db
					.update(osGadgetRevisions)
					.set({ manifest: JSON.stringify(manifest) })
					.where(eq(osGadgetRevisions.id, revisionId));
			}
			await seedOutput(f.db);
			const { session } = await f.client.open(scope);
			const internal = internalClient(f);
			for (const half of ["\uD800", "\uDC00"]) {
				const args =
					operation === "outputs.write"
						? {
								content: {
									kind: "document",
									blocks: [{ type: "paragraph", text: half }],
								},
								expectedRevision: 1,
							}
						: {
								kind: "document",
								expectedRevision: 1,
								ops: [
									{
										op: "replace",
										index: 0,
										block: { type: "paragraph", text: half },
									},
								],
							};
				await expect(
					internal.capability({ session, operation, slot: "sheet", args }),
				).rejects.toMatchObject({
					code: "BAD_REQUEST",
					message: expect.stringContaining(
						`${operation === "outputs.write" ? "content.blocks[0].text" : "ops[0].block.text"} holds half of a character`,
					),
				});
			}
			expect(await internal.capability(read(session))).toMatchObject({
				revision: { id: outputRevisionId, revision: 1, content: document },
			});
			expect(
				await outputDb(f.db)
					.select()
					.from(osOutputRevisions)
					.where(eq(osOutputRevisions.outputId, outputId)),
			).toHaveLength(1);
		},
	);

	it("recomputes access on every call and capability after a member leaves", async () => {
		const f = await fixture();
		await seedOutput(f.db);
		const reader = createRouterClient(f.router, {
			context: userContext({ env: f.env, sub: "user-2" }),
		});
		const { session } = await reader.open(scope);
		const internal = internalClient(f);
		expect(await internal.capability(read(session))).toMatchObject({
			output: { id: outputId },
		});
		await f.db
			.update(organizationMembers)
			.set({ status: "deactivated" })
			.where(eq(organizationMembers.id, "member-2"));
		await expect(
			reader.call({ ...scope, session, method: "count", args: [] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(internal.capability(read(session))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it("drops writes from a build session the moment its holder is downgraded", async () => {
		const f = await fixture();
		await grantAll(f.db);
		await seedOutput(f.db);
		const { session } = await f.client.open(scope);
		const internal = internalClient(f);
		expect(await internal.capability(write(session))).toMatchObject({
			ok: true,
		});
		await f.db
			.update(organizationMembers)
			.set({ role: "viewer" })
			.where(eq(organizationMembers.id, "member-1"));
		await expect(internal.capability(write(session, 2))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const revisions = await outputDb(f.db)
			.select()
			.from(osOutputRevisions)
			.where(eq(osOutputRevisions.outputId, outputId));
		expect(revisions).toHaveLength(2);
	});

	it("never grants a use session a write, a skill run or a connection call", async () => {
		const f = await fixture();
		await grantAll(f.db);
		await seedOutput(f.db);
		const reader = createRouterClient(f.router, {
			context: userContext({ env: f.env, sub: "user-2" }),
		});
		const { session, role } = await reader.open(scope);
		expect(role).toBe("use");
		const internal = internalClient(f);
		await expect(internal.capability(write(session))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		for (const operation of ["skills.run", "connections.call"] as const)
			await expect(
				internal.capability({ ...read(session), operation }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("keeps preview sessions read-only even for a builder with a write grant", async () => {
		const f = await fixture();
		await grantAll(f.db);
		await seedOutput(f.db);
		const { session } = await f.client.preview({
			...scope,
			revisionId,
			previewId,
		});
		const internal = internalClient(f);
		expect(await internal.capability(read(session))).toMatchObject({
			output: { id: outputId },
		});
		await expect(internal.capability(write(session))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("patches a granted Output in place so blocks the app never rendered survive", async () => {
		const f = await fixture();
		await f.db
			.update(osGadgetRevisions)
			.set({
				manifest: JSON.stringify({
					entry: "tedix:runtime/v1",
					capabilities: [],
					config: { version: 1 },
					resourceGrants: [
						{ slot: "sheet", operations: ["outputs.read", "outputs.patch"] },
					],
				}),
			})
			.where(eq(osGadgetRevisions.id, revisionId));
		await seedOutput(f.db);
		const quote = { type: "quote", text: "Written by another editor" };
		await outputDb(f.db)
			.update(osOutputRevisions)
			.set({
				...(await storeOutputRevisionBody(
					workerEnv.R2_BUCKET,
					"org-1",
					JSON.stringify({
						...document,
						blocks: [...document.blocks, quote],
					}),
				)),
			})
			.where(eq(osOutputRevisions.id, outputRevisionId));
		const { session } = await f.client.open(scope);
		const internal = internalClient(f);
		const patch = (expectedRevision: number) => ({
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
				expectedRevision,
			},
		});
		expect(await internal.capability(patch(1))).toMatchObject({
			revision: { revision: 2 },
		});
		const latest = await outputDb(f.db)
			.select()
			.from(osOutputRevisions)
			.where(eq(osOutputRevisions.revision, 2));
		// The body is in R2; the D1 row keeps only the pointer.
		expect(latest[0]!.content).toBe("");
		expect(
			JSON.parse((await hydrateOutputRevision(latest[0]!)).content).blocks,
		).toEqual([{ type: "paragraph", text: "Edited by the app" }, quote]);
		// A stale read cannot land, and a patch grant is not a whole-body write.
		await expect(internal.capability(patch(1))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(internal.capability(write(session, 2))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			internal.capability({
				...patch(2),
				args: {
					kind: "sheet",
					startRow: 0,
					startColumn: 0,
					cells: [["x"]],
					expectedRevision: 2,
				},
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("returns committed sheet saves immediately and surfaces stale row conflicts distinctly", async () => {
		const f = await fixture();
		await grantAll(f.db);
		const sheet = {
			kind: "sheet" as const,
			columns: ["Review ID", "Feedback"],
			rows: [["r-1", "Original"]],
		};
		await createOsOutput(
			f.db,
			{
				id: outputId,
				organizationId: "org-1",
				workspaceId,
				kind: "sheet",
				title: "Tracker",
				currentRevisionId: outputRevisionId,
				createdByKind: "user",
				createdById: "user-1",
			},
			{
				id: outputRevisionId,
				organizationId: "org-1",
				outputId,
				revision: 1,
				content: JSON.stringify(sheet),
				accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
				createdByKind: "user",
				createdById: "user-1",
			},
		);
		await f.db.insert(osWorkspaceResources).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			slot: "sheet",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "output",
			providerResourceId: outputId,
			name: "Tracker",
			createdByKind: "user",
			createdById: "user-1",
		});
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
			organizationId: "org-1",
			workspaceId,
			name: "Other",
			currentRevisionId: revisionId,
			createdByKind: "user",
			createdById: "user-1",
		});
		const { session } = await f.client.open(scope);
		await expect(
			f.client.call({
				workspaceId,
				gadgetId: otherGadgetId,
				session,
				method: "count",
				args: [],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it("refuses sessions it did not sign, at the call and at the capability", async () => {
		const f = await fixture();
		await seedOutput(f.db);
		const { session } = await f.client.open(scope);
		const {
			expiresAt: _expiresAt,
			sessionId: _sessionId,
			...claims
		} = await verifyWorkspaceAppSession(key, session);
		const forged = (
			await mintWorkspaceAppSession("fictional-forged-key", {
				...claims,
				role: "owner",
			})
		).token;
		await expect(
			f.client.call({ ...scope, session: forged, method: "count", args: [] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(internalClient(f).capability(read(forged))).rejects.toThrow();
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it("gives machine sessions no resource capability", async () => {
		const f = await fixture();
		await seedOutput(f.db);
		const machine = createRouterClient(f.router, {
			context: apiKeyContext({ env: f.env, scopes: ["apps:read"] }),
		});
		const { session } = await machine.open(scope);
		await expect(
			internalClient(f).capability(read(session)),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("refuses a trace that names another tenant or workspace for an app", async () => {
		const f = await fixture();
		const internal = internalClient(f);
		const trace = {
			...scope,
			organizationId: "org-1",
			tailId: crypto.randomUUID(),
			revisionId,
			events: [],
		};
		await expect(
			internal.recordTail({ ...trace, organizationId: "org-2" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			internal.recordTail({ ...trace, workspaceId: previewId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await f.db.select().from(osGadgetExecutions)).toEqual([]);
	});

	it("refuses a slot bound to an Output of another workspace", async () => {
		const f = await fixture();
		await seedOutput(f.db, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
		const { session } = await f.client.open(scope);
		await expect(
			internalClient(f).capability(read(session)),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("app chat drafts", () => {
	async function chatFixture() {
		const f = await fixture();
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
		const input = {
			...scope,
			conversationId: "chat-1",
			expectedRevisionId: revisionId,
			edits: [
				{
					path: "server.js",
					before: "export class App {}",
					after: "export class App { count() { return 2; } }",
				},
			],
		};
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
			await expect(caller.accept(decision)).rejects.toMatchObject({
				code: kind === "tedi" ? "NOT_FOUND" : "FORBIDDEN",
			});
			if (kind === "tedi") {
				await f.db
					.update(organizationMembers)
					.set({ role: "member" })
					.where(eq(organizationMembers.id, "member-2"));
			}
			const accepted = await (
				kind === "tedi" ? caller : f.collaboration
			).accept(decision);
			if (kind === "tedi") {
				await f.db
					.update(organizationMembers)
					.set({ role: "viewer" })
					.where(eq(organizationMembers.id, "member-2"));
			}
			await expect(
				caller.merge({
					...decision,
					expectedSequence: accepted.proposal.sequence,
				}),
			).rejects.toMatchObject({
				code: kind === "tedi" ? "NOT_FOUND" : "FORBIDDEN",
			});
			expect(
				(await f.collaboration.get({ proposalId: proposal.id })).proposal
					.status,
			).toBe("accepted");
			expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
			if (kind === "tedi") {
				await f.db
					.update(organizationMembers)
					.set({ role: "member" })
					.where(eq(organizationMembers.id, "member-2"));
				const merged = await caller.merge({
					...decision,
					expectedSequence: accepted.proposal.sequence,
				});
				expect(merged.proposal.status).toBe("merged");
			}
		},
	);
	it("accumulates exact replacements in one chat draft and accepts one validated revision", async () => {
		const f = await chatFixture();
		const first = await f.client.proposeEdit(f.input);
		const second = await f.client.proposeEdit({
			...f.input,
			proposalId: first.proposal.id,
			expectedSequence: first.proposal.sequence,
			edits: [{ path: "server.js", before: "return 2", after: "return 3" }],
		});
		expect(second.proposal.id).toBe(first.proposal.id);
		expect(second.proposal.sequence).toBe(1);
		await expect(
			f.client.proposeEdit({
				...f.input,
				proposalId: first.proposal.id,
				expectedSequence: 0,
				edits: [{ path: "server.js", before: "return 3", after: "return 9" }],
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const own = await f.collaboration.list({
			workspaceId,
			sourceKind: "chat",
			sourceId: "chat-1",
			limit: 10,
		});
		expect(own.items.map((item) => item.id)).toEqual([first.proposal.id]);
		const other = await f.collaboration.list({
			workspaceId,
			sourceKind: "chat",
			sourceId: "another-chat",
			limit: 10,
		});
		expect(other.items).toEqual([]);
		expect(await f.db.select().from(osCollaborationProposals)).toHaveLength(1);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
		await expect(
			f.client.proposeEdit({
				...f.input,
				proposalId: second.proposal.id,
				expectedSequence: second.proposal.sequence,
				edits: [
					{
						path: "server.js",
						before: "return 3",
						after: "return ; } } broken(",
					},
				],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const current = await f.collaboration.get({
			proposalId: first.proposal.id,
		});
		expect(current.proposal.sequence).toBe(1);
		const accepted = await f.client.acceptEdit({
			...scope,
			proposalId: first.proposal.id,
			expectedSequence: 1,
			rationale: "Reviewed changes",
		});
		expect(accepted.revision.revision).toBe(2);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(2);
		const code = await getOsGadgetCode(f.db, {
			organizationId: "org-1",
			revisionId: accepted.revision.id,
		});
		expect(JSON.parse(code!.files)["server.js"]).toContain("return 3");
		await f.client.acceptEdit({
			...scope,
			proposalId: first.proposal.id,
			expectedSequence: 1,
			rationale: "Retry after lost response",
		});
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(2);
	});
	it("refuses a stale whole-file write against a newer pending sequence", async () => {
		const f = await chatFixture();
		const first = await f.client.proposeEdit(f.input);
		await f.client.proposeEdit({
			...f.input,
			proposalId: first.proposal.id,
			expectedSequence: 0,
			edits: [{ path: "server.js", before: "return 2", after: "return 3" }],
		});
		await expect(
			proposeOsAppFileEdits(
				f.db,
				{
					organizationId: "org-1",
					workspaceId,
					gadgetId,
					sourceKind: "chat",
					sourceId: "chat-1",
					baseRevisionId: revisionId,
					baseRevision: 1,
					proposalId: first.proposal.id,
					expectedSequence: 0,
					content: OsAppDraftContentSchema.parse(first.proposal.content),
					edits: [{ path: "server.js", after: f.input.edits[0]!.after }],
					createdByKind: "user",
					createdById: "user-1",
				},
				async () => {},
			),
		).rejects.toThrow("App draft changed");
		const current = await f.collaboration.get({
			proposalId: first.proposal.id,
		});
		expect(current.proposal.sequence).toBe(1);
		expect(
			OsAppDraftContentSchema.parse(current.proposal.content).files[
				"server.js"
			],
		).toContain("return 3");
	});
	it("undo restores the complete prior file set after an accepted addition", async () => {
		const f = await chatFixture();
		const original = await getOsGadgetCode(f.db, {
			organizationId: "org-1",
			revisionId,
		});
		const [base] = await f.db.select().from(osGadgetRevisions);
		const files = JSON.parse(original!.files);
		const draft = await f.client.saveDraft({
			...scope,
			expectedRevisionId: revisionId,
			content: {
				manifest: JSON.parse(base!.manifest),
				files: { ...files, "notes.txt": "Added in draft" },
			},
		});
		const accepted = await f.client.acceptEdit({
			...scope,
			proposalId: draft.proposal.id,
			expectedSequence: 0,
			rationale: "Review added file",
		});
		const restored = await f.client.restoreRevision({
			...scope,
			revisionId,
			expectedRevisionId: accepted.revision.id,
		});
		const saved = await getOsGadgetCode(f.db, {
			organizationId: "org-1",
			revisionId: restored.revision.id,
		});
		expect(JSON.parse(saved!.files)).toEqual(files);
		expect(restored.revision.revision).toBe(3);
	});

	it("fences simultaneous first edits instead of creating two pending drafts", async () => {
		const f = await chatFixture();
		const results = await Promise.allSettled([
			f.client.proposeEdit(f.input),
			f.client.proposeEdit(f.input),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
		expect(await f.db.select().from(osCollaborationProposals)).toHaveLength(1);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
	});

	it("never emits owner interaction triggers from a draft preview", async () => {
		const f = await chatFixture();
		const { proposal } = await f.client.proposeEdit(f.input);
		const content = proposal.content as {
			manifest: { config?: Record<string, unknown> };
			files: Record<string, string>;
		};
		await f.db
			.update(osCollaborationProposals)
			.set({
				content: JSON.stringify({
					...content,
					manifest: {
						...content.manifest,
						config: {
							...content.manifest.config,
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
					},
				}),
			})
			.where(eq(osCollaborationProposals.id, proposal.id));
		const { session } = await f.client.draft({
			...scope,
			proposalId: proposal.id,
		});
		await f.client.call({ ...scope, session, method: "count", args: [] });
		expect(f.fetch).toHaveBeenCalledTimes(1);
		expect(await f.db.select().from(osGadgetExecutions)).toHaveLength(1);
	});

	it("reads mainline files, proposes without changing them, and dispatches the proposal files", async () => {
		const f = await chatFixture();
		const { proposal } = await f.client.proposeEdit(f.input);
		expect(proposal).toMatchObject({
			status: "open",
			sourceKind: "chat",
			sourceId: "chat-1",
			baseRevisionId: revisionId,
		});
		expect((await f.db.select().from(osGadgetCodeBlobs))[0]!.files).toContain(
			"export class App {}",
		);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
		const { session } = await f.client.draft({
			...scope,
			proposalId: proposal.id,
		});
		expect(await verifyWorkspaceAppSession(key, session)).toMatchObject({
			previewId: proposal.id,
			proposalId: proposal.id,
		});
		await f.client.call({ ...scope, session, method: "count", args: [] });
		expect(await (f.fetch.mock.calls[0]![0] as Request).json()).toMatchObject({
			files: { "server.js": f.input.edits[0]!.after },
		});
		await f.db
			.update(osCollaborationProposals)
			.set({
				content: JSON.stringify({
					...(proposal.content as object),
					files: { "server.js": "changed", "client.js": "" },
				}),
			})
			.where(eq(osCollaborationProposals.id, proposal.id));
		await expect(
			f.client.call({ ...scope, session, method: "count", args: [] }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
	it("accepts into a revision with code, aborts live code, and the next open loads it", async () => {
		const f = await chatFixture();
		const old = await f.client.open(scope);
		const { proposal } = await f.client.proposeEdit(f.input);
		const { session } = await f.client.draft({
			...scope,
			proposalId: proposal.id,
		});
		const accepted = await f.collaboration.accept({
			proposalId: proposal.id,
			expectedSequence: 0,
			rationale: "Reviewed draft",
			evidenceRefs: [],
		});
		const merged = await f.collaboration.merge({
			proposalId: proposal.id,
			expectedSequence: accepted.proposal.sequence,
			rationale: "Apply draft",
			evidenceRefs: [],
		});
		expect(merged.revision.revision).toBe(2);
		expect(await (f.fetch.mock.calls[0]![0] as Request).json()).toMatchObject({
			proposalId: proposal.id,
			merged: true,
		});
		const next = await f.client.open(scope);
		expect(next.revisionId).toBe(merged.revision.id);
		await f.client.call({
			...scope,
			session: next.session,
			method: "count",
			args: [],
		});
		// The host loads the merged revision's code; the new session pins its digest.
		expect(
			await (f.fetch.mock.calls[1]![0] as Request).json(),
		).not.toHaveProperty("files");
		const signed = await verifyWorkspaceAppSession(
			f.env.SECRETS_MASTER_KEY,
			next.session,
		);
		expect(signed.revisionId).toBe(merged.revision.id);
		expect(signed.codeDigest).toBe(
			await appRuntimeCodeDigest(
				JSON.parse(
					(await getOsGadgetCode(f.db, {
						organizationId: "org-1",
						revisionId: merged.revision.id,
					}))!.files,
				),
			),
		);
		await expect(
			f.client.call({ ...scope, session, method: "count", args: [] }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			f.client.call({
				...scope,
				session: old.session,
				method: "count",
				args: [],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("rejects a draft, removes its facet, and refuses reuse", async () => {
		const f = await chatFixture();
		const { proposal } = await f.client.proposeEdit(f.input);
		const { session } = await f.client.draft({
			...scope,
			proposalId: proposal.id,
		});
		await f.collaboration.reject({
			proposalId: proposal.id,
			expectedSequence: 0,
			rationale: "Discard draft",
			evidenceRefs: [],
		});
		expect(await (f.fetch.mock.calls[0]![0] as Request).json()).toMatchObject({
			proposalId: proposal.id,
			merged: false,
		});
		await expect(
			f.client.draft({ ...scope, proposalId: proposal.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			f.client.call({ ...scope, session, method: "count", args: [] }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
	});
	it("rejects stale, ambiguous and unlinked chat edits, and use-only previews", async () => {
		const f = await chatFixture();
		await expect(
			f.client.proposeEdit({ ...f.input, conversationId: "unknown" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			f.client.proposeEdit({ ...f.input, expectedRevisionId: previewId }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			f.client.proposeEdit({
				...f.input,
				edits: [{ path: "server.js", before: "missing", after: "x" }],
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const { proposal } = await f.client.proposeEdit(f.input);
		const reader = createRouterClient(f.router, {
			context: userContext({ env: f.env, sub: "user-2" }),
		});
		await expect(
			reader.draft({ ...scope, proposalId: proposal.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(reader.proposeEdit(f.input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await f.db
			.update(osCollaborationProposals)
			.set({ workspaceId: previewId })
			.where(eq(osCollaborationProposals.id, proposal.id));
		await expect(
			f.client.draft({ ...scope, proposalId: proposal.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	it.each(["reject", "merge"] as const)(
		"retries %s cleanup without another revision",
		async (decision) => {
			const f = await chatFixture();
			const { proposal } = await f.client.proposeEdit(f.input);
			const input = {
				proposalId: proposal.id,
				expectedSequence: 0,
				rationale: "Reviewed",
				evidenceRefs: [],
			};
			if (decision === "merge") await f.collaboration.accept(input);
			f.fetch.mockResolvedValueOnce(
				new Response("Unavailable", { status: 503 }),
			);
			await expect(f.collaboration[decision](input)).rejects.toMatchObject({
				code: "BAD_GATEWAY",
			});
			const result = await f.collaboration[decision](input);
			expect(result.proposal.status).toBe(
				decision === "merge" ? "merged" : "rejected",
			);
			expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(
				decision === "merge" ? 2 : 1,
			);
			expect(f.fetch).toHaveBeenCalledTimes(2);
		},
	);
	it("invalidates a preview when only the draft manifest changes", async () => {
		const f = await chatFixture();
		const { proposal } = await f.client.proposeEdit(f.input);
		const { session } = await f.client.draft({
			...scope,
			proposalId: proposal.id,
		});
		await f.db
			.update(osCollaborationProposals)
			.set({ sequence: 1 })
			.where(eq(osCollaborationProposals.id, proposal.id));
		await expect(
			f.client.call({ ...scope, session, method: "count", args: [] }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(f.fetch).not.toHaveBeenCalled();
	});
});

describe("Code drafts and rebasing", () => {
	async function draftFixture() {
		const f = await fixture();
		const revision = await f.db
			.select()
			.from(osGadgetRevisions)
			.where(eq(osGadgetRevisions.id, revisionId));
		const content = {
			manifest: JSON.parse(revision[0].manifest),
			files: { "server.js": "export class App {}", "client.js": "draft" },
		};
		const saved = await f.client.saveDraft({
			...scope,
			expectedRevisionId: revisionId,
			content,
		});
		return { ...f, content, proposal: saved.proposal };
	}
	it("keeps a permitted source manifest.json intact when shared editing refuses its reserved path", async () => {
		const f = await draftFixture();
		const content = {
			...f.content,
			files: { ...f.content.files, "manifest.json": '{"source":true}' },
		};
		const saved = await f.client.saveDraft({
			...scope,
			expectedRevisionId: revisionId,
			proposalId: f.proposal.id,
			expectedSequence: f.proposal.sequence,
			content,
		});
		await expect(
			f.client.readDraftRoom({
				...scope,
				proposalId: saved.proposal.id,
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
	});
	it("saves builder Code edits as a proposal without advancing mainline", async () => {
		const f = await draftFixture();
		expect(f.proposal).toMatchObject({
			sourceKind: "user",
			sourceId: "user-1",
			status: "open",
			baseRevisionId: revisionId,
		});
		expect((await f.client.open(scope)).revisionId).toBe(revisionId);
		const code = await f.db
			.select()
			.from(osGadgetCode)
			.where(eq(osGadgetCode.revisionId, revisionId));
		expect(code).toHaveLength(1);
		const [blob] = await f.db.select().from(osGadgetCodeBlobs);
		expect(JSON.parse(blob!.files)["client.js"]).toBe("");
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
					const input = (await request.clone().json()) as {
						submission?: unknown;
					};
					return Response.json({
						snapshot: {
							position: { generation: 0, revision: input.submission ? 1 : 0 },
							canonical: { revision: f.proposal.sequence, revisionId },
							files: { "client.js": "shared" },
						},
						...(input.submission
							? {
									result: {
										ok: true,
										duplicate: false,
										generation: 0,
										revision: 1,
									},
								}
							: {}),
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
		const input = {
			...scope,
			proposalId: f.proposal.id,
			expectedRevisionId: revisionId,
			expectedSequence: f.proposal.sequence,
		};
		await agent.readDraftRoom(input);
		const edited = await agent.submitDraftChange({
			...input,
			submission: {
				generation: 0,
				revision: 0,
				clientId: "agent-client",
				seq: 1,
				change: [["client.js", { set: "shared" }]],
			},
		});
		expect(edited.result).toMatchObject({ ok: true, revision: 1 });
		expect(idFromName).toHaveBeenCalledWith(
			`fictional:${workspaceId}:app-draft:${gadgetId}:${f.proposal.id}:${revisionId}`,
		);
		const body = (await requests[1]!.clone().json()) as {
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
			expect(requests[1]!.headers.has(header)).toBe(false);
		expect((await f.client.open(scope)).revisionId).toBe(revisionId);
		await expect(
			agent.readDraftRoom({
				...input,
				expectedSequence: input.expectedSequence + 1,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			agent.readDraftRoom({ ...input, expectedRevisionId: previewId }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const readOnly = createRouterClient(f.router, {
			context: apiKeyContext({ env: f.env, scopes: ["apps:read"] }),
		});
		await expect(readOnly.readDraftRoom(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const useOnly = createRouterClient(f.router, {
			context: userContext({ env: f.env, sub: "user-2" }),
		});
		await expect(useOnly.readDraftRoom(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const foreign = createRouterClient(f.router, {
			context: apiKeyContext({
				env: f.env,
				organizationId: "org-2",
				scopes: ["apps:write"],
			}),
		});
		await expect(foreign.readDraftRoom(input)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await f.db
			.update(osCollaborationProposals)
			.set({ status: "merged" })
			.where(eq(osCollaborationProposals.id, f.proposal.id));
		await expect(agent.readDraftRoom(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(requests).toHaveLength(2);
	});
	it("rebases independent files and resets accepted drafts for review under sequence CAS", async () => {
		const f = await draftFixture();
		await f.db.insert(osGadgetRevisions).values({
			id: previewId,
			organizationId: "org-1",
			gadgetId,
			revision: 2,
			manifest: JSON.stringify(f.content.manifest),
			createdByKind: "user",
			createdById: "user-1",
		});
		await insertGadgetCode(f.db, {
			revisionId: previewId,
			organizationId: "org-1",
			gadgetId,
			files: JSON.stringify({
				"server.js": "export class App { count() { return 3; } }",
				"client.js": "",
			}),
			codeLength: 9,
		});
		await f.db
			.update(osGadgets)
			.set({ currentRevisionId: previewId })
			.where(eq(osGadgets.id, gadgetId));
		const merged = await f.client.mergeDraft({
			...scope,
			proposalId: f.proposal.id,
			expectedSequence: 0,
		});
		expect(merged.conflicts).toEqual([]);
		expect(merged.files).toEqual({
			"server.js": "export class App { count() { return 3; } }",
			"client.js": "draft",
		});
		await f.db
			.update(osCollaborationProposals)
			.set({ status: "accepted", decidedById: "user-1", decidedByKind: "user" })
			.where(eq(osCollaborationProposals.id, f.proposal.id));
		const saved = await f.client.saveDraft({
			...scope,
			expectedRevisionId: previewId,
			proposalId: f.proposal.id,
			expectedSequence: 0,
			content: { manifest: JSON.parse(merged.manifest), files: merged.files },
		});
		expect(saved.proposal).toMatchObject({
			id: f.proposal.id,
			sequence: 1,
			status: "open",
			baseRevisionId: previewId,
			decidedById: null,
		});
		await expect(
			f.client.saveDraft({
				...scope,
				expectedRevisionId: previewId,
				proposalId: f.proposal.id,
				expectedSequence: 0,
				content: f.content,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
	it("shows overlapping file and manifest edits, then merges the resolved revision", async () => {
		const f = await draftFixture();
		const changedManifest = {
			...f.content.manifest,
			config: { ...f.content.manifest.config, settings: { tags: ["Main"] } },
		};
		await f.db.insert(osGadgetRevisions).values({
			id: previewId,
			organizationId: "org-1",
			gadgetId,
			revision: 2,
			manifest: JSON.stringify(changedManifest),
			createdByKind: "user",
			createdById: "user-1",
		});
		await insertGadgetCode(f.db, {
			revisionId: previewId,
			organizationId: "org-1",
			gadgetId,
			files: JSON.stringify({ ...f.content.files, "client.js": "main" }),
			codeLength: 4,
		});
		await f.db
			.update(osGadgets)
			.set({ currentRevisionId: previewId })
			.where(eq(osGadgets.id, gadgetId));
		const draftManifest = {
			...f.content.manifest,
			config: { ...f.content.manifest.config, settings: { tags: ["Draft"] } },
		};
		await f.db
			.update(osCollaborationProposals)
			.set({
				content: JSON.stringify({ ...f.content, manifest: draftManifest }),
			})
			.where(eq(osCollaborationProposals.id, f.proposal.id));
		const merged = await f.client.mergeDraft({
			...scope,
			proposalId: f.proposal.id,
			expectedSequence: 0,
		});
		expect(merged.conflicts).toEqual(["client.js", "manifest.json"]);
		expect(merged.files["client.js"]).toContain("<<<<<<< Draft\ndraft");
		expect(merged.files["client.js"]).toContain("=======\nmain");
		expect(merged.manifest).toContain(">>>>>>> Mainline");
		const saved = await f.client.saveDraft({
			...scope,
			expectedRevisionId: previewId,
			proposalId: f.proposal.id,
			expectedSequence: 0,
			content: {
				manifest: changedManifest,
				files: { ...f.content.files, "client.js": "resolved" },
			},
		});
		const collaboration = createRouterClient(osCollaborationProcedures, {
			context: f.context,
		});
		const decision = {
			proposalId: f.proposal.id,
			expectedSequence: saved.proposal.sequence,
			rationale: "Reviewed conflict resolution",
			evidenceRefs: [],
		};
		await collaboration.accept(decision);
		const applied = await collaboration.merge(decision);
		expect(applied.revision.revision).toBe(3);
		expect((await f.client.open(scope)).revisionId).toBe(applied.revision.id);
	});
	it("never applies unresolved markers from a producer preview", async () => {
		const f = await draftFixture();
		await f.db
			.update(osCollaborationProposals)
			.set({
				status: "accepted",
				content: JSON.stringify({
					...f.content,
					files: {
						...f.content.files,
						"client.js":
							"<<<<<<< Draft\ndraft\n=======\nmain\n>>>>>>> Mainline",
					},
				}),
			})
			.where(eq(osCollaborationProposals.id, f.proposal.id));
		const collaboration = createRouterClient(osCollaborationProcedures, {
			context: f.context,
		});
		await expect(
			collaboration.merge({
				proposalId: f.proposal.id,
				expectedSequence: 0,
				rationale: "Apply preview",
				evidenceRefs: [],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect((await f.client.open(scope)).revisionId).toBe(revisionId);
	});
	it("rejects stale Code bases, unresolved markers and another app's proposals", async () => {
		const f = await draftFixture();
		await expect(
			f.client.saveDraft({
				...scope,
				expectedRevisionId: previewId,
				content: f.content,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			f.client.saveDraft({
				...scope,
				expectedRevisionId: revisionId,
				content: {
					...f.content,
					files: {
						...f.content.files,
						"client.js": "<<<<<<< Draft\nx\n=======\ny\n>>>>>>> Mainline",
					},
				},
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await f.db
			.update(osCollaborationProposals)
			.set({ documentId: previewId })
			.where(eq(osCollaborationProposals.id, f.proposal.id));
		await expect(
			f.client.mergeDraft({
				...scope,
				proposalId: f.proposal.id,
				expectedSequence: 0,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	it("denies viewers and machines Code writes and draft comparison", async () => {
		const f = await draftFixture();
		const viewer = createRouterClient(f.router, {
			context: userContext({
				env: f.env,
				sub: "user-2",
				permissions: ["os:read", "os:author"],
			}),
		});
		await expect(
			viewer.saveDraft({
				...scope,
				expectedRevisionId: revisionId,
				content: f.content,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			viewer.mergeDraft({
				...scope,
				proposalId: f.proposal.id,
				expectedSequence: 0,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const machine = createRouterClient(f.router, {
			context: apiKeyContext({ env: f.env }),
		});
		await expect(
			machine.saveDraft({
				...scope,
				expectedRevisionId: revisionId,
				content: f.content,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("MCP app editing", () => {
	async function agentFixture(scopes = ["apps:read", "apps:write"]) {
		const f = await fixture();
		const context = {
			...apiKeyContext({ env: f.env, scopes }),
			externalAgentPrincipalId: "agent-1",
			externalAgentSessionId: "session-1",
		};
		return { ...f, agent: createRouterClient(f.router, { context }) };
	}
	const edit = {
		...scope,
		expectedRevisionId: revisionId,
		edits: [
			{
				path: "server.js",
				before: "export class App {}",
				after: "export class App { count() { return 2; } }",
			},
		],
	};
	it("drafts with an attested agent and requires a builder to accept without rewriting history", async () => {
		const f = await agentFixture();
		const { proposal, previewUrl } = await f.agent.proposeEdit(edit);
		expect(proposal).toMatchObject({
			sourceKind: "agent_session",
			sourceId: "session-1",
			createdByKind: "external_agent",
			createdById: "agent-1",
			status: "open",
		});
		const preview = new URL(previewUrl);
		expect(preview.pathname).toBe(`/workspace/${workspaceId}`);
		expect(preview.host).toBe("fictional.os.tedix.tech");
		expect(preview.searchParams.get("view")).toBe("edit");
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
		const { session } = await f.agent.draft({
			...scope,
			proposalId: proposal.id,
		});
		expect(await verifyWorkspaceAppSession(key, session)).toMatchObject({
			proposalId: proposal.id,
			role: "build",
		});
		await f.agent.call({ ...scope, session, method: "count", args: [] });
		expect(await (f.fetch.mock.calls[0][0] as Request).json()).toMatchObject({
			files: { "server.js": edit.edits[0].after },
		});
		await expect(
			f.agent.acceptEdit({
				...scope,
				proposalId: proposal.id,
				expectedSequence: 0,
				rationale: "Preview checked",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const published = await f.client.acceptEdit({
			...scope,
			proposalId: proposal.id,
			expectedSequence: 0,
			rationale: "Preview checked",
		});
		expect(published.revision.revision).toBe(2);
		expect(
			(
				await f.client.acceptEdit({
					...scope,
					proposalId: proposal.id,
					expectedSequence: 0,
					rationale: "Retry after uncertain delivery",
				})
			).revision.id,
		).toBe(published.revision.id);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(2);
		const restored = await f.agent.restoreRevision({
			...scope,
			revisionId,
			expectedRevisionId: published.revision.id,
		});
		expect(restored.revision.revision).toBe(3);
		const stored = await getOsGadgetCode(f.db, {
			organizationId: "org-1",
			revisionId: restored.revision.id,
		});
		expect(JSON.parse(stored!.files)["server.js"]).toBe("export class App {}");
		expect(
			(await f.agent.revisions(scope)).revisions.map((r) => r.revision),
		).toEqual([3, 2, 1]);
	});
	it("refuses a broken proposal without creating it or advancing main", async () => {
		const f = await agentFixture();
		await expect(
			f.agent.proposeEdit({
				...edit,
				edits: [{ ...edit.edits[0], after: "export class App {\n broken( }" }],
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("server.js:2:"),
		});
		expect(await f.db.select().from(osCollaborationProposals)).toHaveLength(0);
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
	});
	it("keeps read-only machine sessions from authoring or gaining build capabilities", async () => {
		const f = await agentFixture(["apps:read"]);
		expect((await f.agent.open(scope)).role).toBe("use");
		await expect(f.agent.proposeEdit(edit)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			f.agent.restoreRevision({
				...scope,
				revisionId,
				expectedRevisionId: revisionId,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("rechecks write scope when a machine reuses an opened draft", async () => {
		const f = await agentFixture();
		const { proposal } = await f.agent.proposeEdit(edit);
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
		await expect(
			reduced.call({ ...scope, session, method: "count", args: [] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it("refuses stale review sequences and foreign restore ids", async () => {
		const f = await agentFixture();
		const { proposal } = await f.agent.proposeEdit(edit);
		await expect(
			f.agent.acceptEdit({
				...scope,
				proposalId: proposal.id,
				expectedSequence: 1,
				rationale: "stale",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			f.agent.restoreRevision({
				...scope,
				revisionId: previewId,
				expectedRevisionId: revisionId,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			f.agent.restoreRevision({
				...scope,
				revisionId,
				expectedRevisionId: previewId,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await f.db.select().from(osGadgetRevisions)).toHaveLength(1);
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
		const [revision] = await f.db.select().from(osGadgetRevisions);
		const content = {
			manifest: JSON.parse(revision!.manifest),
			files: { "server.js": "export class App {}", "client.js": "" },
		};
		return {
			...f,
			context,
			content,
			client: createRouterClient(f.router, { context }),
			collaboration: createRouterClient(osCollaborationProcedures, { context }),
		};
	}
	const edit = {
		...scope,
		expectedRevisionId: revisionId,
		edits: [
			{
				path: "server.js",
				before: "export class App {}",
				after: "export class App { count() { return 2; } }",
			},
		],
	};
	it("records the verified session as producer while keeping user accountability", async () => {
		const f = await ownerHostFixture();
		const input = {
			workspaceId,
			documentType: "gadget" as const,
			documentId: gadgetId,
			sourceKind: "agent_session" as const,
			sourceId: sessionId,
			content: f.content,
		};
		const { proposal } = await f.collaboration.create(input);
		expect(proposal).toMatchObject({
			sourceKind: "agent_session",
			sourceId: sessionId,
			createdByKind: "user",
			createdById: "user-1",
		});
		expect(await f.db.select().from(osCollaborationProposals)).toMatchObject([
			{ id: proposal.id, sourceAttestationVersion: 1 },
		]);
		await expect(
			f.collaboration.create({ ...input, sourceId: previewId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const saved = await f.client.saveDraft({
			...scope,
			expectedRevisionId: revisionId,
			content: f.content,
		});
		await expect(f.client.proposeEdit(edit)).rejects.toMatchObject({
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
		const proposed = await f.client.proposeEdit(edit);
		for (const draft of [saved.proposal, proposed.proposal]) {
			expect(draft).toMatchObject({
				sourceKind: "agent_session",
				sourceId: sessionId,
				createdByKind: "user",
				createdById: "user-1",
			});
		}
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
		await expect(
			client.create({
				workspaceId,
				documentType: "gadget",
				documentId: gadgetId,
				sourceKind: "agent_session",
				sourceId: sessionId,
				content: f.content,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await f.db.select().from(osCollaborationProposals)).toHaveLength(0);
	});
	it("retains the exact user, organization and active-session fences", async () => {
		const f = await ownerHostFixture();
		for (const [organizationId, userId] of [
			["org-1", "user-2"],
			["org-2", "user-1"],
		]) {
			const context = userContext({ env: f.env, organizationId, sub: userId });
			context.headers.set(OWNER_HOST_SESSION_HEADER, sessionId);
			await expect(
				bindForwardedOwnerHostSession(context, organizationId!, {
					status: "active",
					userId,
				}),
			).rejects.toMatchObject({ code: "UNAUTHORIZED" });
			expect(context.ownerHostSessionId).toBeUndefined();
		}
		await f.db
			.update(externalAgentSessions)
			.set({ status: "ended", endedAt: "2026-10-01T00:00:00.000Z" })
			.where(eq(externalAgentSessions.id, sessionId));
		const context = userContext({ env: f.env });
		context.headers.set(OWNER_HOST_SESSION_HEADER, sessionId);
		await expect(
			bindForwardedOwnerHostSession(context, "org-1", {
				status: "active",
				userId: "user-1",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(context.ownerHostSessionId).toBeUndefined();
	});
	it("does not grant a validated owner-host user the builder role", async () => {
		const f = await ownerHostFixture("user-2");
		await expect(
			f.client.saveDraft({
				...scope,
				expectedRevisionId: revisionId,
				content: f.content,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(f.client.proposeEdit(edit)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await f.db.select().from(osCollaborationProposals)).toHaveLength(0);
	});
	it("attributes room edits to the verified host session, separately from the human", async () => {
		const f = await ownerHostFixture();
		const { proposal } = await f.client.saveDraft({
			...scope,
			expectedRevisionId: revisionId,
			content: f.content,
		});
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
		const input = {
			...scope,
			expectedRevisionId: revisionId,
			edits: [
				{
					path: "server.js",
					before: "export class App {}",
					after: "export class App { loading() { return false; } }",
				},
			],
		};
		return { ...f, tedi, input };
	}

	it("opens a reviewable draft attributed to the Home chat that delegated it", async () => {
		const f = await delegated(workspaceId);
		const { proposal, previewUrl } = await f
			.tedi(childRunId)
			.proposeEdit(f.input);
		expect(proposal).toMatchObject({
			status: "open",
			sourceKind: "chat",
			sourceId: "home:os:fix-app",
			documentId: gadgetId,
		});
		expect(previewUrl).toContain("view=edit");
		const [revision] = await f.db
			.select()
			.from(osGadgets)
			.where(eq(osGadgets.id, gadgetId));
		expect(revision?.currentRevisionId).toBe(revisionId);
	});

	it("lets a plain Home chat delegate a draft for the app's own workspace", async () => {
		// A Home chat that once saved a document elsewhere stays in Home.
		const f = await delegated(previewId, "home:main");
		const { proposal } = await f.tedi(childRunId).proposeEdit(f.input);
		expect(proposal).toMatchObject({
			status: "open",
			sourceKind: "chat",
			sourceId: "home:main",
		});
	});

	it("refuses a tedi turn from another workspace or with no attested Home turn", async () => {
		const elsewhere = await delegated(previewId);
		await expect(
			elsewhere.tedi(childRunId).proposeEdit(elsewhere.input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const f = await delegated(workspaceId);
		await expect(f.tedi().proposeEdit(f.input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			f.tedi("not-a-run").proposeEdit(f.input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("workspace app live Work board reads", () => {
	const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const otherProjectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const boardItem = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
	const otherItem = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

	async function boardFixture(
		grants = [{ slot: "board", operations: ["work.read"] }],
		organizationId = "org-1",
	) {
		const f = await fixture({ resourceGrants: grants }, organizationId);
		for (const id of [projectId, otherProjectId])
			await f.db.insert(projects).values({
				id,
				orgId: organizationId,
				name: id === projectId ? "Fictional board" : "Other board",
				key: id.slice(0, 4),
				createdAt: "2026-10-01T00:00:00.000Z",
			} as never);
		for (const [id, project] of [
			[boardItem, projectId],
			[otherItem, otherProjectId],
		] as const)
			await f.db.insert(workItems).values({
				id,
				orgId: organizationId,
				projectId: project,
				title: `Item in ${project.slice(0, 4)}`,
				disposition: "accepted",
				workKind: "coding",
				admissionSpecRevision: "test",
				createdAt: "2026-10-01T00:00:00.000Z",
				updatedAt: "2026-10-01T00:00:00.000Z",
			} as never);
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
			createdByKind: "user",
			createdById: "user-1",
		});
		const internal = createRouterClient(f.router, {
			context: userContext({
				env: f.env,
				organizationId,
				headers: { "X-Service-Binding": "true" },
			}),
		});
		const reader = createRouterClient(f.router, {
			context: userContext({ env: f.env, organizationId, sub: "user-2" }),
		});
		return { ...f, internal, reader };
	}
	const request = (session: string, slot = "board", args: unknown = {}) => ({
		session,
		operation: "work.read" as const,
		slot,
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
		const result = (await f.internal.capability(read)) as {
			project: { id: string };
			rows: Array<{ id: string }>;
		};
		expect(result.project.id).toBe(projectId);
		expect(result.rows.map((row) => row.id)).toEqual([boardItem]);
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
			await expect(f.internal.capability(denied)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		machineContext.apiKey!.scopes = ["apps:read"];
		await expect(
			f.internal.capability({ ...read, callGrant: await getCallGrant() }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		machineContext.apiKey!.scopes = ["mcp:work.read"];
		await expect(machine.call(call)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		f.env.AGENT_REVIEW_PROJECT_ID = projectId;
		await expect(f.internal.capability(read)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("lets a use member read only the bound project's board and records the read", async () => {
		const f = await boardFixture();
		const { session, role } = await f.reader.open(scope);
		expect(role).toBe("use");
		const result = (await f.internal.capability(request(session))) as {
			project: { id: string };
			rows: Array<{ id: string; activeAttempt: unknown }>;
			pagination: { total: number };
		};
		expect(result.project.id).toBe(projectId);
		expect(result.rows.map((row) => row.id)).toEqual([boardItem]);
		expect(result.rows[0]).toMatchObject({
			title: `Item in ${projectId.slice(0, 4)}`,
			disposition: "accepted",
			workKind: "coding",
			activeAttempt: null,
		});
		expect(result.pagination.total).toBe(1);
		const receipts = await f.db.select().from(osGadgetExecutions);
		expect(receipts).toHaveLength(1);
		expect(JSON.parse(receipts[0]!.input!)).toMatchObject({
			kind: "connection_observation",
			slot: "board",
			resourceType: "project",
			providerResourceId: projectId,
			actingUserId: "user-2",
		});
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
		const readyItem = crypto.randomUUID();
		const runningItem = crypto.randomUUID();
		for (const id of [readyItem, runningItem])
			await f.db.insert(workItems).values({
				id,
				orgId,
				projectId,
				title: "Area task",
				disposition: "accepted",
				workKind: "coding",
				workClass: "maintenance",
				purposeExceptionExpiresAt: future,
				admissionSpecRevision: "test",
				createdAt: now,
			});
		f.sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
		await f.db.insert(workAttempts).values({
			id: crypto.randomUUID(),
			orgId,
			workItemId: runningItem,
			executorType: "tedi",
			executorId: "tedi-1",
			attemptNumber: 1,
			runtimeState: "running",
			startedAt: now,
			heartbeatAt: now,
			expiresAt: future,
		});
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

		const { session } = await f.reader.open(scope);
		const args = { view: "areaSummary", projectId };
		expect(
			await f.internal.capability(request(session, "board", args)),
		).toMatchObject({
			project: { id: projectId },
			counts: { running: 1, ready: 1, blocked: 1 },
			decisions: [{ id: decisionId, subject: "Choose the rollout date" }],
			moreWork: false,
			moreDecisions: false,
			// A quiet week: nothing finished or landed, trend is flat at zero.
			week: {
				completed: 0,
				landed: 0,
				open: 3,
				previous: { completed: 0, landed: 0 },
			},
		});
		const daysAgo = (days: number) =>
			new Date(Date.now() - days * 86_400_000).toISOString();
		for (const [completedAt, landedAt] of [
			[daysAgo(1), daysAgo(1)],
			[daysAgo(2), null],
			[daysAgo(9), daysAgo(9)],
		] as const)
			await f.db.insert(workItems).values({
				id: crypto.randomUUID(),
				orgId,
				projectId,
				title: "Finished area task",
				disposition: "completed",
				workKind: "coding",
				workClass: "maintenance",
				purposeExceptionExpiresAt: future,
				admissionSpecRevision: "test",
				createdAt: daysAgo(20),
				completedAt,
				landedAt,
			});
		expect(
			await f.internal.capability(request(session, "board", args)),
		).toMatchObject({
			week: {
				completed: 2,
				landed: 1,
				open: 3,
				previous: { completed: 1, landed: 1 },
			},
		});
		await expect(
			f.internal.capability(
				request(session, "board", { ...args, projectId: otherProjectId }),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("refuses a missing grant", async () => {
		const f = await boardFixture([
			{ slot: "board", operations: ["outputs.read"] },
		]);
		const { session } = await f.reader.open(scope);
		await expect(f.internal.capability(request(session))).rejects.toMatchObject(
			{
				code: "FORBIDDEN",
			},
		);
		await expect(
			f.internal.capability(request(session, "other")),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("requires an exact organization slot and an active owner or admin for outcome summaries", async () => {
		const f = await boardFixture();
		const args = { view: "attemptOutcomes" };
		const { session } = await f.reader.open(scope);
		await expect(
			f.internal.capability(request(session, "board", args)),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await f.db
			.update(osWorkspaceResources)
			.set({
				resourceType: "organization",
				providerResourceId: "org-1",
			})
			.where(eq(osWorkspaceResources.slot, "board"));
		await expect(
			f.internal.capability(request(session, "board", args)),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await f.db
			.update(organizationMembers)
			.set({ role: "admin" })
			.where(eq(organizationMembers.descopeUserId, "user-2"));
		const reopened = await f.reader.open(scope);
		expect(
			await f.internal.capability(request(reopened.session, "board", args)),
		).toMatchObject({ rows: [] });
		const [receipt] = await f.db.select().from(osGadgetExecutions);
		expect(JSON.parse(receipt!.input!)).toMatchObject({
			toolId: "read_work_attempt_outcomes",
			providerResourceId: "org-1",
		});
	});

	it("refuses a viewer session", async () => {
		const f = await boardFixture();
		const { session } = await f.reader.open(scope);
		const signed = await verifyWorkspaceAppSession(key, session);
		const {
			expiresAt: _expiresAt,
			sessionId: _sessionId,
			...claims
		} = signed as typeof signed & { sessionId?: string };
		const { token } = await mintWorkspaceAppSession(key, {
			...claims,
			role: "viewer",
		});
		await expect(f.internal.capability(request(token))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("refuses another project, by argument or by a foreign binding", async () => {
		const f = await boardFixture();
		const { session } = await f.reader.open(scope);
		await expect(
			f.internal.capability(
				request(session, "board", { projectId: otherProjectId }),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await f.db
			.update(projects)
			.set({ orgId: "org-other" })
			.where(eq(projects.id, projectId));
		await expect(f.internal.capability(request(session))).rejects.toMatchObject(
			{
				code: "FORBIDDEN",
			},
		);
		expect(await f.db.select().from(osGadgetExecutions)).toHaveLength(0);
	});

	it("reads epic progress only within the granted project and reports live dependencies", async () => {
		const f = await boardFixture();
		// Seed Attempt history directly; admission is outside this suite.
		f.sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
		const epicId = crypto.randomUUID();
		const earlier = crypto.randomUUID();
		const at = "2026-10-01T00:00:00.000Z";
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
			id: earlier,
			orgId: "org-1",
			projectId,
			title: "Wave 3C2",
			disposition: "accepted",
			workKind: "coding",
			admissionSpecRevision: "test",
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
		await f.db.insert(workAttempts).values({
			id: crypto.randomUUID(),
			orgId: "org-1",
			workItemId: earlier,
			executorType: "tedi",
			executorId: "tedi-1",
			attemptNumber: 1,
			startedAt: at,
			heartbeatAt: at,
		});
		await f.db.insert(workAttempts).values({
			id: crypto.randomUUID(),
			orgId: "org-1",
			workItemId: boardItem,
			executorType: "tedi",
			executorId: "tedi-1",
			attemptNumber: 1,
			startedAt: at,
			heartbeatAt: at,
			finishedAt: at,
			runtimeState: "finished",
			outcome: "landed_unverified",
			metadata: { settlement: { mode: "commit" } },
		});

		const { session } = await f.reader.open(scope);
		const args = { view: "progress", projectId, epicId };
		const result = await f.internal.capability(request(session, "board", args));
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
		await expect(
			f.internal.capability(
				request(session, "board", { ...args, projectId: otherProjectId }),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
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
			await import("@tedix/db/queries/repository-observer");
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
		await settleRecoveredRepositoryShipObservations(f.db, {
			...ship,
			surface: "os",
			green: false,
			occurredAt: "2026-12-04T10:00:00.000Z",
		});
		await settleRecoveredRepositoryShipObservations(f.db, {
			...ship,
			surface: "all",
			green: true,
			occurredAt: "2026-12-04T10:05:00.000Z",
		});

		const { session } = await f.reader.open(scope);
		const args = { view: "ship", projectId };
		expect(
			await f.internal.capability(request(session, "board", args)),
		).toMatchObject({
			project: { id: projectId },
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
		await expect(
			f.internal.capability(
				request(session, "board", { ...args, projectId: otherProjectId }),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("reads each surface's deployed commit live and reports a silent one as unknown", async () => {
		const f = await boardFixture();
		const [api, os] = ["a".repeat(40), "b".repeat(40)];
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
		});
		const osFetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (_url, init) => {
				workersRedirect(init);
				return Response.json({ sha: os });
			});
		try {
			const { session } = await f.reader.open(scope);
			expect(
				await f.internal.capability(
					request(session, "board", { view: "deployment" }),
				),
			).toMatchObject({
				surfaces: [
					{ surface: "api", sha: api },
					{
						surface: "os",
						url: "https://os.example.test/version.json",
						sha: os,
					},
					{ surface: "mcp", url: "https://mcp.example.test/health", sha: null },
				],
			});
		} finally {
			osFetch.mockRestore();
		}
	});

	it("counts fresh runner lanes, Work in flight and hourly admissions", async () => {
		const f = await boardFixture();
		const now = new Date();
		const recent = new Date(now.getTime() - 30_000).toISOString();
		const lane = (
			lane: string,
			observedAt: string,
			currentCount: number,
			kind: "service" | "task" = "service",
		) =>
			upsertDispatcherHealthReport(f.db, {
				orgId: "org-1",
				reporterId: "reporter-1",
				executor: "claude-code",
				lane,
				running: true,
				observedAt,
				reportedAt: observedAt,
				lastAdmissionAt: recent,
				machineName: "Fictional laptop",
				duty: {
					id: lane,
					kind,
					state: "running",
					observedAt,
					lastRunAt: null,
					lastExitAt: null,
					lastExitCode: null,
					lastExecutor: null,
					restartsLastHour: 0,
					retryAt: null,
					lastProblem: null,
					activity: {
						current: [],
						currentCount,
						waiting: [],
						nextCheckAt: null,
						lastCompleted: null,
					},
				},
			});
		await lane("live-lane", recent, 2);
		await lane("lead-task", recent, 0, "task");
		await lane("old-lane", "2026-10-01T00:00:00.000Z", 5);
		const hour = Math.floor(now.getTime() / 3_600_000) * 3_600_000;
		await saveRunnerThroughput(f.db, "org-1", {
			machineName: "Fictional laptop",
			sourceId: crypto.randomUUID(),
			hours: [
				{
					hour: hour - 3_600_000,
					revision: 1,
					awakeMask: "0".repeat(90),
					events: { admitted: 7, completed: 3, "run-failed": 1 },
					outcomes: {},
					workTypes: {},
					skipReasons: {},
					deferralReasons: {},
					routes: {},
				},
			],
		});
		const { session } = await f.reader.open(scope);
		expect(
			await f.internal.capability(
				request(session, "board", { view: "runners" }),
			),
		).toMatchObject({
			lanes: [
				{
					lane: "live-lane",
					machineName: "Fictional laptop",
					running: true,
					inFlight: 2,
				},
			],
			hours: [
				{
					hourStartedAt: new Date(hour - 3_600_000).toISOString(),
					admitted: 7,
					completed: 3,
					failed: 1,
				},
			],
			machinesUnread: 0,
		});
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
				organizationId: "org-1",
				workspaceId,
				gadgetId,
				sourceKind: "chat",
				sourceId: conversationId,
				baseRevisionId: revisionId,
				baseRevision: 1,
				content: {
					manifest: {
						entry: "tedix:runtime/v1",
						capabilities: [],
						config: { version: 1, settings: { tags: ["Relevant"] } },
						resourceGrants: [{ slot: "sheet", operations: ["outputs.read"] }],
					},
					files: { "server.js": "export class App {}", "client.js": "" },
				},
				edits: [
					{ path: "client.js", after: "export default () => 'Updated';" },
				],
				createdByKind: "user",
				createdById: "user-1",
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
		await expect(
			publishWorkspaceAppDraft(f.env, { ...input, conversationId: turnId }),
		).rejects.toThrow("not staged by this conversation");
		await expect(
			publishWorkspaceAppDraft(f.env, {
				...input,
				expectedSequence: proposal.sequence + 1,
			}),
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
