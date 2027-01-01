import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { env as workerEnv } from "cloudflare:workers";
import { vi } from "vite-plus/test";
import { workspaceDocumentRuntime } from "../../services/workspace-document-owner";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import { eq } from "drizzle-orm";
import { auditDeliveryOutbox } from "@tedix/db/schema-pg/tables/access";
import { skillEntries, skillRuns } from "@tedix/db/schema-pg/tables/skills";
import {
	osWorkspaceAccessEdges,
	osWorkspaceResources,
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
	workspaceOutputIndex,
} from "@tedix/db/schema-pg/tables/workspaces";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { publishWorkspaceAction } from "@tedix/db/queries/workspace-feed/action-publication";
import { publishOutputProjection } from "@tedix/db/queries/workspace-feed/output-publication";
/**
 * Private workspaces: one member owns one; nobody else in the organization can
 * list, read, search, export or share it or its outputs, unless the owner
 * shared the workspace with them to build in. An admin's role is
 * no override (the same owner-only rule as personal resource delegations);
 * only their recorded, read-only inspection is.
 */

import { createRouterClient } from "@orpc/server";
import {
	handleOsShareOpen,
	handleOsShareSessionOutput,
	handleOsShareSessionRead,
} from "../../lib/os-share-redemption";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { stripServiceBindingMarker } from "@tedix/worker-kit/request-auth";
import { grantOsWorkspaceAccess } from "@tedix/db/queries/os-collaborators/access-grants";
import {
	getOsWorkspace,
	isOsWorkspaceVisibleTo,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { ensureWorkspaceTediRole } from "../../services/os-workspace-tedi-role";
import { resolveOsWorkspaceViewer } from "../../services/os-workspace-visibility";
import type { BaseContext } from "../orpc";
import { OS_WORKSPACE_INSPECTION_HEADER } from "@tedix/api-contract/schemas/os-workspace-inspections";
import { withD1ReadRouting } from "../d1-read-routing";
import { osSharesContractRouter } from "./os-shares";
import { osWorkspacesContractRouter } from "./os-workspaces";

const OWNER = "member-robin";
const OTHER = "member-kai";
const ADMIN = "member-ada";

async function createEnv() {
	const { db, engine, url } = await createWorkspaceTestCore("org-1");
	await engine.exec(`
		INSERT INTO tedis (id, organization_id, name, slug, status, scope, owner_user_id, descope_user_id)
		VALUES ('robin-primary','org-1','Robin helper','robin-primary','active','personal','member-robin','tedi-identity-1'),
		       ('kai-primary','org-1','Kai helper','kai-primary','active','personal','member-kai','tedi-identity-3'),
		       ('shared-org-tedi','org-1','Team helper','shared-org-tedi','active','organization',NULL,'tedi-identity-2');
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('m-robin','org-1','member-robin','robin@example.test','member','active'),
		       ('m-kai','org-1','member-kai','kai@example.test','member','active'),
		       ('m-ada','org-1','member-ada','ada@example.test','admin','active'),
		       ('m-gone','org-1','member-gone','gone@example.test','member','deactivated');
	`);
	workspaceOutputFixture(db);
	return {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		testDb: db,
		engine,
	} as CloudflareEnv & { testDb: typeof db; engine: typeof engine };
}
type TestEnv = Awaited<ReturnType<typeof createEnv>>;

function context(
	env: TestEnv,
	sub: string,
	options: { permissions?: string[]; userRole?: string } = {},
): BaseContext {
	return {
		authType: "user",
		db: env.testDb,
		env,
		headers: new Headers(),
		organizationId: "org-1",
		url: new URL("https://api.tedix.test/rpc/os-workspaces"),
		user: {
			aud: "test",
			dct: "tenant-1",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions: options.permissions ?? ["os:read", "os:author", "os:admin"],
			roles: [],
			sub,
		},
		userRole: options.userRole,
	} as BaseContext;
}

function member(
	env: TestEnv,
	sub: string,
	options?: Parameters<typeof context>[2],
) {
	return createRouterClient(osWorkspacesContractRouter, {
		context: context(env, sub, options),
		interceptors: [workspaceTestRequest],
	});
}

function shares(
	env: TestEnv,
	sub: string,
	options?: Parameters<typeof context>[2],
) {
	return createRouterClient(osSharesContractRouter, {
		context: context(env, sub, options),
		interceptors: [workspaceTestRequest],
	});
}

const ADMIN_ROLE = {
	permissions: ["os:read", "os:author", "os:run", "os:publish", "os:admin"],
	userRole: "admin",
};
const AUTHOR = { permissions: ["os:read", "os:author"] };

async function addViewer(env: TestEnv) {
	await env.engine.exec(
		"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('m-vic','org-1','member-vic','vic@example.test','viewer','active')",
	);
}

async function createWorkspace(
	env: TestEnv,
	visibility: "private" | "org" = "private",
) {
	const { workspace } = await member(env, OWNER).workspaces.create({
		name: visibility === "private" ? "Robin (private)" : "Team",
		visibility,
	});
	return workspace;
}

async function createNotes(env: TestEnv, workspaceId: string, title: string) {
	const { output } = await member(env, OWNER).outputs.create({
		kind: "document",
		title,
		workspaceId,
		content: { kind: "document", blocks: [{ type: "paragraph", text: title }] },
	});
	return output;
}

async function privateNotes(env: TestEnv) {
	const workspace = await createWorkspace(env);
	const output = await createNotes(env, workspace.id, "Private notes");
	return { workspace, output };
}

const notFound = { code: "NOT_FOUND" };

async function expectEachRejects(
	error: { code: string },
	calls: Array<() => Promise<unknown>>,
) {
	for (const call of calls) await expect(call()).rejects.toMatchObject(error);
}

describe("private OS workspaces", () => {
	it("searches installed apps only in workspaces the viewer can see", async () => {
		const env = await createEnv();
		const workspace = await createWorkspace(env);
		const team = await createWorkspace(env, "org");
		const owner = member(env, OWNER);
		const install = async (workspaceId: string, name: string) => {
			const { gadget } = await owner.gadgets.create({ workspaceId, name });
			await owner.gadgets.revise({
				workspaceId,
				gadgetId: gadget.id,
				manifest: { entry: "main.ts", capabilities: [] },
			});
			return gadget.id;
		};
		const privateApp = await install(workspace.id, "Dashboard");
		const teamApp = await install(team.id, "Regional Dashboard");
		const search = async (sub: string, query?: string) =>
			(await member(env, sub).gadgets.search({ query, limit: 10 })).items.map(
				(row) => row.id,
			);
		expect(await search(OWNER, "dashboard")).toEqual([privateApp, teamApp]);
		expect(await search(OTHER, "dashboard")).toEqual([teamApp]);
		// Home lists recent apps without a query; the same people see the same apps.
		expect(await search(OWNER)).toEqual([teamApp, privateApp]);
		expect(await search(OTHER)).toEqual([teamApp]);
	});

	it.each([
		["another member", OTHER, {}],
		[
			"an organization admin",
			ADMIN,
			{
				permissions: ADMIN_ROLE.permissions,
				userRole: "owner",
			},
		],
	] as const)(
		"are invisible to %s: list, read, search, write, export and share",
		async (_label, sub, options) => {
			const env = await createEnv();
			const { workspace, output } = await privateNotes(env);
			const team = await createWorkspace(env, "org");
			const teamOutput = await createNotes(env, team.id, "Team notes");
			const other = member(env, sub, options);

			expect(
				(await other.workspaces.list({ limit: 50 })).items.map((w) => w.id),
			).toEqual([team.id]);
			const outputs = await other.outputs.list({ limit: 50 });
			expect(outputs.items.map((o) => o.id)).toEqual([teamOutput.id]);
			const library = await other.outputs.library({ limit: 50 });
			expect(library.items.map((item) => item.output.id)).toEqual([
				teamOutput.id,
			]);
			const workspaceId = workspace.id;
			const outputId = output.id;
			const link = {
				workspaceId,
				itemType: "output",
				itemId: outputId,
				limit: 50,
			} as const;
			await expect(other.workspaces.openItem(link)).rejects.toMatchObject({
				// Its reads run together; each one refuses on its own.
				code: expect.stringMatching(/^(FORBIDDEN|NOT_FOUND)$/),
			});
			await expect(
				member(env, OWNER).workspaces.openItem(link),
			).resolves.toMatchObject({ output: { output: { id: outputId } } });
			await expectEachRejects(notFound, [
				() => other.workspaces.get({ workspaceId }),
				() => other.outputs.list({ workspaceId, limit: 50 }),
				() => other.outputs.get({ outputId }),
				() => other.outputs.export({ outputId, format: "pdf" }),
				() =>
					other.outputs.patchDocument({
						outputId,
						ops: [{ op: "delete", index: 0 }],
					}),
				() =>
					other.outputs.create({
						kind: "document",
						title: "Planted",
						workspaceId,
						content: { kind: "document", blocks: [] },
					}),
				() => other.workspaces.update({ workspaceId, visibility: "org" }),
				() => other.workspaces.archive({ workspaceId }),
				() => other.gadgets.list({ workspaceId, limit: 50 }),
				() =>
					shares(env, sub).shares.create({
						resourceType: "output",
						resourceId: outputId,
					}),
			]);
		},
	);

	it("lists its files for a person it was shared with to build in, and for nobody else", async () => {
		const env = await createEnv();
		const { workspace, output } = await privateNotes(env);
		const share = (role: "build" | "use") =>
			grantOsWorkspaceAccess(env.testDb, {
				organizationId: "org-1",
				workspaceId: workspace.id,
				now: "2026-11-01",
				edges: [
					{
						kind: "user",
						targetUserId: OTHER,
						targetEmail: null,
						targetName: null,
						sharerUserId: OWNER,
						role,
					},
				],
			});
		const listed = async (sub: string) => {
			const { outputs } = member(env, sub);
			const [everywhere, here] = await Promise.all([
				outputs.library({ status: "active", limit: 50 }),
				outputs.library({ workspaceId: workspace.id, limit: 50 }),
			]);
			return [everywhere, here].map(({ items }) =>
				items.map((item) => item.output.id),
			);
		};
		await share("use");
		expect(await listed(OTHER)).toEqual([[], []]);
		await env.testDb.delete(osWorkspaceAccessEdges);
		await share("build");
		expect(await listed(OTHER)).toEqual([[output.id], [output.id]]);
		expect(
			(await member(env, OTHER).outputs.list({ workspaceId: workspace.id }))
				.items,
		).toMatchObject([{ id: output.id }]);
		expect(await listed(ADMIN)).toEqual([[], []]);
		await env.testDb.delete(osWorkspaceAccessEdges);
		expect(await listed(OTHER)).toEqual([[], []]);
	});

	it("open to an admin's recorded inspection for reads only", async () => {
		const env = await createEnv();
		const { workspace, output } = await privateNotes(env);
		// Each call gets a fresh request context and the HTTP handler's
		// procedure identity, as in production.
		const inspector = (sub: string, inspecting: boolean) =>
			createRouterClient(osWorkspacesContractRouter, {
				path: ["osWorkspaces"],
				interceptors: [workspaceTestRequest, withD1ReadRouting],
				context: () => {
					const value = context(env, sub, {
						permissions: ADMIN_ROLE.permissions,
					});
					if (inspecting)
						value.headers.set(OS_WORKSPACE_INSPECTION_HEADER, workspace.id);
					return value;
				},
			});
		const admin = inspector(ADMIN, true);
		await expect(
			admin.workspaces.get({ workspaceId: workspace.id }),
		).rejects.toMatchObject(notFound);
		await expect(
			inspector(OTHER, true).inspections.start({ workspaceId: workspace.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await admin.inspections.start({
			workspaceId: workspace.id,
			reason: "Support request",
		});
		await expect(
			admin.workspaces.get({ workspaceId: workspace.id }),
		).resolves.toMatchObject({ workspace: { id: workspace.id } });
		await expect(
			admin.outputs.get({ outputId: output.id }),
		).resolves.toMatchObject({ output: { id: output.id } });
		await expectEachRejects(notFound, [
			() =>
				admin.workspaces.update({ workspaceId: workspace.id, name: "Taken" }),
			() => admin.outputs.rename({ outputId: output.id, title: "Taken" }),
			() =>
				inspector(ADMIN, false).workspaces.get({ workspaceId: workspace.id }),
		]);

		const history = await member(env, OWNER).inspections.history({
			workspaceId: workspace.id,
		});
		expect(history.items).toHaveLength(1);
		const audit = auditDeliveryOutbox;
		const [record] = await env.testDb
			.select()
			.from(audit)
			.where(eq(audit.action, "os.workspace.inspected"));
		expect(record).toMatchObject({
			actorId: ADMIN,
			resourceId: workspace.id,
			metadata: expect.objectContaining({ reason: "Support request" }),
		});
	});

	it.each([
		["robin-primary", OWNER, false, true],
		["kai-primary", OWNER, false, false],
		["robin-primary", OTHER, false, false],
		["shared-org-tedi", OWNER, false, false],
		["shared-org-tedi", undefined, false, false],
		["robin-primary", OWNER, true, false],
	] as const)(
		"checks the bound tedi and ingress before private reads (%s, %s, public=%s)",
		async (tediId, actingUser, publicIngress, allowed) => {
			const env = await createEnv();
			const { output } = await privateNotes(env);
			const team = await createWorkspace(env, "org");
			const teamOutput = await createNotes(env, team.id, "Team notes");
			const request = new Request(
				"https://api.tedix.test/rpc/osWorkspaces/outputs/get",
				{
					headers: {
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Id": tediId,
						"X-Tedix-Tedi-Scopes": "apps:read",
						...(actingUser ? { "X-Tedix-Acting-User": actingUser } : {}),
					},
				},
			);
			const principal = publicIngress
				? context(env, OTHER)
				: ({
						db: env.testDb,
						env,
						organizationId: "org-1",
						url: new URL(request.url),
					} as BaseContext);
			principal.headers = (
				publicIngress ? stripServiceBindingMarker(request) : request
			).headers;
			const client = createRouterClient(osWorkspacesContractRouter, {
				context: principal,
				interceptors: [workspaceTestRequest],
			});
			if (allowed) {
				await expect(
					client.outputs.get({ outputId: output.id }),
				).resolves.toMatchObject({ output: { id: output.id } });
			} else {
				await expect(
					client.outputs.get({ outputId: output.id }),
				).rejects.toMatchObject(notFound);
				expect(
					(await client.outputs.list({ limit: 50 })).items.map((row) => row.id),
				).toEqual(publicIngress ? [teamOutput.id] : []);
			}
		},
	);

	// The MCP gateway asks exactly this before forwarding `/mcp/workspaces/{id}`.
	it("shows the gateway's access check shared workspaces only, unless a tedi is named", async () => {
		const env = await createEnv();
		const workspace = await createWorkspace(env);
		const team = await createWorkspace(env, "org");
		const gateway = (tediId?: string) =>
			createRouterClient(osWorkspacesContractRouter, {
				interceptors: [workspaceTestRequest],
				context: {
					db: env.testDb,
					env,
					organizationId: "org-1",
					url: new URL(
						"https://api.tedix.test/rpc/osWorkspaces/workspaces/get",
					),
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Scopes": "apps:read",
						...(tediId ? { "X-Tedix-Tedi-Id": tediId } : {}),
					}),
				} as BaseContext,
			});
		await expect(
			gateway().workspaces.get({ workspaceId: team.id }),
		).resolves.toMatchObject({ workspace: { id: team.id } });
		await expect(
			gateway().workspaces.get({ workspaceId: workspace.id }),
		).rejects.toMatchObject(notFound);
		await expect(
			gateway("kai-primary").workspaces.get({ workspaceId: workspace.id }),
		).rejects.toMatchObject(notFound);
		const ownerTedi = () => gateway("robin-primary");
		await expect(
			ownerTedi().workspaces.get({ workspaceId: workspace.id }),
		).resolves.toMatchObject({ workspace: { id: workspace.id } });
		const listedIds = async () =>
			(await ownerTedi().workspaces.list({})).items.map((row) => row.id);
		expect(await listedIds()).toContain(workspace.id);
		await expect(
			ownerTedi().workspaces.list({ search: "team" }),
		).resolves.toMatchObject({ items: [{ id: team.id }], truncated: false });
		await expect(
			gateway("kai-primary").workspaces.list({ search: "Robin (private)" }),
		).resolves.toEqual({ items: [], truncated: false });
		// A direct chat-only grant overrides the tedi's inherited builder access.
		await grantOsWorkspaceAccess(env.testDb, {
			organizationId: "org-1",
			workspaceId: workspace.id,
			now: "2026-11-01",
			edges: [
				{
					kind: "tedi",
					targetUserId: "robin-primary",
					targetEmail: null,
					targetName: "Robin helper",
					sharerUserId: OWNER,
					role: "use",
				},
			],
		});
		expect(await listedIds()).not.toContain(workspace.id);
	});

	it("explains who can change access only when the tedi can open the workspace", async () => {
		const env = await createEnv();
		const team = await createWorkspace(env, "org");
		const privateWorkspace = await createWorkspace(env);
		const tedi = createRouterClient(osWorkspacesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: () =>
				({
					db: env.testDb,
					env,
					organizationId: "org-1",
					url: new URL(
						"https://api.tedix.test/rpc/osWorkspaces/workspaces/update",
					),
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Id": "kai-primary",
						"X-Tedix-Tedi-Scopes": "apps:read apps:write",
					}),
				}) as BaseContext,
		});
		await expect(
			tedi.workspaces.update({ workspaceId: team.id, visibility: "private" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message:
				"The member who created this workspace can make it private in Workspaces.",
		});
		await expect(
			tedi.workspaces.update({
				workspaceId: privateWorkspace.id,
				visibility: "org",
			}),
		).rejects.toMatchObject(notFound);
	});

	it("cannot be reached with an organization API key", async () => {
		const env = await createEnv();
		const { workspace, output } = await privateNotes(env);
		const client = createRouterClient(osWorkspacesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: {
				apiKey: {
					id: "key-1",
					name: "automation",
					organizationId: "org-1",
					scopes: ["apps:read", "apps:write"],
				},
				authType: "apikey",
				db: env.testDb,
				env,
				headers: new Headers(),
				organizationId: "org-1",
				url: new URL("https://api.tedix.test/rpc/os-workspaces"),
			} as BaseContext,
		});
		const listed = await client.workspaces.list({ limit: 50 });
		expect(listed.items.map((w) => w.id)).not.toContain(workspace.id);
		await expect(
			client.outputs.get({ outputId: output.id }),
		).rejects.toMatchObject(notFound);
		await expect(
			client.workspaces.create({ name: "Keyed", visibility: "private" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("has no link of its own, but its owner shares one file from it", async () => {
		const env = await createEnv();
		const { workspace, output } = await privateNotes(env);
		const owner = shares(env, OWNER);
		await expect(
			owner.shares.create({
				resourceType: "workspace",
				resourceId: workspace.id,
				role: "use",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const { share } = await owner.shares.create({
			resourceType: "output",
			resourceId: output.id,
		});
		const db = env.testDb;
		const opened = await handleOsShareOpen(db, share.publicId, "org-1");
		expect(opened.status).toBe(200);
		const body = (await opened.json()) as {
			sessionToken: string;
			resource: Record<string, unknown>;
		};
		expect(body.resource).toMatchObject({
			type: "output",
			output: { id: output.id },
		});
		// The visitor holds one file: no listing, and no sibling by id.
		expect(body.resource).not.toHaveProperty("files");
		expect(body.resource).not.toHaveProperty("gadgets");
		const sibling = await createNotes(env, workspace.id, "Sibling notes");
		expect(
			(await handleOsShareSessionOutput(db, body.sessionToken, sibling.id))
				.status,
		).toBe(404);
		expect(
			(await handleOsShareSessionOutput(db, body.sessionToken, output.id))
				.status,
		).toBe(404);
	});

	it("keeps a file's link from everyone who does not run the workspace", async () => {
		const env = await createEnv();
		const { output } = await privateNotes(env);
		const { share } = await shares(env, OWNER).shares.create({
			resourceType: "output",
			resourceId: output.id,
			access: "invited",
		});
		for (const outsider of [
			shares(env, OTHER),
			shares(env, ADMIN, ADMIN_ROLE),
		]) {
			const scope = { shareId: share.id };
			await expectEachRejects(notFound, [
				() =>
					outsider.shares.previewChange({ ...scope, change: { kind: "off" } }),
				() =>
					outsider.shares.list({
						resourceType: "output",
						resourceId: output.id,
					}),
				() => outsider.shares.update({ ...scope, access: "anyone_with_link" }),
				() => outsider.shares.invitees.list(scope),
				() =>
					outsider.shares.invitees.add({ ...scope, email: "kai@example.test" }),
			]);
		}
		await expect(
			shares(env, OWNER).shares.list({
				resourceType: "output",
				resourceId: output.id,
			}),
		).resolves.toMatchObject({ items: [{ id: share.id, access: "invited" }] });
	});

	it("lets the owner, without an admin role, preview and then narrow who a file's link reaches", async () => {
		const env = await createEnv();
		const { output } = await privateNotes(env);
		const owner = shares(env, OWNER, AUTHOR);
		const { share } = await owner.shares.create({
			resourceType: "output",
			resourceId: output.id,
		});
		const shareId = share.id;
		const db = env.testDb;
		const visitor = (await (
			await handleOsShareOpen(db, share.publicId, "org-1")
		).json()) as { sessionToken: string };
		const visitorStatus = async () =>
			(await handleOsShareSessionRead(db, visitor.sessionToken)).status;
		const { invitee } = await owner.shares.invitees.add({
			shareId,
			email: "guest@example.test",
		});
		await expect(
			owner.shares.previewChange({
				shareId,
				change: { kind: "access", access: "invited" },
			}),
		).resolves.toMatchObject({
			loses: { anyoneWithLink: true },
			remaining: { people: 1 },
			openNow: 1,
		});
		// A preview changes nothing; outsiders are refused in the case above.
		expect(await visitorStatus()).toBe(200);
		await expect(
			shares(env, OWNER, { permissions: ["os:read"] }).shares.previewChange({
				shareId,
				change: { kind: "off" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await expect(
			owner.shares.update({ shareId, access: "invited" }),
		).resolves.toMatchObject({
			share: { access: "invited" },
			revokedSessionCount: 1,
		});
		// The signed-out visitor is cut off; only an invited person opens it.
		expect(await visitorStatus()).toBe(404);
		const asGuest = async () => ({
			userId: "guest-user",
			email: "guest@example.test",
		});
		const invited = await handleOsShareOpen(
			db,
			share.publicId,
			"org-1",
			undefined,
			asGuest,
		);
		expect(invited.status).toBe(200);
		const { sessionToken } = (await invited.json()) as { sessionToken: string };
		await owner.shares.invitees.remove({ shareId, inviteeId: invitee.id });
		expect(
			(await handleOsShareSessionRead(db, sessionToken, undefined, asGuest))
				.status,
		).toBe(404);
	});

	it("keeps a link made before the workspace turned private off until its owner turns it on", async () => {
		const env = await createEnv();
		const team = await createWorkspace(env, "org");
		const teamOutput = await createNotes(env, team.id, "Team notes");
		const owner = shares(env, OWNER);
		const { share } = await owner.shares.create({
			resourceType: "output",
			resourceId: teamOutput.id,
		});
		const { share: workspaceShare } = await owner.shares.create({
			resourceType: "workspace",
			resourceId: team.id,
			role: "use",
		});
		const db = env.testDb;
		const open = (publicId: string) => handleOsShareOpen(db, publicId, "org-1");
		expect((await open(share.publicId)).status).toBe(200);
		await member(env, OWNER).workspaces.update({
			workspaceId: team.id,
			visibility: "private",
		});
		expect((await open(share.publicId)).status).toBe(404);
		expect((await open(workspaceShare.publicId)).status).toBe(404);
		await expect(
			owner.shares.list({ resourceType: "output", resourceId: teamOutput.id }),
		).resolves.toMatchObject({
			items: [{ id: share.id, stoppedByPrivateWorkspace: true }],
		});
		// Only the owner's own choice revives it; the workspace link stays shut.
		await owner.shares.setDisabled({
			shareId: share.id,
			disabled: false,
		});
		expect((await open(share.publicId)).status).toBe(200);
		await owner.shares.setDisabled({
			shareId: workspaceShare.id,
			disabled: false,
		});
		expect((await open(workspaceShare.publicId)).status).toBe(404);
	});

	it("can be made private only by the member who created it", async () => {
		const env = await createEnv();
		const team = await createWorkspace(env, "org");
		await expect(
			member(env, OTHER, {
				permissions: ADMIN_ROLE.permissions,
				userRole: "owner",
			}).workspaces.update({ workspaceId: team.id, visibility: "private" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const owner = member(env, OWNER);
		await expect(
			owner.workspaces.update({ workspaceId: team.id, visibility: "private" }),
		).resolves.toMatchObject({
			workspace: { visibility: "private", ownerUserId: OWNER },
		});
		await expect(
			member(env, OTHER).workspaces.get({ workspaceId: team.id }),
		).rejects.toMatchObject(notFound);
		await expect(
			owner.workspaces.update({ workspaceId: team.id, visibility: "org" }),
		).resolves.toMatchObject({
			workspace: { visibility: "org", ownerUserId: null },
		});
		await expect(
			member(env, OTHER).workspaces.get({ workspaceId: team.id }),
		).resolves.toMatchObject({ workspace: { id: team.id } });
	});
});

describe("a workspace's agent access and default tedi", () => {
	it("changes agent access only with build access", async () => {
		const env = await createEnv();
		const team = await createWorkspace(env, "org");
		await addViewer(env);
		await expect(
			member(env, OWNER).workspaces.setAgentAccess({
				workspaceId: team.id,
				machineAccess: true,
				highestApprovalMode: "auto",
			}),
		).resolves.toMatchObject({
			workspace: { machineAccess: true, highestApprovalMode: "auto" },
		});
		await expect(
			member(env, "member-vic").workspaces.setAgentAccess({
				workspaceId: team.id,
				machineAccess: false,
				highestApprovalMode: "read_only",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("sets the default tedi only with build access, and only to an active tedi the setter may pick", async () => {
		const env = await createEnv();
		const workspace = await createWorkspace(env);
		const team = await createWorkspace(env, "org");
		await addViewer(env);
		const owner = member(env, OWNER);
		await expect(
			owner.workspaces.setDefaultTedi({
				workspaceId: team.id,
				tediId: "shared-org-tedi",
			}),
		).resolves.toMatchObject({
			workspace: { defaultTediId: "shared-org-tedi" },
		});
		await expect(
			member(env, "member-vic").workspaces.setDefaultTedi({
				workspaceId: team.id,
				tediId: null,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		// Another member's personal tedi never answers for everyone.
		await expect(
			owner.workspaces.setDefaultTedi({
				workspaceId: team.id,
				tediId: "kai-primary",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await env.engine.exec(
			"UPDATE tedis SET status = 'paused' WHERE id = 'shared-org-tedi'",
		);
		await expect(
			owner.workspaces.setDefaultTedi({
				workspaceId: team.id,
				tediId: "shared-org-tedi",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// A private workspace's owner picks their own; nobody else reaches it.
		await expect(
			owner.workspaces.setDefaultTedi({
				workspaceId: workspace.id,
				tediId: "robin-primary",
			}),
		).resolves.toMatchObject({ workspace: { defaultTediId: "robin-primary" } });
		await expect(
			member(env, OTHER).workspaces.setDefaultTedi({
				workspaceId: workspace.id,
				tediId: null,
			}),
		).rejects.toMatchObject(notFound);
	});
});

describe("giving a workspace to a member", () => {
	const admin = (env: TestEnv) => member(env, ADMIN, ADMIN_ROLE);

	it("hands an org workspace to a member, then transfers it back without keeping access for the giver", async () => {
		const env = await createEnv();
		const { id: workspaceId } = await createWorkspace(env, "org");
		const formerOwner = member(env, OWNER);
		const recipient = member(env, OTHER);
		await admin(env).workspaces.update({
			workspaceId,
			visibility: "private",
			ownerUserId: OTHER,
		});
		await expectEachRejects(notFound, [
			() => admin(env).workspaces.get({ workspaceId }),
			() => formerOwner.workspaces.get({ workspaceId }),
		]);
		await expect(
			recipient.workspaces.get({ workspaceId }),
		).resolves.toMatchObject({
			workspace: { visibility: "private", ownerUserId: OTHER },
		});
		await recipient.workspaces.update({ workspaceId, ownerUserId: OWNER });
		await expect(
			recipient.workspaces.get({ workspaceId }),
		).rejects.toMatchObject(notFound);
		await expect(
			formerOwner.workspaces.get({ workspaceId }),
		).resolves.toMatchObject({
			workspace: { visibility: "private", ownerUserId: OWNER },
		});
	});

	it("refuses non-admins who did not create it, admins taking it for themselves, and inactive members", async () => {
		const env = await createEnv();
		const team = await createWorkspace(env, "org");
		const give = (sub: string, ownerUserId: string, admin = false) =>
			member(env, sub, admin ? ADMIN_ROLE : {}).workspaces.update({
				workspaceId: team.id,
				visibility: "private",
				ownerUserId,
			});
		await expect(give(OTHER, OTHER)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(give(ADMIN, ADMIN, true)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(give(ADMIN, "member-gone", true)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(
			member(env, OWNER).workspaces.update({
				workspaceId: team.id,
				ownerUserId: OTHER,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			member(env, OTHER).workspaces.get({ workspaceId: team.id }),
		).resolves.toMatchObject({ workspace: { visibility: "org" } });
	});
});

describe("a scheduled skill run in a private workspace", () => {
	const RUN = "run-inbox-1";
	async function linkedWorkspace(env: TestEnv) {
		const workspace = await createWorkspace(env);
		const db = env.testDb;
		await db.insert(osWorkspaceResources).values({
			id: "link-inbox",
			organizationId: "org-1",
			workspaceId: workspace.id,
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "skill",
			providerResourceId: "skill-inbox",
			name: "Inbox cards",
			createdByKind: "user",
			createdById: OWNER,
			createdAt: "2026-10-16T08:00:00.000Z",
			updatedAt: "2026-10-16T08:00:00.000Z",
		});
		await db.insert(skillEntries).values({
			id: "skill-inbox",
			organizationId: "org-1",
			tediId: "shared-org-tedi",
			title: "Inbox cards",
			content: "# Inbox cards",
		});
		await db.insert(skillRuns).values({
			id: RUN,
			organizationId: "org-1",
			skillId: "skill-inbox",
			tediId: "shared-org-tedi",
			workflowInstanceId: "wf-1",
			skillRevision: 1,
			runtimeEnvironment: "test",
			status: "running",
		} as typeof skillRuns.$inferInsert);
		return { workspace, db };
	}
	function runViewer(env: TestEnv, runId: string, tediId: string) {
		return withCoreStore(env, () =>
			resolveOsWorkspaceViewer({
				authType: "service-binding",
				db: env.testDb,
				env,
				headers: new Headers({ "X-Tedix-Skill-Run-Id": runId }),
				organizationId: "org-1",
				tediId,
				url: new URL("https://api.tedix.test/rpc/os-workspaces"),
			} as BaseContext),
		);
	}

	it("uses the linked executor's grant, and revocation wins over a running skill", async () => {
		const env = await createEnv();
		const { workspace, db } = await linkedWorkspace(env);
		const visible = async () =>
			isOsWorkspaceVisibleTo(
				workspace,
				await runViewer(env, RUN, "shared-org-tedi"),
			);
		const grant = () =>
			withCoreStore(env, () =>
				ensureWorkspaceTediRole(context(env, OWNER), {
					organizationId: "org-1",
					workspaceId: workspace.id,
					tediId: "shared-org-tedi",
					note: "Linked skill executor",
				}),
			);
		expect(await visible()).toBe(false);
		await grant();
		expect(await visible()).toBe(true);
		await db.update(skillRuns).set({ status: "completed" });
		expect(await visible()).toBe(true);
		await db.delete(osWorkspaceAccessEdges);
		expect(await visible()).toBe(false);
		await grant();
		expect(await visible()).toBe(false);
	});
});

function publishAction(
	env: TestEnv,
	workspaceId: string,
	id: string,
	revisionId?: string,
) {
	return publishWorkspaceAction(env.testDb, {
		organizationId: "org-1",
		workspaceId,
		kind: "run",
		id,
		revision: 1,
		actor: { kind: "external_agent", id: "agent-fixture" },
		changeRecordId: id,
		at: "2026-11-08T10:00:00Z",
		summary: {
			action: {
				resource: "output",
				operation: "revise",
				outcome: "applied",
				surface: "workspace_object",
				traceId: "turn-fixture",
				...(revisionId ? { revisionId } : {}),
			},
		},
	});
}

it("filters recorded workspace activity on the server and preserves safe action provenance", async () => {
	const env = await createEnv();
	const runtime = workspaceDocumentRuntime();
	const privateWorkspace = await createWorkspace(env);
	const team = await createWorkspace(env, "org");
	const teamOutput = await createNotes(env, team.id, "Team notes");
	const db = env.testDb;
	const index = workspaceOutputIndex;
	const scope = { organizationId: "org-1", workspaceId: team.id };
	const output = await runtime.outputQuery(scope, {
		op: "get",
		outputId: teamOutput.id,
	});
	const revision = await runtime.outputQuery(scope, {
		op: "revision",
		revisionId: teamOutput.currentRevisionId!,
	});
	// Start the explicit publication with an empty ledger and projection.
	await db.delete(index);
	await db.delete(workspaceFeedCursors);
	await db.delete(workspaceFeedLedger);
	await db.delete(workspaceActivity);
	await publishOutputProjection(db, output!, revision!);
	await publishAction(env, privateWorkspace.id, "private-action");
	await publishAction(
		env,
		team.id,
		"team-action",
		teamOutput.currentRevisionId!,
	);
	await publishAction(env, team.id, "missing-artifact", "missing-revision");
	await publishAction(env, team.id, "recorded-hold");
	await env.engine.exec(
		"UPDATE organization_members SET name = 'Kai Rivera' WHERE id = 'm-kai'",
	);
	await publishWorkspaceAction(db, {
		...scope,
		kind: "run",
		id: teamOutput.id,
		revision: 1,
		actor: { kind: "user", id: OTHER },
		changeRecordId: "folder-move",
		at: "2026-11-08T10:00:02Z",
		summary: {
			title: "Team notes",
			action: {
				resource: "outputs",
				operation: "setFolder",
				outcome: "applied",
				surface: "output_metadata",
				revisionId: teamOutput.currentRevisionId!,
				folderPath: "Handbook/Safety",
			},
		},
	});
	const readAsOwner = () =>
		member(env, OWNER).workspaces.activity({ workspaceId: team.id, limit: 50 });
	expect(
		(await readAsOwner()).items.find(
			({ changeRecordId }) => changeRecordId === "folder-move",
		),
	).toMatchObject({
		actorName: "Kai Rivera",
		title: "Team notes",
		action: { folderPath: "Handbook/Safety" },
	});
	for (const workspace of [team, privateWorkspace]) {
		await publishWorkspaceAction(db, {
			organizationId: "org-1",
			workspaceId: workspace.id,
			kind: "run",
			id: `chat-turn-${workspace.id}`,
			revision: 1,
			actor: { kind: "user", id: OWNER },
			changeRecordId: `chat-turn-${workspace.id}`,
			at: "2026-11-08T10:00:01Z",
			summary: {
				conversationId: `chat-${workspace.id}`,
				action: {
					resource: "conversation",
					operation: "turn.started",
					outcome: "applied",
					surface: "workspace_object",
				},
			},
		});
	}
	const other = member(env, OTHER);
	const page = await other.workspaces.activity({ limit: 50 });
	expect(page.coverage).toBe("recorded_only");
	expect(page.items.filter((item) => item.conversationId)).toEqual([
		expect.objectContaining({
			conversationId: `chat-${team.id}`,
			actor: { kind: "user", id: OWNER },
		}),
	]);
	expect(page.items.some((item) => item.entityId === "private-action")).toBe(
		false,
	);
	expect(page.items.some((item) => item.entityId === "missing-artifact")).toBe(
		false,
	);
	expect(
		page.items.find((item) => item.entityId === "team-action"),
	).toMatchObject({
		actor: { kind: "external_agent", id: "agent-fixture" },
		changeRecordId: "team-action",
		action: { surface: "workspace_object", traceId: "turn-fixture" },
		artifact: {
			outputId: teamOutput.id,
			revisionId: teamOutput.currentRevisionId,
		},
	});
	expect(
		(
			await member(env, OWNER).workspaces.activity({
				workspaceId: privateWorkspace.id,
				limit: 50,
			})
		).items.some((item) => item.entityId === "private-action"),
	).toBe(true);
	await db
		.update(index)
		.set({ accessEnvelope: null })
		.where(eq(index.outputId, teamOutput.id));
	const restricted = (
		await other.workspaces.activity({ workspaceId: team.id, limit: 50 })
	).items.map((item) => item.entityId);
	expect(restricted).not.toContain("team-action");
	expect(restricted).not.toContain(teamOutput.id);
	expect(restricted).toContain("recorded-hold");
	expect(
		(await readAsOwner()).items.map((item) => item.changeRecordId),
	).not.toContain("folder-move");
});

it("rejects malformed activity cursors", async () => {
	const owner = member(await createEnv(), OWNER);
	await expectEachRejects(
		{ code: "BAD_REQUEST", message: "Invalid activity cursor" },
		["x", "", "{}"].map(
			(before) => () => owner.workspaces.activity({ before }),
		),
	);
});

it("continues beyond an empty filtered page without skipping recorded activity", async () => {
	const env = await createEnv();
	const owner = member(env, OWNER);
	const { workspace } = await owner.workspaces.create({ name: "History" });
	// More hidden records than one request reads before giving up.
	await publishAction(env, workspace.id, "page-0");
	for (let index = 1; index <= 21; index += 1) {
		await publishAction(env, workspace.id, `page-${index}`, "unavailable");
	}
	const first = await owner.workspaces.activity({
		workspaceId: workspace.id,
		limit: 10,
	});
	expect(first.items).toEqual([]);
	expect(first.next).toBeTruthy();
	const second = await owner.workspaces.activity({
		workspaceId: workspace.id,
		limit: 10,
		before: first.next!,
	});
	expect(second.items.map((item) => item.entityId)).toEqual(["page-0"]);
	expect(second.next).toBeNull();
});

it("requires billing read and active workspace chat access before reading charges", async () => {
	const env = await createEnv();
	const team = await createWorkspace(env, "org");
	const workspace = await createWorkspace(env);
	const charges = (subject: string, workspaceId: string, billing = true) =>
		member(
			env,
			subject,
			billing ? { permissions: ["billing:read"] } : {},
		).workspaces.conversationCharges({
			workspaceId,
			conversationId: "fictional",
		});
	await expectEachRejects({ code: "FORBIDDEN" }, [
		() => charges(OWNER, team.id, false),
		() => charges("member-gone", team.id),
		() => charges(OTHER, workspace.id),
	]);
});

describe("workspace change record export", () => {
	const range = {
		from: "2026-10-01T00:00:00.000Z",
		until: "2026-10-02T00:00:00.000Z",
		limit: 2,
	};
	function exportRuntime() {
		const runtime = workerEnv as unknown as {
			WORKSPACE_RUNTIME: Record<string, unknown>;
		};
		const read = vi.fn(async () => {
			throw new Error("Export runtime reached");
		});
		runtime.WORKSPACE_RUNTIME.exportChangeRecords = read;
		onTestFinished(() => {
			delete runtime.WORKSPACE_RUNTIME.exportChangeRecords;
		});
		return read;
	}
	it("denies missing read permission, inactive members, nonmembers, private outsiders and another organization", async () => {
		const env = await createEnv();
		const team = await createWorkspace(env, "org");
		const workspace = await createWorkspace(env);
		const read = exportRuntime();
		const teamRange = { workspaceId: team.id, ...range };
		await expectEachRejects({ code: "FORBIDDEN" }, [
			() =>
				member(env, OTHER, {
					permissions: ["os:author"],
				}).workspaces.changeRecords(teamRange),
			() => member(env, "member-gone").workspaces.changeRecords(teamRange),
			() => member(env, "outsider").workspaces.changeRecords(teamRange),
		]);
		const foreign = createRouterClient(osWorkspacesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: { ...context(env, OWNER), organizationId: "org-other" },
		});
		await expectEachRejects(notFound, [
			() =>
				member(env, OTHER).workspaces.changeRecords({
					...range,
					workspaceId: workspace.id,
				}),
			() => foreign.workspaces.changeRecords(teamRange),
		]);
		expect(read).not.toHaveBeenCalled();
	});
	it("requires a read scope on a machine acting for a member", async () => {
		const env = await createEnv();
		const team = await createWorkspace(env, "org");
		const read = exportRuntime();
		const machine = (scopes: string[], actingFor: string | undefined = OWNER) =>
			createRouterClient(osWorkspacesContractRouter, {
				interceptors: [workspaceTestRequest],
				context: {
					...context(env, OWNER),
					user: undefined,
					authType: "apikey",
					descopeUserId: actingFor,
					apiKey: {
						id: "key",
						organizationId: "org-1",
						name: "member-key",
						scopes,
					},
				} as BaseContext,
			});
		const teamRange = { workspaceId: team.id, ...range };
		await expectEachRejects({ code: "FORBIDDEN" }, [
			() => machine(["apps:write"]).workspaces.changeRecords(teamRange),
			() => machine(["apps:read"], "").workspaces.changeRecords(teamRange),
			() =>
				machine(["apps:read"], "outsider").workspaces.changeRecords(teamRange),
		]);
		expect(read).not.toHaveBeenCalled();
		await expect(
			machine(["apps:read"]).workspaces.changeRecords(teamRange),
		).rejects.toThrow("Export runtime reached");
		expect(read).toHaveBeenCalledExactlyOnceWith(
			{ organizationId: "org-1", workspaceId: team.id },
			teamRange,
		);
	});
});

describe("a member's personal workspace", () => {
	it("shows Chats when another workspace holds the name, and saves its edit form", async () => {
		const env = await createEnv();
		await member(env, ADMIN, ADMIN_ROLE).workspaces.create({ name: "Chats" });
		const owner = member(env, OWNER);
		const { workspace } = await owner.workspaces.personal({
			create: true,
			defaultChats: true,
		});
		const workspaceId = workspace!.id;
		expect(workspace!.name).toBe("Chats");

		// The edit form sends the shown name back with the new description.
		const { workspace: saved } = await owner.workspaces.update({
			workspaceId,
			name: "Chats",
			description: "Mine",
		});
		expect(saved).toMatchObject({ name: "Chats", description: "Mine" });
		const stored = await getOsWorkspace(env.testDb, {
			organizationId: "org-1",
			workspaceId,
		});
		expect(stored!.name).toMatch(/^Chats · [0-9a-f]{8}$/);
	});

	it("confirms an import only for an active member and routes it to that member's private Chats", async () => {
		const env = await createEnv();
		const importExternalConversation = vi.fn(async () => true);
		Object.assign(env, { WORKSPACE_RUNTIME: { importExternalConversation } });
		const input = {
			importId: crypto.randomUUID(),
			transcript: {
				provider: "claude" as const,
				title: "Fictional chat",
				messages: [{ role: "user" as const, text: "The chosen conversation." }],
			},
		};
		await expect(
			member(env, "member-gone").conversations.confirmImport(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(importExternalConversation).not.toHaveBeenCalled();

		const owner = member(env, OWNER);
		const { workspaceId, conversationId } =
			await owner.conversations.confirmImport(input);
		const { workspace } = await owner.workspaces.personal({
			create: false,
			defaultChats: true,
		});
		expect(workspace).toMatchObject({
			id: workspaceId,
			visibility: "private",
			ownerUserId: OWNER,
		});
		expect(conversationId).toBe(input.importId);
		expect(importExternalConversation).toHaveBeenCalledExactlyOnceWith(
			{ organizationId: "org-1", workspaceId },
			OWNER,
			input,
		);
		const audit = auditDeliveryOutbox;
		const records = await env.testDb
			.select()
			.from(audit)
			.where(eq(audit.action, "os.conversation.imported"));
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			actorId: OWNER,
			resourceId: workspaceId,
			metadata: expect.objectContaining({ conversationId }),
		});
		expect(JSON.stringify(records[0]?.metadata)).not.toContain(
			input.transcript.title,
		);
		expect(JSON.stringify(records[0]?.metadata)).not.toContain(
			input.transcript.messages[0]?.text,
		);
	});

	it("finds and updates an import only in the signed-in member's private Chats", async () => {
		const env = await createEnv();
		const findChatImports = vi.fn(async () => []);
		const refreshChatImport = vi
			.fn<() => Promise<"saved" | "changed">>()
			.mockResolvedValueOnce("saved")
			.mockResolvedValueOnce("changed");
		Object.assign(env, {
			WORKSPACE_RUNTIME: { findChatImports, refreshChatImport },
		});
		const input = {
			conversationId: crypto.randomUUID(),
			savedMessages: 1,
			messages: [{ role: "user" as const, text: "A newer message." }],
			files: [],
		};
		const gone = member(env, "member-gone").conversations;
		await expect(gone.findImport({ threadId: "t" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(gone.refreshImport(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(findChatImports).not.toHaveBeenCalled();
		expect(refreshChatImport).not.toHaveBeenCalled();

		const own = member(env, OWNER).conversations;
		const { workspaceId } = await own.findImport({ threadId: "t" });
		const scope = { organizationId: "org-1", workspaceId };
		expect(findChatImports).toHaveBeenCalledExactlyOnceWith(scope, OWNER, "t");
		await expect(own.refreshImport(input)).resolves.toEqual({
			workspaceId,
			conversationId: input.conversationId,
		});
		expect(refreshChatImport).toHaveBeenCalledExactlyOnceWith(
			scope,
			OWNER,
			input,
		);
		await expect(own.refreshImport(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("lists current Work offer projects only when linked and the person can accept", async () => {
		const env = await createEnv();
		const owner = member(env, OWNER);
		const { workspace } = await owner.workspaces.create({
			name: "Scratch",
			visibility: "private",
		});
		const list = () =>
			owner.work.listOfferProjects({ workspaceId: workspace.id });
		await expect(list()).resolves.toEqual({
			items: [],
			hasLinkedProjects: false,
		});

		const allowed = crypto.randomUUID();
		const denied = crypto.randomUUID();
		const unlinked = crypto.randomUUID();
		const now = "2026-12-01T12:00:00.000Z";
		const grant = JSON.stringify({
			workOperators: {
				version: 1,
				userIds: ["canonical-robin"],
				actions: ["acceptance"],
			},
		});
		await env.engine.exec(
			"UPDATE organization_members SET user_id = 'canonical-robin' WHERE id = 'm-robin'",
		);
		await env.engine.exec(signInIdentities({ "canonical-robin": OWNER }));
		for (const [id, name, metadata] of [
			[allowed, "Allowed", grant],
			[denied, "Denied", null],
			[unlinked, "Unlinked", grant],
		])
			await env.engine.query(
				"INSERT INTO projects (id, org_id, key, name, metadata, created_at, updated_at) VALUES ($1, 'org-1', $2, $2, $3, $4, $4)",
				[id, name, metadata, now],
			);
		for (const id of [allowed, denied])
			await env.engine.query(
				"INSERT INTO os_workspace_projects (id, organization_id, workspace_id, project_id, created_by_kind, created_by_id, created_at, updated_at) VALUES ($1, 'org-1', $2, $3, 'user', $4, $5, $5)",
				[crypto.randomUUID(), workspace.id, id, OWNER, now],
			);
		await expect(list()).resolves.toEqual({
			hasLinkedProjects: true,
			items: [{ id: allowed, name: "Allowed" }],
		});
		await env.engine.query(
			"UPDATE os_workspace_projects SET status = 'removed' WHERE project_id = $1",
			[allowed],
		);
		await expect(list()).resolves.toEqual({
			items: [],
			hasLinkedProjects: true,
		});
	});

	it("chooses an owner-only workspace for personal Chats instead of a shared one", async () => {
		const env = await createEnv();
		const owner = member(env, OWNER);
		// An older private workspace the owner shared is not their personal space.
		const shared = await createWorkspace(env);
		await env.engine.query(
			"INSERT INTO os_workspace_access_edges (id, organization_id, workspace_id, target_user_id, kind, edge_key, sharer_user_id, role, created_at) VALUES ('e-kai', 'org-1', $1, $2, 'user', 'direct', $3, 'build', '2026-11-01')",
			[shared.id, OTHER, OWNER],
		);
		const other = member(env, OTHER);
		await expect(
			other.workspaces.get({ workspaceId: shared.id }),
		).resolves.toMatchObject({
			workspace: { id: shared.id },
		});
		const { workspace } = await owner.workspaces.personal({ create: true });
		expect(workspace).toMatchObject({
			visibility: "private",
			ownerUserId: OWNER,
		});
		await expect(
			other.workspaces.get({ workspaceId: workspace!.id }),
		).rejects.toMatchObject(notFound);
		await expect(
			owner.workspaces.personal({ create: false }),
		).resolves.toMatchObject({ workspace: { id: workspace!.id } });
	});
});
