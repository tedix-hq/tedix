import { env as workerEnv } from "cloudflare:workers";
import { vi } from "vite-plus/test";
import { workspaceDocumentRuntime } from "../../services/workspace-document-owner";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import { eq } from "drizzle-orm";
import { createDbQueryClient } from "@tedix/db/query-client";
import { publishWorkspaceAction } from "@tedix/db/queries/workspace-feed/action-publication";
import { publishOutputProjection } from "@tedix/db/queries/workspace-feed/output-publication";
/**
 * Private workspaces: one member owns one; nobody else in the organization can
 * list, read, search, export or share it or its outputs. An admin's role is
 * no override (the same owner-only rule as personal resource delegations);
 * only their recorded, read-only inspection is.
 */

import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import {
	auditEvents,
	auditDeliveryOutbox,
} from "@tedix/db/schema/audit-events";
import { skillRuns, skillWorkflowSources } from "@tedix/db/schema/cognitive";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	osShareLinkInvitees,
	osShareLinks,
	osShareSessions,
} from "@tedix/db/schema/os-shares";
import {
	handleOsShareOpen,
	handleOsShareSessionOutput,
	handleOsShareSessionRead,
} from "../../lib/os-share-redemption";
import {
	osGadgetExecutions,
	osGadgetRevisions,
	osGadgets,
	osWorkspaceResources,
	osWorkspaceProjects,
	osWorkspaces,
	osWorkspaceSummaries,
} from "@tedix/db/schema/os-workspaces";
import {
	osOutputRevisions,
	osOutputs,
} from "@tedix/db/tenant-store/outputs-schema";
import { userConfigs } from "@tedix/db/schema/user-configs";
import { projects } from "@tedix/db/schema/projects";
import { kernelRuntimeRuns } from "@tedix/db/schema/cognitive-runtime";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
	osWorkspaceShareLinks,
} from "@tedix/db/schema/os-collaborators";
import {
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
	workspaceOutputIndex,
} from "@tedix/db/schema/workspace-feed";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { tedis } from "@tedix/db/schema/tedis";
import { stripServiceBindingMarker } from "@tedix/worker-kit/request-auth";
import {
	getOsWorkspace,
	isOsWorkspaceVisibleTo,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { getWorkspacePresenceIdentity } from "../../services/os-workspace-collaborators";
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

function createEnv(): CloudflareEnv {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			tedis,
			osWorkspaces,
			osGadgets,
			osGadgetRevisions,
			osGadgetExecutions,
			osOutputs,
			osOutputRevisions,
			osShareLinks,
			osShareSessions,
			osShareLinkInvitees,
			osWorkspaceCollaborators,
			osWorkspaceAccessEdges,
			osWorkspaceShareLinks,
			kernelRuntimeRuns,
			userConfigs,
			auditEvents,
			auditDeliveryOutbox,
			organizationMembers,
			osWorkspaceResources,
			osWorkspaceProjects,
			projects,
			osWorkspaceSummaries,
			skillRuns,
			skillWorkflowSources,
			workspaceFeedLedger,
			workspaceFeedCursors,
			workspaceActivity,
			workspaceOutputIndex,
		),
	);
	sqlite.exec(`
		CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, slug TEXT DEFAULT 'fictional', type TEXT DEFAULT 'organization', descope_tenant_id TEXT, logo_url TEXT, metadata TEXT);
		INSERT INTO organizations (id, name) VALUES ('org-1', 'Fictional Org');
		INSERT INTO tedis (id, organization_id, name, slug, status, scope, owner_user_id, descope_user_id)
		VALUES ('robin-primary','org-1','Robin helper','robin-primary','active','personal','member-robin','tedi-identity-1'),
		       ('kai-primary','org-1','Kai helper','kai-primary','active','personal','member-kai','tedi-identity-3'),
		       ('shared-org-tedi','org-1','Team helper','shared-org-tedi','active','organization',NULL,'tedi-identity-2');
		INSERT INTO organization_members (id, organization_id, descope_user_id, email, role, status)
		VALUES ('m-robin','org-1','member-robin','robin@example.test','member','active'),
		       ('m-kai','org-1','member-kai','kai@example.test','member','active'),
		       ('m-ada','org-1','member-ada','ada@example.test','admin','active'),
		       ('m-gone','org-1','member-gone','gone@example.test','member','deactivated');
	`);
	workspaceOutputFixture(sqlite, { coreSchemaExists: true });
	return {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		DB: createD1Facade(sqlite),
	} as CloudflareEnv;
}

function context(
	env: CloudflareEnv,
	sub: string,
	options: { permissions?: string[]; userRole?: string } = {},
): BaseContext {
	return {
		authType: "user",
		db: createDbClient(env.DB) as BaseContext["db"],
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
	env: CloudflareEnv,
	sub: string,
	options?: Parameters<typeof context>[2],
) {
	return createRouterClient(osWorkspacesContractRouter, {
		context: context(env, sub, options),
	});
}

function shares(env: CloudflareEnv, sub: string) {
	return createRouterClient(osSharesContractRouter, {
		context: context(env, sub),
	});
}

async function seed(env: CloudflareEnv) {
	const owner = member(env, OWNER);
	const { workspace: team } = await owner.workspaces.create({ name: "Team" });
	const { workspace } = await owner.workspaces.create({
		name: "Robin (private)",
		visibility: "private",
	});
	const { output } = await owner.outputs.create({
		kind: "document",
		title: "What Tedix knows about you",
		workspaceId: workspace.id,
		content: {
			kind: "document",
			blocks: [{ type: "paragraph", text: "Works with Fictional Customer" }],
		},
	});
	const { output: teamOutput } = await owner.outputs.create({
		kind: "document",
		title: "Team notes",
		workspaceId: team.id,
		content: { kind: "document", blocks: [] },
	});
	return { workspace, output, team, teamOutput };
}

const notFound = { code: "NOT_FOUND" };

describe("private OS workspaces", () => {
	it("searches installed apps only in workspaces the viewer can see", async () => {
		const env = createEnv();
		const { workspace, team } = await seed(env);
		const owner = member(env, OWNER);
		const install = async (
			workspaceId: string,
			name: string,
			description?: string,
		) => {
			const { gadget } = await owner.gadgets.create({
				workspaceId,
				name,
				description,
			});
			await owner.gadgets.revise({
				workspaceId,
				gadgetId: gadget.id,
				manifest: { entry: "main.ts", capabilities: [] },
			});
			return gadget.id;
		};
		const privateApp = await install(workspace.id, "Dashboard");
		const teamApp = await install(team.id, "Regional Dashboard");
		const descriptionMatch = await install(
			team.id,
			"Activity viewer",
			"Dashboard",
		);
		expect(
			(await owner.gadgets.search({ query: "dashboard", limit: 10 })).items.map(
				(row) => row.id,
			),
		).toEqual([privateApp, teamApp, descriptionMatch]);
		expect(
			(
				await member(env, OTHER).gadgets.search({
					query: "dashboard",
					limit: 1,
				})
			).items.map((row) => row.id),
		).toEqual([teamApp]);
	});

	it("are created owned by the calling member and visible to them", async () => {
		const env = createEnv();
		const { workspace, output } = await seed(env);
		expect(workspace).toMatchObject({
			visibility: "private",
			ownerUserId: OWNER,
		});
		const owner = member(env, OWNER);
		const listed = await owner.workspaces.list({ limit: 50 });
		expect(listed.items.map((w) => w.name)).toContain("Robin (private)");
		await expect(
			owner.workspaces.get({ workspaceId: workspace.id }),
		).resolves.toMatchObject({ workspace: { id: workspace.id } });
		await expect(
			owner.outputs.get({ outputId: output.id }),
		).resolves.toMatchObject({ output: { id: output.id } });
		await expect(
			owner.outputs.patchDocument({
				outputId: output.id,
				ops: [
					{ op: "insert", index: 1, block: { type: "paragraph", text: "ok" } },
				],
			}),
		).resolves.toMatchObject({ revision: { revision: 2 } });
	});

	it.each([
		["another member", OTHER, {}],
		[
			"an organization admin",
			ADMIN,
			{ permissions: ["settings:manage"], userRole: "owner" },
		],
	] as const)(
		"are invisible to %s: list, read, search, write, export and share",
		async (_label, sub, options) => {
			const env = createEnv();
			const { workspace, output, teamOutput } = await seed(env);
			const other = member(env, sub, options);

			const listed = await other.workspaces.list({ limit: 50 });
			expect(listed.items.map((w) => w.id)).not.toContain(workspace.id);
			await expect(
				other.workspaces.get({ workspaceId: workspace.id }),
			).rejects.toMatchObject(notFound);

			const outputs = await other.outputs.list({ limit: 50 });
			expect(outputs.items.map((o) => o.id)).toEqual([teamOutput.id]);
			const library = await other.outputs.library({ limit: 50 });
			expect(library.items.map((item) => item.output.id)).toEqual([
				teamOutput.id,
			]);
			await expect(
				other.outputs.list({ workspaceId: workspace.id, limit: 50 }),
			).rejects.toMatchObject(notFound);
			await expect(
				other.outputs.get({ outputId: output.id }),
			).rejects.toMatchObject(notFound);
			await expect(
				other.outputs.export({ outputId: output.id, format: "pdf" }),
			).rejects.toMatchObject(notFound);
			await expect(
				other.outputs.patchDocument({
					outputId: output.id,
					ops: [{ op: "delete", index: 0 }],
				}),
			).rejects.toMatchObject(notFound);
			await expect(
				other.outputs.create({
					kind: "document",
					title: "Planted",
					workspaceId: workspace.id,
					content: { kind: "document", blocks: [] },
				}),
			).rejects.toMatchObject(notFound);
			await expect(
				other.workspaces.update({
					workspaceId: workspace.id,
					visibility: "org",
				}),
			).rejects.toMatchObject(notFound);
			await expect(
				other.workspaces.archive({ workspaceId: workspace.id }),
			).rejects.toMatchObject(notFound);
			await expect(
				other.gadgets.list({ workspaceId: workspace.id, limit: 50 }),
			).rejects.toMatchObject(notFound);
			await expect(
				shares(env, sub).shares.create({
					resourceType: "output",
					resourceId: output.id,
				}),
			).rejects.toMatchObject(notFound);
		},
	);

	it("open to an admin's recorded inspection for reads only", async () => {
		const env = createEnv();
		const { workspace, output } = await seed(env);
		// Each call gets a fresh request context and the HTTP handler's
		// procedure identity, as in production.
		const inspector = (sub: string, inspecting: boolean) =>
			createRouterClient(osWorkspacesContractRouter, {
				path: ["osWorkspaces"],
				interceptors: [withD1ReadRouting],
				context: () => {
					const value = context(env, sub, {
						permissions: ["settings:manage"],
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
		await expect(
			admin.workspaces.update({ workspaceId: workspace.id, name: "Taken" }),
		).rejects.toMatchObject(notFound);
		await expect(
			admin.outputs.rename({ outputId: output.id, title: "Taken" }),
		).rejects.toMatchObject(notFound);
		await expect(
			inspector(ADMIN, false).workspaces.get({ workspaceId: workspace.id }),
		).rejects.toMatchObject(notFound);

		const history = await member(env, OWNER).inspections.history({
			workspaceId: workspace.id,
		});
		expect(history.items).toHaveLength(1);
		const [record] = await createDbQueryClient(env.DB)
			.select()
			.from(auditEvents)
			.where(eq(auditEvents.action, "os.workspace.inspected"));
		expect(record).toMatchObject({
			actorId: ADMIN,
			resourceId: workspace.id,
			metadata: expect.objectContaining({ reason: "Support request" }),
		});
	});

	it("ignores an acting-user header sent by an external member request", async () => {
		const env = createEnv();
		const { workspace, output } = await seed(env);
		const spoofed = context(env, OTHER);
		spoofed.headers.set("X-Tedix-Acting-User", OWNER);
		spoofed.headers.set("X-Tedix-End-User-Id", OWNER);
		const client = createRouterClient(osWorkspacesContractRouter, {
			context: spoofed,
		});
		await expect(
			client.workspaces.get({ workspaceId: workspace.id }),
		).rejects.toMatchObject(notFound);
		await expect(
			client.outputs.get({ outputId: output.id }),
		).rejects.toMatchObject(notFound);
		const listed = await client.workspaces.list({ limit: 50 });
		expect(listed.items.map((w) => w.id)).not.toContain(workspace.id);
	});

	it.each([
		{
			tediId: "robin-primary",
			actingUser: OWNER,
			publicIngress: false,
			allowed: true,
		},
		{
			tediId: "kai-primary",
			actingUser: OWNER,
			publicIngress: false,
			allowed: false,
		},
		{
			tediId: "robin-primary",
			actingUser: OTHER,
			publicIngress: false,
			allowed: false,
		},
		{
			tediId: "shared-org-tedi",
			actingUser: OWNER,
			publicIngress: false,
			allowed: false,
		},
		{
			tediId: "shared-org-tedi",
			actingUser: undefined,
			publicIngress: false,
			allowed: false,
		},
		{
			tediId: "robin-primary",
			actingUser: OWNER,
			publicIngress: true,
			allowed: false,
		},
	])(
		"checks the bound tedi and ingress before private reads ($tediId, $actingUser, public=$publicIngress)",
		async ({ tediId, actingUser, publicIngress, allowed }) => {
			const env = createEnv();
			const { workspace, output, teamOutput } = await seed(env);
			const request = new Request(
				"https://api.tedix.test/rpc/osWorkspaces/outputs/get",
				{
					headers: {
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Id": tediId,
						"X-Tedix-Tedi-Scopes": "apps:read apps:write",
						...(actingUser ? { "X-Tedix-Acting-User": actingUser } : {}),
					},
				},
			);
			const principal = publicIngress
				? context(env, OTHER)
				: ({
						db: createDbClient(env.DB),
						env,
						organizationId: "org-1",
						url: new URL(request.url),
					} as BaseContext);
			principal.headers = (
				publicIngress ? stripServiceBindingMarker(request) : request
			).headers;
			const client = createRouterClient(osWorkspacesContractRouter, {
				context: principal,
			});
			if (allowed) {
				await expect(
					client.workspaces.get({ workspaceId: workspace.id }),
				).resolves.toMatchObject({ workspace: { id: workspace.id } });
				await expect(
					client.outputs.get({ outputId: output.id }),
				).resolves.toMatchObject({ output: { id: output.id } });
			} else {
				await expect(
					client.workspaces.get({ workspaceId: workspace.id }),
				).rejects.toMatchObject(notFound);
				await expect(
					client.outputs.get({ outputId: output.id }),
				).rejects.toMatchObject(notFound);
				await expect(
					client.outputs.patchDocument({
						outputId: output.id,
						ops: [{ op: "delete", index: 0 }],
					}),
				).rejects.toMatchObject(notFound);
				expect(
					(await client.outputs.list({ limit: 50 })).items.map((o) => o.id),
				).toEqual(publicIngress ? [teamOutput.id] : []);
			}
		},
	);

	// The MCP gateway asks exactly this before forwarding `/mcp/workspaces/{id}`.
	it("shows the gateway's access check shared workspaces only, unless a tedi is named", async () => {
		const env = createEnv();
		const { workspace, team } = await seed(env);
		const gateway = (tediId?: string) =>
			createRouterClient(osWorkspacesContractRouter, {
				context: {
					db: createDbClient(env.DB),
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
		await expect(
			gateway("robin-primary").workspaces.get({ workspaceId: workspace.id }),
		).resolves.toMatchObject({ workspace: { id: workspace.id } });
	});

	it("cannot be reached with an organization API key", async () => {
		const env = createEnv();
		const { workspace, output } = await seed(env);
		const client = createRouterClient(osWorkspacesContractRouter, {
			context: {
				apiKey: {
					id: "key-1",
					name: "automation",
					organizationId: "org-1",
					scopes: ["apps:read", "apps:write"],
				},
				authType: "apikey",
				db: createDbClient(env.DB) as BaseContext["db"],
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
		const env = createEnv();
		const { workspace, output } = await seed(env);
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
		expect(share).toMatchObject({ access: "anyone_with_link", role: "viewer" });
		expect(share.stoppedByPrivateWorkspace).toBeUndefined();

		const db = createDbQueryClient(env.DB);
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
		const { output: sibling } = await member(env, OWNER).outputs.create({
			kind: "document",
			title: "Sibling notes",
			workspaceId: workspace.id,
			content: { kind: "document", blocks: [] },
		});
		expect(
			(await handleOsShareSessionOutput(db, body.sessionToken, sibling.id))
				.status,
		).toBe(404);
		expect(
			(await handleOsShareSessionOutput(db, body.sessionToken, output.id))
				.status,
		).toBe(404);
		// Another organization's host never answers for it.
		expect((await handleOsShareOpen(db, share.publicId, "org-2")).status).toBe(
			404,
		);

		// Turning the link off closes the open session and the address.
		await owner.shares.setDisabled({ shareId: share.id, disabled: true });
		expect((await handleOsShareSessionRead(db, body.sessionToken)).status).toBe(
			404,
		);
		expect((await handleOsShareOpen(db, share.publicId, "org-1")).status).toBe(
			404,
		);
		await owner.shares.setDisabled({ shareId: share.id, disabled: false });
		expect((await handleOsShareOpen(db, share.publicId, "org-1")).status).toBe(
			200,
		);
		await owner.shares.revoke({ shareId: share.id });
		expect((await handleOsShareOpen(db, share.publicId, "org-1")).status).toBe(
			404,
		);
	});

	it("keeps a file's link from everyone who does not run the workspace", async () => {
		const env = createEnv();
		const { output } = await seed(env);
		const { share } = await shares(env, OWNER).shares.create({
			resourceType: "output",
			resourceId: output.id,
			access: "invited",
		});
		for (const outsider of [
			shares(env, OTHER),
			createRouterClient(osSharesContractRouter, {
				context: context(env, ADMIN, {
					permissions: ["settings:manage"],
					userRole: "admin",
				}),
			}),
		]) {
			const scope = { shareId: share.id };
			await expect(
				outsider.shares.list({
					resourceType: "output",
					resourceId: output.id,
				}),
			).rejects.toMatchObject(notFound);
			await expect(outsider.shares.previewRevoke(scope)).rejects.toMatchObject(
				notFound,
			);
			await expect(outsider.shares.revoke(scope)).rejects.toMatchObject(
				notFound,
			);
			await expect(
				outsider.shares.setDisabled({ ...scope, disabled: true }),
			).rejects.toMatchObject(notFound);
			await expect(
				outsider.shares.update({ ...scope, access: "anyone_with_link" }),
			).rejects.toMatchObject(notFound);
			await expect(
				outsider.shares.restrict({ ...scope, maxRole: "viewer", reason: "x" }),
			).rejects.toMatchObject(notFound);
			await expect(outsider.shares.delete(scope)).rejects.toMatchObject(
				notFound,
			);
			await expect(outsider.shares.invitees.list(scope)).rejects.toMatchObject(
				notFound,
			);
			await expect(
				outsider.shares.invitees.add({ ...scope, email: "kai@example.test" }),
			).rejects.toMatchObject(notFound);
		}
		const [row] = await createDbQueryClient(env.DB)
			.select()
			.from(osShareLinks)
			.where(eq(osShareLinks.id, share.id));
		expect(row).toMatchObject({
			access: "invited",
			revokedAt: null,
			disabledAt: null,
			standalone: true,
		});
	});

	it("lets the owner, without an admin role, choose and narrow who a file's link reaches", async () => {
		const env = createEnv();
		const { output } = await seed(env);
		const owner = createRouterClient(osSharesContractRouter, {
			context: context(env, OWNER, { permissions: ["os:read", "os:author"] }),
		});
		const { share } = await owner.shares.create({
			resourceType: "output",
			resourceId: output.id,
		});
		const db = createDbQueryClient(env.DB);
		const visitor = (await (
			await handleOsShareOpen(db, share.publicId, "org-1")
		).json()) as { sessionToken: string };
		await expect(
			owner.shares.update({ shareId: share.id, access: "invited" }),
		).resolves.toMatchObject({
			share: { access: "invited" },
			revokedSessionCount: 1,
		});
		// The signed-out visitor is cut off; only an invited person opens it.
		expect(
			(await handleOsShareSessionRead(db, visitor.sessionToken)).status,
		).toBe(404);
		const { invitee } = await owner.shares.invitees.add({
			shareId: share.id,
			email: "guest@example.test",
		});
		const asGuest = async () => ({
			userId: "guest-user",
			email: "guest@example.test",
		});
		const stranger = async () => ({
			userId: "stranger",
			email: "stranger@example.test",
		});
		const open = (identify?: typeof asGuest) =>
			handleOsShareOpen(db, share.publicId, "org-1", undefined, identify);
		const challenge = await open(stranger);
		expect(challenge.status).toBe(200);
		const prompt = await challenge.json();
		expect(prompt).toMatchObject({ needsSignIn: false, needsEmailCode: true });
		expect(prompt).not.toHaveProperty("resource");
		expect(prompt).not.toHaveProperty("sessionToken");
		const invited = await open(asGuest);
		expect(invited.status).toBe(200);
		const session = ((await invited.json()) as { sessionToken: string })
			.sessionToken;
		// A removed person loses the file on their next read.
		await owner.shares.invitees.remove({
			shareId: share.id,
			inviteeId: invitee.id,
		});
		expect(
			(await handleOsShareSessionRead(db, session, undefined, asGuest)).status,
		).toBe(404);
		const removed = await open(asGuest);
		expect(removed.status).toBe(200);
		expect(await removed.json()).toEqual(prompt);
	});

	it("previews who loses and gains access, and the change then does exactly that", async () => {
		const env = createEnv();
		const { output } = await seed(env);
		const owner = createRouterClient(osSharesContractRouter, {
			context: context(env, OWNER, { permissions: ["os:read", "os:author"] }),
		});
		const { share } = await owner.shares.create({
			resourceType: "output",
			resourceId: output.id,
		});
		const nobody = { people: 0, organization: false, anyoneWithLink: false };
		const db = createDbQueryClient(env.DB);
		const signedOut = () => handleOsShareOpen(db, share.publicId, "org-1");
		const visitor = (await (await signedOut()).json()) as {
			sessionToken: string;
		};
		// Kai is an organization member outside the workspace; the guest is not.
		const { invitee: kai } = await owner.shares.invitees.add({
			shareId: share.id,
			email: "kai@example.test",
		});
		await owner.shares.invitees.add({
			shareId: share.id,
			email: "guest@example.test",
		});
		const preview = (
			change: Parameters<typeof owner.shares.previewChange>[0]["change"],
		) => owner.shares.previewChange({ shareId: share.id, change });

		await expect(
			preview({ kind: "access", access: "invited" }),
		).resolves.toEqual({
			loses: { ...nobody, anyoneWithLink: true },
			gains: nobody,
			remaining: { ...nobody, people: 2 },
			keepThroughWorkspace: 0,
			openNow: 1,
		});
		// A preview changes nothing.
		expect(
			(await handleOsShareSessionRead(db, visitor.sessionToken)).status,
		).toBe(200);
		await owner.shares.update({ shareId: share.id, access: "invited" });
		expect((await signedOut()).status).toBe(200);
		expect(await (await signedOut()).json()).toMatchObject({
			needsEmailCode: true,
		});
		expect(
			(await handleOsShareSessionRead(db, visitor.sessionToken)).status,
		).toBe(404);

		await expect(
			preview({ kind: "removeInvitee", inviteeId: kai.id }),
		).resolves.toMatchObject({
			loses: { ...nobody, people: 1 },
			remaining: { ...nobody, people: 1 },
			openNow: 0,
		});
		await expect(
			preview({ kind: "access", access: "organization" }),
		).resolves.toMatchObject({
			loses: { ...nobody, people: 1 },
			gains: { ...nobody, organization: true },
		});
		await expect(preview({ kind: "off" })).resolves.toMatchObject({
			loses: { ...nobody, people: 2 },
			gains: nobody,
			remaining: nobody,
		});
		await owner.shares.setDisabled({ shareId: share.id, disabled: true });
		await expect(preview({ kind: "off" })).resolves.toMatchObject({
			loses: nobody,
		});
		await expect(preview({ kind: "on" })).resolves.toMatchObject({
			loses: nobody,
			gains: { ...nobody, people: 2 },
		});

		// Nobody outside the workspace can ask, admin or not.
		for (const outsider of [
			shares(env, OTHER),
			createRouterClient(osSharesContractRouter, {
				context: context(env, ADMIN, {
					permissions: ["settings:manage"],
					userRole: "admin",
				}),
			}),
		])
			await expect(
				outsider.shares.previewChange({
					shareId: share.id,
					change: { kind: "off" },
				}),
			).rejects.toMatchObject(notFound);
		await expect(
			createRouterClient(osSharesContractRouter, {
				context: context(env, OWNER, { permissions: ["os:read"] }),
			}).shares.previewChange({ shareId: share.id, change: { kind: "off" } }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("does not count an invited person who is in the workspace as losing access", async () => {
		const env = createEnv();
		const { teamOutput } = await seed(env);
		const owner = shares(env, OWNER);
		const { share } = await owner.shares.create({
			resourceType: "output",
			resourceId: teamOutput.id,
			access: "invited",
		});
		await owner.shares.invitees.add({
			shareId: share.id,
			email: "kai@example.test",
		});
		await owner.shares.invitees.add({
			shareId: share.id,
			email: "guest@example.test",
		});
		// Kai opens the organization's workspace anyway; only the guest loses.
		await expect(
			owner.shares.previewChange({
				shareId: share.id,
				change: { kind: "off" },
			}),
		).resolves.toMatchObject({
			loses: { people: 1, organization: false, anyoneWithLink: false },
			keepThroughWorkspace: 1,
		});
	});

	it("keeps a link made before the workspace turned private off until its owner turns it on", async () => {
		const env = createEnv();
		const { team, teamOutput } = await seed(env);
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
		const db = createDbQueryClient(env.DB);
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
		await expect(
			shares(env, OTHER).shares.setDisabled({
				shareId: share.id,
				disabled: false,
			}),
		).rejects.toMatchObject(notFound);
		expect((await open(share.publicId)).status).toBe(404);
		const on = await owner.shares.setDisabled({
			shareId: share.id,
			disabled: false,
		});
		expect(on.share.stoppedByPrivateWorkspace).toBeUndefined();
		expect((await open(share.publicId)).status).toBe(200);
		await owner.shares.setDisabled({
			shareId: workspaceShare.id,
			disabled: false,
		});
		expect((await open(workspaceShare.publicId)).status).toBe(404);
	});

	it("can be made private only by the member who created it", async () => {
		const env = createEnv();
		const { team } = await seed(env);
		await expect(
			member(env, OTHER, {
				permissions: ["settings:manage"],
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

describe("what the agent and tedis may do in a workspace", () => {
	it("is changed only with build access", async () => {
		const env = createEnv();
		const { team } = await seed(env);
		await env.DB.prepare(
			"INSERT INTO organization_members (id, organization_id, descope_user_id, email, role, status) VALUES ('m-vic','org-1','member-vic','vic@example.test','viewer','active')",
		).run();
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
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			member(env, "member-vic").workspaces.setAgentAccess({
				workspaceId: team.id,
				highestApprovalMode: "read_only",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("a workspace's default tedi", () => {
	it("is set only with build access, and only to an active tedi the setter may pick", async () => {
		const env = createEnv();
		const { workspace, team } = await seed(env);
		await env.DB.prepare(
			"INSERT INTO organization_members (id, organization_id, descope_user_id, email, role, status) VALUES ('m-vic','org-1','member-vic','vic@example.test','viewer','active')",
		).run();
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
		await env.DB.prepare(
			"UPDATE tedis SET status = 'paused' WHERE id = 'shared-org-tedi'",
		).run();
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
	const admin = (env: CloudflareEnv) =>
		member(env, ADMIN, { permissions: ["settings:manage"], userRole: "admin" });

	it("lets an organization admin give an org workspace to a member, then hides it from the admin", async () => {
		const env = createEnv();
		const { team } = await seed(env);
		await expect(
			admin(env).workspaces.update({
				workspaceId: team.id,
				visibility: "private",
				ownerUserId: OTHER,
			}),
		).resolves.toMatchObject({
			workspace: { visibility: "private", ownerUserId: OTHER },
		});
		await expect(
			admin(env).workspaces.get({ workspaceId: team.id }),
		).rejects.toMatchObject(notFound);
		await expect(
			member(env, OWNER).workspaces.get({ workspaceId: team.id }),
		).rejects.toMatchObject(notFound);
		await expect(
			member(env, OTHER).workspaces.get({ workspaceId: team.id }),
		).resolves.toMatchObject({ workspace: { id: team.id } });
	});

	it("lets the owner give their private workspace to another member", async () => {
		const env = createEnv();
		const { workspace } = await seed(env);
		await expect(
			member(env, OWNER).workspaces.update({
				workspaceId: workspace.id,
				ownerUserId: OTHER,
			}),
		).resolves.toMatchObject({
			workspace: { visibility: "private", ownerUserId: OTHER },
		});
		await expect(
			member(env, OWNER).workspaces.get({ workspaceId: workspace.id }),
		).rejects.toMatchObject(notFound);
	});

	it("refuses non-admins who did not create it, admins taking it for themselves, and inactive members", async () => {
		const env = createEnv();
		const { team } = await seed(env);
		const give = (sub: string, ownerUserId: string, admin = false) =>
			member(
				env,
				sub,
				admin ? { permissions: ["settings:manage"], userRole: "admin" } : {},
			).workspaces.update({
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
	async function linkedWorkspace(env: CloudflareEnv) {
		const { workspace } = await seed(env);
		const db = createDbClient(env.DB);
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
		await db.insert(skillRuns).values({
			id: RUN,
			organizationId: "org-1",
			skillId: "skill-inbox",
			tediId: "shared-org-tedi",
			workflowInstanceId: "wf-1",
			runtimeEnvironment: "test",
			status: "running",
		} as typeof skillRuns.$inferInsert);
		return { workspace, db };
	}
	function runViewer(env: CloudflareEnv, runId: string, tediId: string) {
		return resolveOsWorkspaceViewer({
			authType: "service-binding",
			db: createDbClient(env.DB) as BaseContext["db"],
			env,
			headers: new Headers({ "X-Tedix-Skill-Run-Id": runId }),
			organizationId: "org-1",
			tediId,
			url: new URL("https://api.tedix.test/rpc/os-workspaces"),
		} as BaseContext);
	}

	it("uses the linked executor's grant, and revocation wins over a running skill", async () => {
		const env = createEnv();
		const { workspace, db } = await linkedWorkspace(env);
		expect(
			isOsWorkspaceVisibleTo(
				workspace,
				await runViewer(env, RUN, "shared-org-tedi"),
			),
		).toBe(false);
		await ensureWorkspaceTediRole(context(env, OWNER), {
			organizationId: "org-1",
			workspaceId: workspace.id,
			tediId: "shared-org-tedi",
			note: "Linked skill executor",
		});
		expect(
			isOsWorkspaceVisibleTo(
				workspace,
				await runViewer(env, RUN, "shared-org-tedi"),
			),
		).toBe(true);
		await db.update(skillRuns).set({ status: "completed" });
		expect(
			isOsWorkspaceVisibleTo(
				workspace,
				await runViewer(env, RUN, "shared-org-tedi"),
			),
		).toBe(true);
		await db.delete(osWorkspaceAccessEdges);
		expect(
			isOsWorkspaceVisibleTo(
				workspace,
				await runViewer(env, RUN, "shared-org-tedi"),
			),
		).toBe(false);
		await ensureWorkspaceTediRole(context(env, OWNER), {
			organizationId: "org-1",
			workspaceId: workspace.id,
			tediId: "shared-org-tedi",
			note: "Linked skill executor",
		});
		expect(
			isOsWorkspaceVisibleTo(
				workspace,
				await runViewer(env, RUN, "shared-org-tedi"),
			),
		).toBe(false);
	});
});

describe("private workspace viewer", () => {
	function base() {
		const env = createEnv();
		return {
			env,
			db: createDbClient(env.DB),
			url: new URL("https://api.tedix.test"),
			organizationId: "org-1",
		};
	}

	it("is the human on a user token, never a forwarded acting-user claim", async () => {
		await expect(
			resolveOsWorkspaceViewer({
				...base(),
				headers: new Headers({
					"X-Tedix-Acting-User": OWNER,
					"X-Tedix-End-User-Id": OWNER,
				}),
				authType: "user",
				user: { sub: OTHER },
				descopeUserId: OWNER,
			} as BaseContext),
		).resolves.toEqual({ userIds: [OTHER] });
	});

	it("is the acting member on a trusted Home/kernel call bound to their own tedi", async () => {
		await expect(
			resolveOsWorkspaceViewer({
				...base(),
				headers: new Headers(),
				authType: "service-binding",
				tediId: "robin-primary",
				descopeUserId: OWNER,
			} as BaseContext),
		).resolves.toEqual({ userIds: [], onlyWorkspaceIds: [] });
	});

	it("ignores an acting user the bound tedi does not belong to", async () => {
		for (const tediId of ["robin-primary", "shared-org-tedi"]) {
			await expect(
				resolveOsWorkspaceViewer({
					...base(),
					headers: new Headers(),
					authType: "service-binding",
					tediId,
					descopeUserId: tediId === "robin-primary" ? OTHER : OWNER,
				} as BaseContext),
			).resolves.toEqual({ userIds: [], onlyWorkspaceIds: [] });
		}
		await expect(
			resolveOsWorkspaceViewer({
				...base(),
				headers: new Headers(),
				authType: "service-binding",
				descopeUserId: OWNER,
			} as BaseContext),
		).resolves.toEqual({ userIds: [] });
	});

	it("limits a personal tedi to its graph-filtered workspaces", async () => {
		await expect(
			resolveOsWorkspaceViewer({
				...base(),
				headers: new Headers(),
				authType: "tedi",
				tediId: "robin-primary",
				descopeUserId: "tedi-identity-1",
			} as BaseContext),
		).resolves.toEqual({ userIds: [], onlyWorkspaceIds: [] });
	});

	it("is nobody for API keys and unattributed service calls", async () => {
		await expect(
			resolveOsWorkspaceViewer({
				...base(),
				headers: new Headers({ "X-Tedix-Acting-User": OWNER }),
				authType: "apikey",
			} as BaseContext),
		).resolves.toEqual({ userIds: [] });
	});
});

it("keeps a fictional member's private Inbox and Social sources out of every other viewer's deck inputs", async () => {
	const env = createEnv();
	const owner = member(env, OWNER);
	const other = member(env, OTHER);
	const admin = member(env, ADMIN, {
		permissions: ["os:read", "os:author", "os:admin", "settings:manage"],
		userRole: "owner",
	});
	const spaces: string[] = [];
	const outputs: string[] = [];
	for (const name of ["Inbox", "Social"]) {
		const { workspace } = await owner.workspaces.create({
			name,
			visibility: "private",
		});
		spaces.push(workspace.id);
		const { output } = await owner.outputs.create({
			kind: "sheet",
			workspaceId: workspace.id,
			title: `Cards ${name}`,
			content: {
				kind: "sheet",
				columns: ["Source", "Why", "Useful", "Reason", "Done", "Result"],
				rows: [
					[
						`${name} private proposal`,
						`Only Robin decides this`,
						true,
						"",
						false,
						"",
					],
				],
			},
		});
		outputs.push(output.id);
	}
	const owned = (await owner.workspaces.list({ limit: 50 })).items.map(
		(w) => w.id,
	);
	for (const id of spaces) expect(owned).toContain(id);
	for (const viewer of [other, admin]) {
		const visible = (await viewer.workspaces.list({ limit: 50 })).items.map(
			(w) => w.id,
		);
		expect(spaces.filter((id) => visible.includes(id))).toEqual([]);
		for (const workspaceId of spaces) {
			await expect(
				viewer.workspaces.get({ workspaceId }),
			).rejects.toMatchObject(notFound);
			await expect(
				viewer.outputs.list({ workspaceId, limit: 50 }),
			).rejects.toMatchObject(notFound);
		}
		for (const outputId of outputs)
			await expect(viewer.outputs.get({ outputId })).rejects.toMatchObject(
				notFound,
			);
	}
});

it("filters recorded workspace activity on the server and preserves safe action provenance", async () => {
	const env = createEnv();
	const runtime = workspaceDocumentRuntime();
	const { workspace: privateWorkspace, team, teamOutput } = await seed(env);
	const db = createDbQueryClient(env.DB);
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
	await db.delete(workspaceOutputIndex);
	await db.delete(workspaceFeedCursors);
	await db.delete(workspaceFeedLedger);
	await db.delete(workspaceActivity);
	expect(await db.select().from(workspaceOutputIndex)).toEqual([]);
	await publishOutputProjection(db, output!, revision!);
	const publish = (workspaceId: string, id: string, revisionId?: string) =>
		publishWorkspaceAction(db, {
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
	await publish(privateWorkspace.id, "private-action");
	await publish(team.id, "team-action", teamOutput.currentRevisionId!);
	await publish(team.id, "missing-artifact", "missing-revision");
	await publish(team.id, "recorded-hold");
	const other = member(env, OTHER);
	const page = await other.workspaces.activity({ limit: 50 });
	expect(page.coverage).toBe("recorded_only");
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
		.update(workspaceOutputIndex)
		.set({ accessEnvelope: null })
		.where(eq(workspaceOutputIndex.outputId, teamOutput.id));
	const restricted = await other.workspaces.activity({
		workspaceId: team.id,
		limit: 50,
	});
	expect(restricted.items.map((item) => item.entityId)).not.toContain(
		"team-action",
	);
	expect(restricted.items.map((item) => item.entityId)).not.toContain(
		teamOutput.id,
	);
	expect(restricted.items.map((item) => item.entityId)).toContain(
		"recorded-hold",
	);
});

async function publishHiddenActions(
	env: ReturnType<typeof createEnv>,
	workspaceId: string,
	count: number,
) {
	const db = createDbQueryClient(env.DB);
	for (let index = 0; index < count; index += 1) {
		await publishWorkspaceAction(db, {
			organizationId: "org-1",
			workspaceId,
			kind: "run",
			id: `page-${index}`,
			revision: 1,
			actor: { kind: "external_agent", id: "fixture-agent" },
			changeRecordId: `page-${index}`,
			at: "2026-11-08T10:00:00Z",
			summary: {
				action: {
					resource: "output",
					operation: "revise",
					outcome: "applied",
					surface: "workspace_object",
					// Only the oldest action links a revision the viewer can verify.
					...(index ? { revisionId: "unavailable" } : {}),
				},
			},
		});
	}
}

it("reads past hidden records so the first page shows visible activity", async () => {
	const env = createEnv();
	const owner = member(env, OWNER);
	const { workspace } = await owner.workspaces.create({ name: "History" });
	await publishHiddenActions(env, workspace.id, 7);
	const first = await owner.workspaces.activity({
		workspaceId: workspace.id,
		limit: 50,
	});
	expect(first.items.map((item) => item.entityId)).toEqual(["page-0"]);
	expect(first.next).toBeNull();
});

it("continues beyond an empty filtered page without skipping recorded activity", async () => {
	const env = createEnv();
	const owner = member(env, OWNER);
	const { workspace } = await owner.workspaces.create({ name: "History" });
	// More hidden records than one request reads before giving up.
	await publishHiddenActions(env, workspace.id, 22);
	const first = await owner.workspaces.activity({
		workspaceId: workspace.id,
		limit: 50,
	});
	expect(first.items).toEqual([]);
	expect(first.next).toBeTruthy();
	const second = await owner.workspaces.activity({
		workspaceId: workspace.id,
		limit: 50,
		before: first.next!,
	});
	expect(second.items.map((item) => item.entityId)).toEqual(["page-0"]);
	expect(second.next).toBeNull();
	expect(second.coverage).toBe("recorded_only");
});

it("requires billing read and active workspace chat access before reading charges", async () => {
	const env = createEnv();
	const { team, workspace } = await seed(env);
	const billingReader = (subject: string) =>
		member(env, subject, { permissions: ["billing:read"] });

	await expect(
		member(env, OWNER).workspaces.conversationCharges({
			workspaceId: team.id,
			conversationId: "fictional",
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		billingReader("member-gone").workspaces.conversationCharges({
			workspaceId: team.id,
			conversationId: "fictional",
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		billingReader(OTHER).workspaces.conversationCharges({
			workspaceId: workspace.id,
			conversationId: "fictional",
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

describe("workspace change record export", () => {
	const range = {
		from: "2026-10-01T00:00:00Z",
		until: "2026-10-02T00:00:00Z",
		limit: 2,
	};
	function exportRuntime() {
		const runtime = workerEnv as unknown as {
			WORKSPACE_RUNTIME: Record<string, unknown>;
		};
		const read = vi.fn(
			async (
				scope: { workspaceId: string },
				query: { from: string; until: string },
			) => ({
				workspaceId: scope.workspaceId,
				from: query.from,
				until: query.until,
				exportedAt: query.until,
				count: 1005,
				records: [],
				nextAfterSequence: null,
			}),
		);
		runtime.WORKSPACE_RUNTIME.exportChangeRecords = read;
		onTestFinished(() => {
			delete runtime.WORKSPACE_RUNTIME.exportChangeRecords;
		});
		return read;
	}
	it("returns the runtime count and export for an active member with read permission", async () => {
		const env = createEnv();
		const { team } = await seed(env);
		const read = exportRuntime();
		const result = await member(env, OTHER, {
			permissions: ["os:read"],
		}).workspaces.changeRecords({ workspaceId: team.id, ...range });
		expect(result).toMatchObject({
			workspaceId: team.id,
			count: 1005,
			records: [],
		});
		expect(read).toHaveBeenCalledOnce();
		expect(read).toHaveBeenCalledWith(
			{ organizationId: "org-1", workspaceId: team.id },
			expect.objectContaining({
				from: "2026-10-01T00:00:00.000Z",
				until: "2026-10-02T00:00:00.000Z",
				limit: 2,
			}),
		);
	});
	it("denies missing read permission, inactive members, nonmembers, private outsiders and another organization", async () => {
		const env = createEnv();
		const { team, workspace } = await seed(env);
		const read = exportRuntime();
		await expect(
			member(env, OTHER, {
				permissions: ["os:author"],
			}).workspaces.changeRecords({ workspaceId: team.id, ...range }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		for (const subject of ["member-gone", "outsider"])
			await expect(
				member(env, subject).workspaces.changeRecords({
					workspaceId: team.id,
					...range,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			member(env, OTHER).workspaces.changeRecords({
				workspaceId: workspace.id,
				...range,
			}),
		).rejects.toMatchObject(notFound);
		const foreign = createRouterClient(osWorkspacesContractRouter, {
			context: { ...context(env, OWNER), organizationId: "org-other" },
		});
		await expect(
			foreign.workspaces.changeRecords({ workspaceId: team.id, ...range }),
		).rejects.toMatchObject(notFound);
		expect(read).not.toHaveBeenCalled();
	});
	it("requires a read scope on a machine acting for a member", async () => {
		const env = createEnv();
		const { team } = await seed(env);
		const read = exportRuntime();
		const machine = (scopes: string[], actingFor: string | undefined = OWNER) =>
			createRouterClient(osWorkspacesContractRouter, {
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
		await expect(
			machine(["apps:write"]).workspaces.changeRecords({
				workspaceId: team.id,
				...range,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		for (const actingFor of ["", "outsider"])
			await expect(
				machine(["apps:read"], actingFor).workspaces.changeRecords({
					workspaceId: team.id,
					...range,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(read).not.toHaveBeenCalled();
		await expect(
			machine(["apps:read"]).workspaces.changeRecords({
				workspaceId: team.id,
				...range,
			}),
		).resolves.toMatchObject({ count: 1005 });
	});
	it("rejects invalid time ranges before reading the workspace runtime", async () => {
		const env = createEnv();
		const { team } = await seed(env);
		const read = exportRuntime();
		for (const times of [
			{ from: range.until, until: range.from },
			{ from: range.from, until: range.from },
			{ from: "yesterday", until: range.until },
		])
			await expect(
				member(env, OWNER).workspaces.changeRecords({
					workspaceId: team.id,
					...times,
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(read).not.toHaveBeenCalled();
	});
});

describe("a member's personal workspace", () => {
	it("lists current Work offer projects only when linked and the person can accept", async () => {
		const env = createEnv();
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
		await env.DB.batch([
			env.DB.prepare(
				"UPDATE organization_members SET user_id = 'canonical-robin' WHERE id = 'm-robin'",
			),
			...[
				[allowed, "Allowed", grant],
				[denied, "Denied", null],
				[unlinked, "Unlinked", grant],
			].map(([id, name, metadata]) =>
				env.DB.prepare(
					"INSERT INTO projects (id, org_id, key, name, metadata, created_at, updated_at) VALUES (?, 'org-1', ?, ?, ?, ?, ?)",
				).bind(id, name, name, metadata, now, now),
			),
			...[allowed, denied].map((id) =>
				env.DB.prepare(
					"INSERT INTO os_workspace_projects (id, organization_id, workspace_id, project_id, created_by_kind, created_by_id, created_at, updated_at) VALUES (?, 'org-1', ?, ?, 'user', ?, ?, ?)",
				).bind(crypto.randomUUID(), workspace.id, id, OWNER, now, now),
			),
		]);
		await expect(list()).resolves.toEqual({
			hasLinkedProjects: true,
			items: [{ id: allowed, name: "Allowed" }],
		});
		await env.DB.prepare(
			"UPDATE os_workspace_projects SET status = 'removed' WHERE project_id = ?",
		)
			.bind(allowed)
			.run();
		await expect(list()).resolves.toEqual({
			items: [],
			hasLinkedProjects: true,
		});
	});

	it("opens fresh chat in Chats even with an existing personal workspace choice", async () => {
		const env = createEnv();
		const owner = member(env, OWNER);
		const { workspace: scratch } = await owner.workspaces.create({
			name: "Scratch",
			visibility: "private",
		});
		await owner.workspaces.choosePersonal({ workspaceId: scratch.id });

		const { workspace, created } = await owner.workspaces.personal({
			create: true,
			defaultChats: true,
		});
		expect(created).toBe(true);
		expect(workspace).toMatchObject({ name: "Chats", visibility: "private" });
		await expect(
			owner.workspaces.personal({ create: false, defaultChats: true }),
		).resolves.toMatchObject({ workspace: { id: workspace!.id } });
		await expect(
			owner.workspaces.personal({ create: false }),
		).resolves.toMatchObject({ workspace: { id: scratch.id } });
	});

	it("is one nobody else can open, so the owner's own chat turn may read personal memory there", async () => {
		const env = createEnv();
		const owner = member(env, OWNER);
		// An older private workspace the owner shared is not their personal space.
		const { workspace: shared } = await owner.workspaces.create({
			name: "Shared with Kai",
			visibility: "private",
		});
		await env.DB.prepare(
			"INSERT INTO os_workspace_access_edges (id, organization_id, workspace_id, target_user_id, kind, edge_key, sharer_user_id, role, created_at) VALUES ('e-kai', 'org-1', ?, ?, 'user', 'direct', ?, 'build', '2026-11-01')",
		)
			.bind(shared.id, OTHER, OWNER)
			.run();
		const { workspace, created } = await owner.workspaces.personal({
			create: true,
		});
		expect(created).toBe(true);
		expect(workspace?.id).not.toBe(shared.id);
		// The chat socket records the turn under the id the presence read returns.
		const { userId: sender } = await getWorkspacePresenceIdentity(
			context(env, OWNER),
			workspace!.id,
		);
		const db = createDbQueryClient(env.DB);
		const scope = { organizationId: "org-1", workspaceId: workspace!.id };
		const [row, rows] = await Promise.all([
			getOsWorkspace(db, scope),
			loadOsWorkspacePermissionRows(db, { ...scope, collaborators: false }),
		]);
		const onlyOpenableBy = (userId: string) =>
			workspaceOnlyOpenableBy({
				userId,
				workspace: row!,
				edges: rows.edges,
				links: rows.links,
			});
		expect(onlyOpenableBy(sender)).toBe(true);
		expect(onlyOpenableBy(OTHER)).toBe(false);
		await expect(
			owner.workspaces.personal({ create: false }),
		).resolves.toMatchObject({ workspace: { id: workspace!.id } });
	});
});
