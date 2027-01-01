import { withCoreStore } from "@tedix/db/core-store/scope";
import { workspaceSessionAccess } from "../../services/os-workspace-session-access";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
/**
 * Share-links router: tenant binding, shown-once token contract, revocation,
 * and creator accountability — end to end against migrated Postgres, with
 * the redemption handler proving the minted token actually redeems.
 */

import { createRouterClient } from "@orpc/server";
import { CATALOG_SURFACE_ENTRY } from "@tedix/api-contract/schemas/os-catalog-surface";
import { organizationMembers } from "@tedix/db/schema-pg/tables/access";
import { kernelRuntimeRuns } from "@tedix/db/schema-pg/tables/kernel";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import {
	osShareLinkInvitees,
	osShareLinks,
	osShareSessions,
	osWorkspaceResources,
	osWorkspaces,
	workspaceOutputIndex,
} from "@tedix/db/schema-pg/tables/workspaces";
import { eq } from "drizzle-orm";
import {
	listUnreadOutputCommentNotices,
	markOutputCommentNoticesRead,
} from "@tedix/db/queries/output-comments";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	handleOsShareOpen,
	handleOsShareRedemption,
	handleOsShareSessionOutput,
	handleOsShareSessionRead,
	hashOsShareToken,
} from "../../lib/os-share-redemption";
import { bindTestContexts } from "../test-context";
import { osSharesContractRouter } from "./os-shares";
import { osWorkspacesContractRouter } from "./os-workspaces";
import { workspaceUnreadRouter } from "./workspace-unread";

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/os-shares",
	user: { permissions: ["os:read", "os:author", "os:admin"] },
	apiKey: { scopes: ["apps:read", "apps:write"] },
});

async function harness() {
	const { db, engine, url } = await createWorkspaceTestCore();
	// Share URLs name the organization's own OS host by slug.
	await engine.exec(
		"INSERT INTO organizations (id, name, slug, descope_tenant_id) VALUES ('org-1', 'First Org', 'first', 'tenant-1'), ('org-2', 'Second Org', 'second', 'tenant-2');",
	);
	await engine.exec(
		"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('share-author','org-1','user-1','author@example.test','admin','active')",
	);
	workspaceOutputFixture(db);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		OS_URL: "https://os.tedix.test",
		SECRETS_MASTER_KEY: "fixture-client-share-master-key",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
	const bindings = { env, db };
	const sharesAs = (organizationId: string, permissions?: string[]) =>
		createRouterClient(osSharesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: userContext({
				...bindings,
				organizationId,
				...(permissions && { permissions }),
			}),
		});
	return {
		...bindings,
		org1: sharesAs("org-1"),
		org2: sharesAs("org-2"),
		author: sharesAs("org-1", ["os:author"]),
		reader: sharesAs("org-1", ["os:read"]),
		machine: createRouterClient(osSharesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: apiKeyContext({ ...bindings, organizationId: "org-1" }),
		}),
		outputs: createRouterClient(osWorkspacesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: userContext({ ...bindings, organizationId: "org-1" }),
		}),
	};
}
type Harness = Awaited<ReturnType<typeof harness>>;

const allow = async () => true;

function rejects(call: Promise<unknown>, code: string) {
	return expect(call).rejects.toMatchObject({ code });
}

async function seedOutput(h: Harness, workspaceName = "Shared documents") {
	const { workspace } = await h.outputs.workspaces.create({
		name: workspaceName,
	});
	const { output } = await h.outputs.outputs.create({
		workspaceId: workspace.id,
		kind: "document",
		title: "Launch brief",
		content: { kind: "document", blocks: [] },
	});
	return { resourceType: "output" as const, resourceId: output.id };
}

async function seedShare(h: Harness) {
	const input = await seedOutput(h);
	return { input, ...(await h.org1.shares.create(input)) };
}

async function seedPrivateFileShare(h: Harness) {
	const input = await seedOutput(h);
	const { output } = await h.outputs.outputs.get({
		outputId: input.resourceId,
	});
	const { output: other } = await h.outputs.outputs.create({
		workspaceId: output.workspaceId!,
		kind: "document",
		title: "Salaries",
		content: { kind: "document", blocks: [] },
	});
	await h.db
		.update(osWorkspaces)
		.set({ visibility: "private", ownerUserId: "user-1" })
		.where(eq(osWorkspaces.id, output.workspaceId!));
	await h.db.insert(organizationMembers).values({
		id: "m-kai",
		organizationId: "org-1",
		userId: "kai-user",
		email: "kai@example.test",
		name: "Kai",
		role: "member",
		status: "active",
		kind: "human",
	});
	const { share } = await h.org1.shares.create({
		...input,
		access: "invited",
	});
	const shareId = share.id;
	await h.db
		.update(osShareLinks)
		.set({ standalone: true })
		.where(eq(osShareLinks.id, shareId));
	const allow = (fileRole: "view" | "comment" | "edit") =>
		h.org1.shares.invitees.add({
			shareId,
			email: "kai@example.test",
			fileRole,
		});
	return { input, output, other, shareId, allow };
}

async function seedApp(
	h: Harness,
	{
		name = "Launch dashboard",
		entry = "ui://widgets/mcp-app/tedix/r/launch.html",
		capabilities = ["metrics.read"],
	} = {},
) {
	const { workspace } = await h.outputs.workspaces.create({
		name: "Launch workspace",
	});
	const { gadget } = await h.outputs.gadgets.create({
		workspaceId: workspace.id,
		name,
	});
	const { revision } = await h.outputs.gadgets.revise({
		workspaceId: workspace.id,
		gadgetId: gadget.id,
		manifest: { entry, capabilities },
	});
	const app = { resourceType: "gadget", resourceId: gadget.id } as const;
	return { workspace, gadget, revision, app };
}

type Authorize = typeof allow;

async function openSession(h: Harness, token: string, a?: Authorize) {
	const response = await handleOsShareRedemption(h.db, token, a);
	return ((await response.json()) as { sessionToken: string }).sessionToken;
}

const redeemStatus = async (h: Harness, token: string, a?: Authorize) =>
	(await handleOsShareRedemption(h.db, token, a)).status;

const sessionStatus = async (h: Harness, session: string, a?: Authorize) =>
	(await handleOsShareSessionRead(h.db, session, a)).status;

type UpdateInput = Parameters<Harness["org1"]["shares"]["update"]>[0];

function updater(h: Harness, shareId: string) {
	return (patch: Omit<UpdateInput, "shareId">) =>
		h.org1.shares.update({ shareId, ...patch });
}

async function openStatus(h: Harness, publicId: string) {
	return (await handleOsShareOpen(h.db, publicId, "tenant-1")).status;
}

describe("verb matrix", () => {
	it("os:author mints and revokes links, os:read lists them, and neither crosses over", async () => {
		const h = await harness();
		const input = await seedOutput(h);

		const { share } = await h.author.shares.create(input);
		await expect(h.reader.shares.list(input)).resolves.toMatchObject({
			items: [{ id: share.id }],
		});
		await rejects(h.reader.shares.create(input), "FORBIDDEN");
		await rejects(h.reader.shares.revoke({ shareId: share.id }), "FORBIDDEN");
		await rejects(h.author.shares.list(input), "FORBIDDEN");
		await expect(
			h.author.shares.revoke({ shareId: share.id }),
		).resolves.toMatchObject({ share: { revokedAt: expect.any(String) } });
	});
});

describe("shares.create", () => {
	let h: Harness;
	let input: Awaited<ReturnType<typeof seedOutput>>;
	beforeEach(async () => {
		h = await harness();
		input = await seedOutput(h);
	});

	it.each([
		["Maya Chen", "Maya Chen"],
		[null, null],
		["Maya <maya@example.test>", null],
	])(
		"previews the public sender and returns the same attribution signed out for %s",
		async (name, expected) => {
			await h.db
				.update(organizationMembers)
				.set({ name, email: "maya@example.test" })
				.where(eq(organizationMembers.id, "share-author"));
			expect((await h.org1.shares.list(input)).publicFileSenderName).toBe(
				expected,
			);
			const { share } = await h.org1.shares.create({
				...input,
				access: "anyone_with_link",
			});
			const opened = await handleOsShareOpen(h.db, share.publicId, "tenant-1");
			const body = await opened.json();
			expect(body).toMatchObject({
				organization: { name: "First Org" },
				share: { sharedByName: expected, effectiveRole: "viewer" },
			});
			expect(JSON.stringify(body)).not.toContain("maya@example.test");
		},
	);

	it("mints a viewer link, returns the plaintext once, persists only the hash", async () => {
		const { share, token } = await h.org1.shares.create(input);
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(share).toMatchObject({
			organizationId: "org-1",
			role: "viewer",
			createdByKind: "user",
			createdById: "user-1",
		});
		// The wire share never carries token material.
		expect(JSON.stringify(share)).not.toContain(token);
		expect(JSON.stringify(share)).not.toContain(await hashOsShareToken(token));
		// And the minted token actually redeems through the public handler.
		const redeemed = await handleOsShareRedemption(h.db, token);
		expect(redeemed.status).toBe(200);
		expect(await redeemed.json()).toMatchObject({
			share: { role: "viewer", effectiveRole: "viewer" },
			resource: {
				type: "output",
				output: { id: input.resourceId, title: "Launch brief" },
				revision: { revision: 1 },
			},
			sessionToken: expect.any(String),
		});
	});

	it("waits for review when the Home run that saved the version read sensitive data", async () => {
		const outputId = input.resourceId;
		// The workspace stores the document; read its current version from there.
		const { output } = await h.outputs.outputs.get({ outputId });
		const revisionId = output!.currentRevisionId!;
		const runs = kernelRuntimeRuns;
		await h.db.insert(runs).values({
			id: "home-author",
			organizationId: "org-1",
			conversationId: "conv-1",
			status: "completed",
			createdAt: "2026-10-27",
			updatedAt: "2026-10-27",
			metadata: { kernelOutputReceipt: { outputId, revisionId } },
			outputRevisionId: revisionId,
			sensitiveDataLatch: {
				version: 1,
				latchedAt: "2026-10-27T10:00:00.000Z",
				source: {
					appSlug: "hr",
					toolId: "list_salaries",
					connectionProviderId: "hr-system",
					reason: "connection_restricted",
				},
			},
		});
		await expect(h.org1.shares.create(input)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("clear_run_sensitive_data_latch"),
		});
		await h.db
			.update(runs)
			.set({ sensitiveDataLatch: null })
			.where(eq(runs.id, "home-author"));
		await expect(h.org1.shares.create(input)).resolves.toMatchObject({
			share: { resourceId: outputId },
		});
	});

	it("refuses a foreign org's output and a past expiry; records machine principals as service", async () => {
		await rejects(h.org2.shares.create(input), "NOT_FOUND");
		const past = "2020-01-01T00:00:00.000Z";
		await rejects(
			h.org1.shares.create({ ...input, expiresAt: past }),
			"BAD_REQUEST",
		);
		const future = "2099-01-01T00:00:00.000Z";
		await expect(
			h.machine.shares.create({ ...input, expiresAt: future }),
		).resolves.toMatchObject({
			share: {
				expiresAt: future,
				createdByKind: "service",
				createdById: "key-1",
			},
		});
	});
});

describe("shares.list", () => {
	it("lists the output's links org-scoped, including revoked ones", async () => {
		const h = await harness();
		const input = await seedOutput(h);
		const first = await h.org1.shares.create(input);
		await h.org1.shares.create(input);
		await h.org1.shares.revoke({ shareId: first.share.id });

		const { items } = await h.org1.shares.list(input);
		expect(items).toHaveLength(2);
		expect(
			items.filter((item) => item.revokedAt !== null).map((item) => item.id),
		).toEqual([first.share.id]);
		await rejects(h.org2.shares.list(input), "NOT_FOUND");
	});

	it("says an app that does not run its own code needs sign-in, and what a workspace link leaves out", async () => {
		const h = await harness();
		const { workspace, app } = await seedApp(h, {
			name: "Skill app",
			entry: "share-test-skill",
			capabilities: [],
		});
		const appNotes = await h.org1.shares.list(app);
		expect(appNotes.guestRefusal).toEqual({ reason: "not_runtime_app" });
		expect(appNotes.guestLimits).toBeUndefined();
		const space = await h.org1.shares.list({
			resourceType: "workspace",
			resourceId: workspace.id,
		});
		expect(space.guestLimits).toEqual({
			hiddenFiles: 0,
			appsNeedingSignIn: 1,
		});
		expect(space.guestRefusal).toBeUndefined();
		// Server and dialog agree: a signed-out visitor gets the same 404.
		const { token } = await h.org1.shares.create({
			...app,
			role: "use",
			access: "anyone_with_link",
			revisionMode: "living",
		});
		expect(await redeemStatus(h, token)).toBe(404);
	});
});

describe("shares.revoke", () => {
	it("kills redemption and live sessions, is idempotent, and stays tenant-bound", async () => {
		const h = await harness();
		const { share, token } = await seedShare(h);
		const shareId = share.id;
		const sessionToken = await openSession(h, token);
		await openSession(h, token);

		await rejects(h.org2.shares.revoke({ shareId }), "NOT_FOUND");
		expect(await sessionStatus(h, sessionToken)).toBe(200);
		await expect(
			h.org1.shares.previewRevoke({ shareId }),
		).resolves.toMatchObject({ activeSessionCount: 2 });

		const revoked = await h.org1.shares.revoke({ shareId });
		expect(revoked).toMatchObject({
			share: { revokedAt: expect.any(String) },
			revokedSessionCount: 2,
		});
		expect(await redeemStatus(h, token)).toBe(404);
		expect(await sessionStatus(h, sessionToken)).toBe(404);

		// Idempotent: a second revoke keeps the original timestamp.
		const again = await h.org1.shares.revoke({ shareId });
		expect(again.share.revokedAt).toBe(revoked.share.revokedAt);
	});

	it("deletes a live link permanently, keeping it tenant-bound and preserving the audit id", async () => {
		const h = await harness();
		const { share, input } = await seedShare(h);
		const shareId = share.id;
		const outputId = input.resourceId;

		await expect(h.outputs.outputs.archive({ outputId })).rejects.toMatchObject(
			{ code: "CONFLICT", cause: { code: "ROW_IN_USE" } },
		);
		await rejects(h.outputs.outputs.delete({ outputId }), "CONFLICT");
		// Deleting a still-live link revokes it on the way out; the row is gone
		// for good, unlike turning the link off.
		await rejects(h.org2.shares.delete({ shareId }), "NOT_FOUND");
		await expect(h.org1.shares.delete({ shareId })).resolves.toEqual({
			deleted: true,
		});
		await rejects(h.org1.shares.previewRevoke({ shareId }), "NOT_FOUND");
		await h.outputs.outputs.archive({ outputId });
		await expect(h.outputs.outputs.delete({ outputId })).resolves.toEqual({
			deleted: true,
			title: "Launch brief",
		});
	});
});

describe("governed resource roles and revision modes", () => {
	it("captures the source sheet revision when sharing a saved dashboard", async () => {
		const h = await harness();
		const { workspace, gadget, app } = await seedApp(h);
		const content = {
			kind: "sheet" as const,
			columns: ["Total"],
			rows: [[220]],
		};
		const { output, revision: saved } = await h.outputs.outputs.create({
			workspaceId: workspace.id,
			kind: "sheet",
			title: "Totals",
			content,
		});
		await h.db
			.update(osWorkspaceResources)
			.set({ slot: "totals" })
			.where(eq(osWorkspaceResources.providerResourceId, output.id));
		const { revision } = await h.outputs.gadgets.revise({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: {
				entry: CATALOG_SURFACE_ENTRY,
				capabilities: [],
				config: {
					version: 1,
					dataSources: { totals: { slot: "totals" } },
					root: "label",
					elements: { label: { type: "Text", text: "Totals" } },
				},
			},
		});
		const { token } = await h.org1.shares.create({
			...app,
			access: "organization",
			role: "use",
			revisionMode: "pinned",
			pinnedRevisionId: revision.id,
		});
		await h.outputs.outputs.revise({
			outputId: output.id,
			content: { ...content, rows: [[812]] },
		});
		const identify = async () => ({
			userId: "user-1",
			email: "author@example.test",
		});
		const opened = await handleOsShareRedemption(h.db, token, allow, identify);
		expect(opened.status).toBe(200);
		expect(await opened.json()).toMatchObject({
			resource: { sheetRevisions: { totals: saved.id } },
		});
	});

	it("mints pinned build Gadget links, restricts them only downward, and rejects invalid role shapes", async () => {
		const h = await harness();
		const { revision, app } = await seedApp(h);
		const build = await h.org1.shares.create({
			...app,
			role: "build",
			revisionMode: "pinned",
			pinnedRevisionId: revision.id,
		});
		expect(build.share).toMatchObject({
			role: "build",
			revisionMode: "pinned",
			pinnedRevisionId: revision.id,
		});
		const sessionToken = await openSession(h, build.token, allow);
		// Untyped so the contract's refusal of a null (clearing) role is reachable.
		const restrict = (maxRole: unknown, reason: string) =>
			(h.org1.shares.restrict as (input: unknown) => Promise<unknown>)({
				shareId: build.share.id,
				maxRole,
				reason,
			});
		await expect(
			restrict("use", "Sensitive observation"),
		).resolves.toMatchObject({
			share: { policyMaxRole: "use" },
			revokedSessionCount: 1,
		});
		expect(await sessionStatus(h, sessionToken, allow)).toBe(404);
		await rejects(restrict("build", "Attempted widening"), "CONFLICT");
		await rejects(restrict(null, "Attempted clear"), "BAD_REQUEST");
		await rejects(
			h.org1.shares.create({ ...app, role: "viewer", revisionMode: "living" }),
			"BAD_REQUEST",
		);
		await rejects(
			h.org1.shares.create({
				resourceType: "output",
				resourceId: crypto.randomUUID(),
				role: "build",
				revisionMode: "living",
			}),
			"BAD_REQUEST",
		);
	});

	it("freezes a pinned workspace snapshot while canonical state evolves", async () => {
		const h = await harness();
		const { workspace } = await seedApp(h, { name: "First Gadget" });
		const { token } = await h.org1.shares.create({
			resourceType: "workspace",
			resourceId: workspace.id,
			role: "use",
			revisionMode: "pinned",
		});
		await h.outputs.gadgets.create({
			workspaceId: workspace.id,
			name: "Second Gadget",
		});
		const body = (await (
			await handleOsShareRedemption(h.db, token, allow)
		).json()) as { resource: { gadgets: Array<{ name: string }> } };
		expect(body.resource.gadgets.map((gadget) => gadget.name)).toEqual([
			"First Gadget",
		]);
	});
});

describe("shares.update", () => {
	it.each(["tedi", "external_agent", "apikey"] as const)(
		"requires admin authority for %s audience changes",
		async (kind) => {
			const h = await harness();
			const { share } = await seedShare(h);
			const members = organizationMembers;
			await h.db.insert(members).values({
				id: "viewer",
				organizationId: "org-1",
				userId: "viewer",
				email: "viewer@example.test",
				role: "viewer",
				status: "active",
			});
			await h.db.insert(tedis).values({
				runtimeProfileId: "fixture-runtime",
				id: "tedi-viewer",
				organizationId: "org-1",
				name: "Viewer",
				slug: "viewer",
				scope: "personal",
				ownerUserId: "viewer",
				status: "active",
			});
			const context = apiKeyContext({ env: h.env, db: h.db });
			if (kind === "tedi") {
				context.authType = "tedi";
				context.tediId = "tedi-viewer";
				context.tediScopes = ["apps:write"];
			} else if (kind === "external_agent") {
				context.externalAgentPrincipalId = "external-1";
			}
			const caller = createRouterClient(osSharesContractRouter, {
				context,
				interceptors: [workspaceTestRequest],
			});
			await rejects(
				caller.shares.update({ shareId: share.id, access: "organization" }),
				"FORBIDDEN",
			);
			await rejects(
				caller.shares.invitees.add({
					shareId: share.id,
					email: "guest@example.test",
				}),
				"FORBIDDEN",
			);
			await rejects(caller.shares.delete({ shareId: share.id }), "FORBIDDEN");
			expect((await h.db.select().from(osShareLinks))[0]?.access).toBe(
				"anyone_with_link",
			);
			expect(await h.db.select().from(osShareLinkInvitees)).toHaveLength(0);
			if (kind === "tedi") {
				await h.db
					.update(members)
					.set({ role: "admin" })
					.where(eq(members.id, "viewer"));
				await expect(
					caller.shares.update({ shareId: share.id, access: "organization" }),
				).resolves.toMatchObject({ share: { access: "organization" } });
			}
		},
	);

	it("lets only an invite-only link to one app carry edit, on create and on every change", async () => {
		const h = await harness();
		const { workspace, app } = await seedApp(h, { capabilities: [] });
		for (const refused of [
			{ ...app, role: "edit" },
			{ ...app, role: "edit", access: "organization" },
			{
				resourceType: "workspace",
				resourceId: workspace.id,
				role: "edit",
				access: "invited",
			},
		] as const)
			await rejects(h.org1.shares.create(refused), "BAD_REQUEST");
		const { share } = await h.org1.shares.create({
			...app,
			role: "edit",
			access: "invited",
		});
		expect(share).toMatchObject({ role: "edit", access: "invited" });
		const update = updater(h, share.id);
		// Opening it to more people is refused while it still lets people edit.
		for (const access of ["anyone_with_link", "organization"] as const)
			await rejects(update({ access }), "BAD_REQUEST");
		await expect(
			update({ access: "anyone_with_link", role: "use" }),
		).resolves.toMatchObject({
			share: { role: "use", access: "anyone_with_link" },
		});
		// And a link open to anyone cannot be given edit.
		await rejects(update({ role: "edit" }), "BAD_REQUEST");
		await expect(
			update({ role: "edit", access: "invited" }),
		).resolves.toMatchObject({ share: { role: "edit", access: "invited" } });
	});

	it("edits note, expiry and role in place; only admins may, and narrowing ends sessions", async () => {
		const h = await harness();
		const { app } = await seedApp(h);
		const { share, token } = await h.org1.shares.create({
			...app,
			role: "build",
			revisionMode: "living",
			note: "For the launch team",
		});
		const update = updater(h, share.id);
		await rejects(
			h.author.shares.update({ shareId: share.id, note: "Mine now" }),
			"FORBIDDEN",
		);
		await rejects(
			h.org2.shares.update({ shareId: share.id, note: "Elsewhere" }),
			"NOT_FOUND",
		);
		const sessionToken = await openSession(h, token, allow);

		// A note-only edit keeps live sessions and the same link.
		const renamed = await update({ note: "Launch reviewers" });
		expect(renamed).toMatchObject({
			share: { id: share.id, note: "Launch reviewers", role: "build" },
			revokedSessionCount: 0,
		});
		expect(renamed).not.toHaveProperty("token");
		expect(await sessionStatus(h, sessionToken, allow)).toBe(200);

		const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
		await expect(
			update({ role: "use", expiresAt, note: null }),
		).resolves.toMatchObject({
			share: { role: "use", note: null, expiresAt },
			revokedSessionCount: 1,
		});
		expect(await sessionStatus(h, sessionToken, allow)).toBe(404);
		// The same token still redeems, now at the narrowed role.
		expect(await redeemStatus(h, token, allow)).toBe(200);

		await rejects(update({ role: "viewer" }), "BAD_REQUEST");
		await rejects(
			update({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
			"BAD_REQUEST",
		);
		await expect(update({ expiresAt: null })).resolves.toMatchObject({
			share: { expiresAt: null },
		});
	});

	it("returns the permanent address, changes the audience in place, and tightening ends sessions", async () => {
		const h = await harness();
		const { share, token } = await seedShare(h);
		const update = updater(h, share.id);
		expect(share.publicId).toMatch(/^[A-Za-z0-9]{22}$/);
		expect(share).toMatchObject({
			access: "anyone_with_link",
			url: `https://first.os.tedix.test/s/${share.publicId}/launch-brief`,
			disabledAt: null,
		});
		// Output links stay viewer-only.
		await rejects(update({ role: "use" }), "BAD_REQUEST");
		const opened = (await (
			await handleOsShareOpen(h.db, share.publicId, "tenant-1")
		).json()) as { sessionToken: string; share: { publicId: string } };
		expect(opened.share.publicId).toBe(share.publicId);
		// The old token still redeems and names the same permanent id.
		await expect(
			(await handleOsShareRedemption(h.db, token)).json(),
		).resolves.toMatchObject({ share: { publicId: share.publicId } });

		await expect(update({ access: "organization" })).resolves.toMatchObject({
			share: {
				publicId: share.publicId,
				url: share.url,
				access: "organization",
			},
			revokedSessionCount: 2,
		});
		expect(await sessionStatus(h, opened.sessionToken)).toBe(404);
		// The same address now asks visitors to sign in.
		await expect(
			(await handleOsShareOpen(h.db, share.publicId, "tenant-1")).json(),
		).resolves.toMatchObject({ needsSignIn: true, access: "organization" });
		// Widening back cuts nobody off.
		await expect(update({ access: "anyone_with_link" })).resolves.toMatchObject(
			{
				share: { access: "anyone_with_link" },
				revokedSessionCount: 0,
			},
		);
	});
});

it("returns conflicts when editing or adding an invitee to a revoked link", async () => {
	const h = await harness();
	const input = await seedOutput(h);
	const { share } = await h.org1.shares.create({ ...input, access: "invited" });
	const shareId = share.id;
	await h.org1.shares.revoke({ shareId });

	await rejects(h.org1.shares.update({ shareId, note: "Updated" }), "CONFLICT");
	await rejects(
		h.org1.shares.setDisabled({ shareId, disabled: false }),
		"CONFLICT",
	);
	await rejects(
		h.org1.shares.invitees.add({ shareId, email: "kai@example.test" }),
		"CONFLICT",
	);
});

describe("shared file archive", () => {
	it("archives a confirmed folder subtree and restores its files in place while leaving refused and older files alone", async () => {
		const h = await harness();
		const outputs = h.outputs.outputs;
		const { workspace } = await h.outputs.workspaces.create({
			name: "Folder archive",
		});
		const workspaceId = workspace.id;
		const path = "Reports_2026";
		const subfolder = `${path}/December`;
		async function file(title: string, folderPath: string) {
			const { output } = await outputs.create({
				workspaceId,
				kind: "document",
				title,
			});
			await outputs.setFolder({ outputId: output.id, folderPath });
			return output.id;
		}
		const parent = await file("Parent file", path);
		const child = await file("Child file", subfolder);
		const shared = await file("Shared file", subfolder);
		const older = await file("Already archived", path);
		const similar = await file("Similar path", `${path}-other`);
		await outputs.archive({ outputId: older });
		await h.org1.shares.create({ resourceType: "output", resourceId: shared });
		expect(await outputs.listFolders({ workspaceId, path })).toMatchObject({
			fileCount: 3,
		});
		await rejects(
			outputs.archive({ folder: { workspaceId, path, expectedCount: 2 } }),
			"CONFLICT",
		);
		const result = await outputs.archive({
			folder: { workspaceId, path, expectedCount: 3 },
		});
		if (!("applied" in result))
			throw new Error("Expected folder archive results");
		const appliedIds = result.applied.map(({ output }) => output.id);
		expect(new Set(appliedIds)).toEqual(new Set([parent, child]));
		expect(result.refused).toMatchObject([
			{ outputId: shared, data: { code: "ROW_IN_USE" } },
		]);
		const archiveId = result.applied[0]!.output.folderArchive!.id;
		const { files } = await outputs.previewArchivedFolder({
			workspaceId,
			archiveId,
		});
		expect(new Set(files.map(({ id }) => id))).toEqual(
			new Set([parent, child]),
		);
		await expect(
			outputs.restore({
				folder: {
					workspaceId,
					archiveId,
					files: files.map(({ id, revisionId, updatedAt }) => ({
						id,
						revisionId,
						updatedAt,
					})),
				},
			}),
		).resolves.toMatchObject({ refused: [] });
		for (const [outputId, folderPath, status] of [
			[parent, path, "active"],
			[child, subfolder, "active"],
			[shared, subfolder, "active"],
			[older, path, "archived"],
			[similar, `${path}-other`, "active"],
		]) {
			expect((await outputs.get({ outputId: outputId! })).output).toMatchObject(
				{ folderPath, status },
			);
		}
	});

	it("names active links in batch refusals and accepts confirmation for the refused file", async () => {
		const h = await harness();
		const { input, token } = await seedShare(h);
		const sharedId = input.resourceId;
		const { resourceId: unsharedId } = await seedOutput(
			h,
			"Unshared documents",
		);
		expect(await redeemStatus(h, token)).toBe(200);

		await expect(
			h.outputs.outputs.archive({ outputIds: [sharedId, unsharedId] }),
		).resolves.toMatchObject({
			applied: [{ output: { id: unsharedId, status: "archived" } }],
			refused: [
				{
					outputId: sharedId,
					data: {
						code: "ROW_IN_USE",
						dependents: [
							{ key: "shares:active", label: "Has 1 active share link" },
						],
					},
				},
			],
		});
		await expect(
			h.outputs.outputs.archive({
				outputId: sharedId,
				acknowledgeDependents: ["shares:active"],
			}),
		).resolves.toMatchObject({ output: { status: "archived" } });
		expect(await redeemStatus(h, token)).toBe(404);
	});

	it("archives without confirmation when the remaining links are off or expired", async () => {
		const h = await harness();
		const { share, input } = await seedShare(h);
		const { share: expired } = await h.org1.shares.create(input);
		await h.db
			.update(osShareLinks)
			.set({ expiresAt: "2000-01-01T00:00:00.000Z" })
			.where(eq(osShareLinks.id, expired.id));
		await h.org1.shares.setDisabled({ shareId: share.id, disabled: true });

		await expect(
			h.outputs.outputs.archive({ outputId: input.resourceId }),
		).resolves.toMatchObject({ output: { status: "archived" } });
	});
});

describe("shares.setDisabled", () => {
	it("turns a link off and back on at the same address, and authors may", async () => {
		const h = await harness();
		const { share, token, input } = await seedShare(h);
		const shareId = share.id;
		const sessionToken = await openSession(h, token);

		await expect(
			h.author.shares.setDisabled({ shareId, disabled: true }),
		).resolves.toMatchObject({
			share: { disabledAt: expect.any(String), revokedAt: null },
			revokedSessionCount: 1,
		});
		// Off ends redemption and live sessions, but the address stays reserved.
		expect(await redeemStatus(h, token)).toBe(404);
		expect(await sessionStatus(h, sessionToken)).toBe(404);
		expect(await openStatus(h, share.publicId)).toBe(404);
		const { items } = await h.org1.shares.list(input);
		expect(items[0]).toMatchObject({
			id: share.id,
			publicId: share.publicId,
			url: share.url,
		});

		// Back on revives the same address and id; only the id resolves it.
		await expect(
			h.org1.shares.setDisabled({ shareId, disabled: false }),
		).resolves.toMatchObject({
			share: { publicId: share.publicId, disabledAt: null },
			revokedSessionCount: 0,
		});
		expect(await openStatus(h, share.publicId)).toBe(200);
		expect(await openStatus(h, `${share.publicId}/anything`)).toBe(404);

		// Deleted links cannot come back.
		await h.org1.shares.delete({ shareId });
		await rejects(
			h.org1.shares.setDisabled({ shareId, disabled: false }),
			"NOT_FOUND",
		);
	});
});

describe("shares.invitees", () => {
	it("admins keep an invite list that decides who an invited link admits", async () => {
		const h = await harness();
		const input = await seedOutput(h);
		await h.db.insert(organizationMembers).values({
			id: "m-kai",
			organizationId: "org-2",
			userId: "kai-user",
			email: "kai@example.test",
			name: "Kai",
			role: "member",
			status: "active",
			kind: "human",
		});
		const { share } = await h.org1.shares.create({
			...input,
			access: "invited",
		});
		const shareId = share.id;
		await rejects(
			h.author.shares.invitees.add({ shareId, email: "kai@example.test" }),
			"FORBIDDEN",
		);
		await rejects(h.org2.shares.invitees.list({ shareId }), "NOT_FOUND");

		// A known Tedix person is bound by user id as well; emails are lowercased.
		const { invitee } = await h.org1.shares.invitees.add({
			shareId,
			email: "Kai@Example.test",
		});
		expect(invitee).toMatchObject({
			shareLinkId: shareId,
			email: "kai@example.test",
			userId: "kai-user",
			name: "Kai",
			addedByKind: "user",
			addedById: "user-1",
		});
		const { invitee: again } = await h.org1.shares.invitees.add({
			shareId,
			email: "kai@example.test",
		});
		expect(again.id).toBe(invitee.id);
		const { invitee: outsider } = await h.org1.shares.invitees.add({
			shareId,
			email: "someone@else.test",
		});
		expect(outsider).toMatchObject({ userId: null, name: null });
		await expect(
			h.org1.shares.invitees.list({ shareId }),
		).resolves.toMatchObject({
			items: [{ id: invitee.id }, { id: outsider.id }],
		});

		const openAs = (identify: Parameters<typeof handleOsShareOpen>[4]) =>
			handleOsShareOpen(h.db, share.publicId, "tenant-1", undefined, identify);
		const asKai = async () => ({ userId: "kai-user", email: null });
		const challenge = await openAs(async () => ({
			userId: "stranger",
			email: "stranger@else.test",
		}));
		expect(challenge.status).toBe(200);
		const prompt = await challenge.json();
		expect(prompt).toMatchObject({ needsSignIn: false, needsEmailCode: true });
		expect(prompt).not.toHaveProperty("resource");
		expect(prompt).not.toHaveProperty("sessionToken");
		expect(await h.db.select().from(osShareSessions)).toEqual([]);
		const opened = await openAs(asKai);
		expect(opened.status).toBe(200);
		const { sessionToken } = (await opened.json()) as { sessionToken: string };

		const remove = { shareId, inviteeId: invitee.id };
		await expect(h.org1.shares.invitees.remove(remove)).resolves.toEqual({
			removed: true,
		});
		await expect(h.org1.shares.invitees.remove(remove)).resolves.toEqual({
			removed: false,
		});
		expect(
			(await handleOsShareSessionRead(h.db, sessionToken, undefined, asKai))
				.status,
		).toBe(404);
		await expect(
			h.org1.shares.invitees.list({ shareId }),
		).resolves.toMatchObject({ items: [{ id: outsider.id }] });
	});

	it("shares with one person by name, asks when a name fits two, and takes it back", async () => {
		const h = await harness();
		const input = await seedOutput(h);
		const people = [
			["org-1", "Kai Berg", "kai.berg@example.test"],
			["org-1", "Kai Holm", "kai.holm@example.test"],
			["org-1", "Joanna Lind", "joanna@example.test"],
			["org-2", "Mira Dahl", "mira@elsewhere.test"],
		] as const;
		await h.db.insert(organizationMembers).values(
			people.map(([organizationId, name, email]) => ({
				id: email,
				organizationId,
				userId: email,
				email,
				name,
				role: "member" as const,
				status: "active" as const,
				kind: "human" as const,
			})),
		);
		const { people: named, list } = h.org1.shares;
		const add = (person: string, fileRole?: "view" | "edit") =>
			named.add({ ...input, person, fileRole });

		await rejects(
			h.author.shares.people.add({ ...input, person: "Kai Berg" }),
			"FORBIDDEN",
		);
		expect(await add("Kai")).toEqual({
			status: "which_person",
			people: [
				{ name: "Kai Berg", email: "kai.berg@example.test" },
				{ name: "Kai Holm", email: "kai.holm@example.test" },
			],
		});
		// A name that only nearly fits is asked about, never shared.
		expect(await add("Anna")).toMatchObject({ status: "which_person" });
		await rejects(add("mira@elsewhere.test"), "NOT_FOUND");
		expect((await list(input)).items).toEqual([]);

		const note = "x".repeat(500);
		await rejects(
			named.add({ ...input, person: "Kai Berg", note: `${note}!` }),
			"BAD_REQUEST",
		);
		const added = await named.add({
			...input,
			person: "kai berg",
			fileRole: "edit",
			note,
		});
		expect(added).toMatchObject({
			status: "added",
			invitee: { userId: "kai.berg@example.test", fileRole: "edit" },
		});
		await add("kai.holm@example.test");
		const { listSharesReceived } =
			await import("@tedix/db/queries/shares-received");
		const inbox = (userId: string) =>
			listSharesReceived(
				h.db,
				{
					organizationId: "org-1",
					userId,
					readerIds: [userId],
				},
				{ limit: 10, unreadOnly: true },
			);
		expect(await inbox("kai.berg@example.test")).toMatchObject([{ note }]);
		expect(await inbox("kai.holm@example.test")).toMatchObject([
			{ note: null },
		]);
		const { items } = await list(input);
		expect(items).toMatchObject([{ access: "invited" }]);

		expect(await named.remove({ ...input, person: "Kai" })).toMatchObject({
			status: "which_person",
		});
		expect(await named.remove({ ...input, person: "Berg" })).toMatchObject({
			status: "removed",
			email: "kai.berg@example.test",
		});
		expect(
			(await h.org1.shares.invitees.list({ shareId: items[0]!.id })).items,
		).toMatchObject([{ email: "kai.holm@example.test", fileRole: "view" }]);
	});

	it("keeps an open page open when it refreshes right after a save", async () => {
		const h = await harness();
		const { input, token } = await seedShare(h);
		const session = await openSession(h, token);
		// The index by revision follows a save a moment later.
		await h.db
			.update(workspaceOutputIndex)
			.set({ revisionId: crypto.randomUUID() })
			.where(eq(workspaceOutputIndex.outputId, input.resourceId));
		expect(await sessionStatus(h, session)).toBe(200);
	});

	it("admits a colleague to the live document only while they can edit it", async () => {
		const h = await harness();
		const { input, output, other, shareId, allow } =
			await seedPrivateFileShare(h);
		const outputId = input.resourceId;
		const liveAccess = async (
			target: { organizationId: string; outputId: string } | undefined,
		) => {
			const response = await withCoreStore(h.env, () =>
				workspaceSessionAccess(
					new Request("https://api/__internal/workspace-session-access", {
						method: "POST",
						body: JSON.stringify({
							workspaceId: output.workspaceId,
							userIds: ["kai-user"],
							...(target && { document: target, includeNames: true }),
						}),
					}),
					h.env,
				),
			);
			return response.json();
		};
		const target = { organizationId: "org-1", outputId };
		await allow("edit");
		expect(await liveAccess(target)).toEqual({
			roles: { "kai-user": "build" },
			names: { "kai-user": "Kai" },
		});
		expect(await liveAccess({ ...target, outputId: other.id })).toEqual({
			roles: {},
		});
		expect(await liveAccess({ ...target, organizationId: "org-2" })).toEqual({
			roles: {},
		});
		expect(await liveAccess(undefined)).toEqual({
			roles: { "kai-user": null },
		});

		await allow("view");
		expect(await liveAccess(target)).toEqual({ roles: {} });
		await allow("edit");
		await h.org1.shares.setDisabled({ shareId, disabled: true });
		expect(await liveAccess(target)).toEqual({ roles: {} });
	});

	it("lets a colleague comment on or edit one file, and nothing else in its workspace", async () => {
		const h = await harness();
		const { input, output, other, shareId, allow } =
			await seedPrivateFileShare(h);
		const kai = createRouterClient(osWorkspacesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: userContext({
				...h,
				organizationId: "org-1",
				sub: "kai-user",
				userId: "kai-user",
				permissions: ["os:read", "os:author"],
			}),
		}).outputs;
		const outputId = input.resourceId;
		const save = (id = outputId) =>
			kai.revise({
				outputId: id,
				content: {
					kind: "document",
					blocks: [{ type: "paragraph", text: "Changed" }],
				},
			});

		await allow("view");
		await rejects(kai.get({ outputId }), "NOT_FOUND");
		await rejects(save(), "NOT_FOUND");

		await allow("comment");
		expect(
			await kai.get({ outputId, includeSuggestionAuthorName: true }),
		).toMatchObject({
			output: { title: "Launch brief" },
			suggestionAuthorName: "Kai",
		});
		await rejects(save(), "NOT_FOUND");
		// Commenting includes suggesting: their own suggestions and nothing else.
		const { you } = await kai.listComments({ outputId });
		expect(you?.name).toBe("Kai");
		const line = (...content: object[]) => ({
			type: "doc",
			content: [{ type: "paragraph", content }],
		});
		const added = (text: string, who: object) => ({
			type: "text",
			text,
			marks: [
				{
					type: "suggestInsert",
					attrs: { ...who, at: "2026-12-01T10:00:00Z" },
				},
			],
		});
		const plain = { type: "text", text: "Ship" };
		await h.outputs.outputs.revise({
			outputId,
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "Ship" }],
				richText: line(plain),
			} as never,
		});
		const suggest = (
			value: object | null,
			baseRevision: number,
			suggesting = true,
		) =>
			kai.patch({
				outputId,
				baseRevision,
				suggesting,
				autosave: true,
				patch: {
					kind: "document",
					ops: [{ op: "set", path: ["suggested"], value }],
				} as never,
			});
		const soon = line(plain, added(" soon", you!));
		await rejects(suggest(soon, 2, false), "NOT_FOUND");
		for (const refused of [
			line({ type: "text", text: "Ship" }, { ...plain, text: " it" }),
			line(plain, added(" soon", { by: "someone else", name: "Bo" })),
			line(plain, added(" soon", { ...you, name: "The boss" })),
		])
			await rejects(suggest(refused, 2), "FORBIDDEN");
		const maker = { organizationId: "org-1", userId: "user-1" };
		await h.db
			.update(organizationMembers)
			.set({ name: "Mira", email: "maker@example.test", role: "member" })
			.where(eq(organizationMembers.id, "share-author"));
		const notices = () => listUnreadOutputCommentNotices(h.db, maker, 10);
		const inbox = createRouterClient(workspaceUnreadRouter, {
			interceptors: [workspaceTestRequest],
			context: userContext({ ...h, ...maker, sub: "user-1" }),
		});
		const workspaceId = output.workspaceId!;
		const fileNews = async () =>
			(await inbox.list({})).groups
				.flatMap((group) => group.items)
				.filter((item) => item.outputId === outputId)
				.map((item) => item.kind);
		await inbox.markRead({ workspaceId, target: { type: "visit" } });
		expect(await notices()).toEqual([]);
		expect((await suggest(soon, 2)).revision.revision).toBe(3);
		await vi.waitFor(
			async () => expect(await fileNews()).toEqual(["file_suggestion"]),
			{ timeout: 10_000 },
		);
		await h.db
			.update(organizationMembers)
			.set({ name: "Kai Berg" })
			.where(eq(organizationMembers.id, "m-kai"));
		const revised = line(
			plain,
			added(" soon", you!),
			added("!", { ...you, name: "Kai Berg" }),
		);
		await suggest(revised, 3);
		const { currentRevision } = await kai.get({ outputId });
		expect(currentRevision.content).toMatchObject({
			richText: line(plain),
			suggested: revised,
		});
		await vi.waitFor(
			async () =>
				expect(await notices()).toMatchObject([{ suggestion: true, outputId }]),
			{ timeout: 10_000 },
		);
		const mira = createRouterClient(osWorkspacesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: userContext({ ...h, ...maker, sub: "user-1" }),
		}).outputs;
		expect(await mira.listComments({ outputId })).toMatchObject({
			suggestionNotices: [expect.any(String)],
		});
		const { threadId } = await kai.addComment({
			outputId,
			passage: "Ship",
			body: "When?",
		});
		expect(await kai.listComments({ outputId })).toMatchObject({
			you: { name: "Kai Berg" },
			threads: [{ comments: [{ authorName: "Kai Berg" }] }],
		});
		await h.db
			.update(organizationMembers)
			.set({ name: "kai@example.test" })
			.where(eq(organizationMembers.id, "m-kai"));
		const { you: currentSuggester } = await kai.listComments({ outputId });
		expect(currentSuggester?.name).toBe("Teammate");

		const reviewer = { organizationId: "org-1", userId: "kai-user" };
		const decisions = () => listUnreadOutputCommentNotices(h.db, reviewer, 10);
		const reviewed = { ...plain, text: "Ship soon!" };
		const decide = (baseRevision: number, accept: boolean) =>
			mira.patch({
				outputId,
				baseRevision,
				patch: {
					kind: "document",
					ops: [
						{ op: "set", path: ["suggested"], value: null },
						...(accept
							? [{ op: "set", path: ["richText"], value: line(reviewed) }]
							: []),
					],
				} as never,
			});
		await decide(4, true);
		await vi.waitFor(async () =>
			expect(await decisions()).toMatchObject([
				{
					decision: "accepted",
					outputId,
					anchorRevision: 5,
					decisionIndex: "0",
				},
			]),
		);
		const again = line(reviewed, added(" Today.", currentSuggester!));
		await suggest(again, 5);
		await decide(6, false);
		expect(await decisions()).toHaveLength(1);
		await markOutputCommentNoticesRead(h.db, reviewer);
		await suggest(again, 7);
		await decide(8, false);
		await vi.waitFor(async () =>
			expect(await decisions()).toMatchObject([
				{ decision: "refused", outputId, anchorRevision: 9 },
			]),
		);
		expect(await kai.listComments({ outputId })).toMatchObject({
			threads: [{ id: threadId, comments: [{ body: "When?" }] }],
			suggestionNotices: [(await decisions())[0]!.id],
		});
		expect((await notices()).every(({ decision }) => decision === null)).toBe(
			true,
		);

		await allow("edit");
		await suggest(again, 9);
		expect((await suggest(null, 10, false)).revision.revision).toBe(11);
		expect(await fileNews()).not.toContain("file");
		const edited = await kai.patch({
			outputId,
			baseRevision: 11,
			autosave: true,
			patch: {
				kind: "document",
				ops: [
					{
						op: "set",
						path: ["richText"],
						value: line({ type: "text", text: "Changed" }),
					},
				],
			} as never,
		});
		expect(edited.revision.revision).toBe(12);
		expect(await fileNews()).toContain("file");

		await h.db.insert(organizationMembers).values({
			id: "m-jo",
			organizationId: "org-1",
			userId: "jo-user",
			email: "jo@example.test",
			name: "Jo",
			role: "member",
			status: "active",
			kind: "human",
		});
		const mentionUserIds = ["jo-user", "kai-user"];
		expect(await kai.listComments({ outputId, mentionUserIds })).toMatchObject({
			mentionUserIdsWithAccess: ["kai-user"],
		});
		const mention = {
			outputId,
			passage: "Changed",
			body: "@Jo please take a look.",
			pickedMentions: [{ start: 0, end: 3, userId: "jo-user" }],
		};
		expect(await kai.addComment(mention)).toMatchObject({
			cannotOpen: ["jo-user"],
			canShareFile: false,
		});
		expect(await mira.addComment(mention)).toMatchObject({
			cannotOpen: ["jo-user"],
			canShareFile: true,
		});
		expect(
			await h.org1.shares.people.add({
				...input,
				person: "jo@example.test",
				fileRole: "comment",
			}),
		).toMatchObject({ status: "added", invitee: { fileRole: "comment" } });
		expect(await kai.listComments({ outputId, mentionUserIds })).toMatchObject({
			mentionUserIdsWithAccess: expect.arrayContaining(mentionUserIds),
		});
		await rejects(kai.get({ outputId: other.id }), "NOT_FOUND");
		await rejects(save(other.id), "NOT_FOUND");
		await rejects(kai.archive({ outputId }), "NOT_FOUND");

		await rejects(
			h.org1.shares.invitees.add({
				shareId,
				email: "stranger@elsewhere.test",
				fileRole: "comment",
			}),
			"BAD_REQUEST",
		);
		await h.org1.shares.setDisabled({ shareId, disabled: true });
		await rejects(kai.get({ outputId }), "NOT_FOUND");
		await rejects(save(), "NOT_FOUND");
	});

	it("shows an invited person one folder, and nothing else in its workspace", async () => {
		const h = await harness();
		const input = await seedOutput(h);
		const { output } = await h.outputs.outputs.get({
			outputId: input.resourceId,
		});
		const workspaceId = output.workspaceId!;
		const add = async (title: string, folderPath: string) => {
			const { output: file } = await h.outputs.outputs.create({
				workspaceId,
				kind: "document",
				title,
				content: { kind: "document", blocks: [] },
			});
			await h.outputs.outputs.setFolder({ outputId: file.id, folderPath });
			return file.id;
		};
		const plan = await add("Plan", "Work/Pilot");
		const notes = await add("Notes", "Work/Pilot/Weekly");
		const nearby = await add("Budget", "Work/Pilot costs");
		await h.db
			.update(osWorkspaces)
			.set({ visibility: "private", ownerUserId: "user-1" })
			.where(eq(osWorkspaces.id, workspaceId));
		const space = {
			resourceType: "workspace" as const,
			resourceId: workspaceId,
		};
		expect(await h.org1.shares.list(space)).toEqual({
			items: [],
			connectedData: [],
		});
		await rejects(h.org2.shares.list(space), "NOT_FOUND");
		await rejects(h.org1.shares.create(space), "BAD_REQUEST");
		const folder = {
			resourceType: "folder" as const,
			resourceId: workspaceId,
			folderPath: "Work/Pilot",
		};
		await rejects(h.org1.shares.create(folder), "BAD_REQUEST");
		await rejects(
			h.org1.shares.create({
				...folder,
				folderPath: "Work/Nothing",
				access: "invited",
			}),
			"NOT_FOUND",
		);
		const { share } = await h.org1.shares.create({
			...folder,
			access: "invited",
		});
		await rejects(
			h.org1.shares.update({ shareId: share.id, access: "organization" }),
			"BAD_REQUEST",
		);
		await h.org1.shares.invitees.add({
			shareId: share.id,
			email: "guest@elsewhere.test",
		});
		const open = async (
			email: string,
		): Promise<{
			sessionToken?: string;
			resource?: { workspace: { name: string }; files: { id: string }[] };
		}> => {
			const response = await handleOsShareOpen(
				h.db,
				share.publicId,
				"tenant-1",
				undefined,
				async () => ({ userId: email, email }),
			);
			return response.ok ? response.json() : {};
		};
		expect((await open("other@elsewhere.test")).resource).toBeUndefined();
		const opened = await open("guest@elsewhere.test");
		expect(opened.resource?.workspace.name).toBe("Pilot");
		expect(opened.resource?.files.map((file) => file.id).sort()).toEqual(
			[plan, notes].sort(),
		);
		const read = async (outputId: string) =>
			(await handleOsShareSessionOutput(h.db, opened.sessionToken!, outputId))
				.status;
		expect(await read(notes)).toBe(200);
		expect(await read(nearby)).toBe(404);
		expect(await read(input.resourceId)).toBe(404);

		await h.outputs.outputs.renameFolder({
			workspaceId,
			from: "Work",
			to: "Archive 2026",
		});
		expect(await read(plan)).toBe(200);
		expect(
			(
				await h.org1.shares.list({
					resourceType: "folder",
					resourceId: workspaceId,
				})
			).items[0]?.folderPath,
		).toBe("Archive 2026/Pilot");

		await h.outputs.outputs.deleteFolder({
			workspaceId,
			path: "Archive 2026/Pilot",
		});
		await add("New plan", "Archive 2026/Pilot");
		expect(await read(plan)).toBe(404);
		expect((await open("guest@elsewhere.test")).resource).toBeUndefined();
	});

	it("grants only the versions previewed for a named client and revokes their open session", async () => {
		const h = await harness();
		const { resourceId: outputId } = await seedOutput(
			h,
			"Internal client work",
		);
		const { output } = await h.outputs.outputs.get({ outputId });
		const workspaceId = output.workspaceId!;
		await h.db
			.update(osWorkspaces)
			.set({ visibility: "private", ownerUserId: "user-1" })
			.where(eq(osWorkspaces.id, workspaceId));
		await h.outputs.outputs.revise({
			outputId,
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "Launch in March." }],
			},
		});
		await h.outputs.outputs.addComment({
			outputId,
			passage: "Launch",
			body: "Internal negotiation floor",
		});
		const add = async (title: string, spaceId = workspaceId) =>
			(
				await h.outputs.outputs.create({
					workspaceId: spaceId,
					title,
					kind: "document",
					content: { kind: "document", blocks: [] },
				})
			).output.id;
		const prices = await add("Private prices");
		const { workspace: other } = await h.outputs.workspaces.create({
			name: "Other client",
		});
		const otherOutput = await add("Other client's plan", other.id);
		const draft = {
			workspaceId,
			title: "Willow project plan",
			recipientEmail: "client@willow.example",
			outputIds: [outputId],
		};
		const { client } = h.org1.shares;
		await rejects(h.org2.shares.client.preview(draft), "NOT_FOUND");
		await rejects(
			client.preview({ ...draft, outputIds: [otherOutput] }),
			"NOT_FOUND",
		);
		const review = await client.preview(draft);
		const { plan } = review;
		expect((await client.list({ workspaceId })).shares).toEqual([]);
		expect(plan.files.map(({ id }) => id)).toEqual([outputId]);
		const projected = await client.previewFile({
			workspaceId,
			outputId,
			revisionId: plan.files[0]!.revisionId,
		});
		expect(JSON.stringify(projected)).not.toContain(
			"Internal negotiation floor",
		);
		await rejects(
			client.create({
				workspaceId,
				review: {
					...review,
					plan: { ...plan, recipientEmail: "other@elsewhere.example" },
				},
			}),
			"CONFLICT",
		);

		const { share } = await client.create({ workspaceId, review });
		expect((await client.create({ workspaceId, review })).share.id).toBe(
			share.id,
		);
		const open = (email: string, tenant = "tenant-1") =>
			handleOsShareOpen(h.db, share.publicId, tenant, allow, async () => ({
				userId: email,
				email,
			}));
		expect(await (await open("other@elsewhere.example")).json()).toMatchObject({
			needsEmailCode: true,
		});
		expect((await open(draft.recipientEmail, "tenant-2")).status).toBe(404);
		const later = await add("Unreviewed follow-up");
		const opened = (await (await open(draft.recipientEmail)).json()) as {
			sessionToken: string;
			resource: {
				workspace: { name: string };
				files: { id: string }[];
				gadgets: unknown[];
			};
		};
		expect(opened.resource).toMatchObject({
			workspace: { name: draft.title },
			files: [{ id: outputId }],
			gadgets: [],
		});
		expect(opened.resource.files).toHaveLength(1);
		const read = (id: string) =>
			handleOsShareSessionOutput(h.db, opened.sessionToken, id);
		const response = await read(outputId);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ revision: projected });
		for (const id of [prices, otherOutput, later])
			expect((await read(id)).status).toBe(404);

		const guest = createRouterClient(osWorkspacesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: userContext({
				env: h.env,
				db: h.db,
				organizationId: "org-1",
				userId: "willow-client",
				sub: "willow-client",
				permissions: ["os:read"],
			}),
		});
		await rejects(guest.outputs.listComments({ outputId }), "NOT_FOUND");
		await rejects(guest.outputs.get({ outputId }), "NOT_FOUND");
		await rejects(
			h.org1.shares.invitees.add({
				shareId: share.id,
				email: "other@elsewhere.example",
			}),
			"BAD_REQUEST",
		);
		await rejects(
			h.org1.shares.update({ shareId: share.id, access: "anyone_with_link" }),
			"BAD_REQUEST",
		);
		await h.org1.shares.revoke({ shareId: share.id });
		expect((await read(outputId)).status).toBe(404);
		expect((await open(draft.recipientEmail)).status).toBe(404);

		const { workspaceChatAction } =
			await import("../../services/workspace-chat-action");
		for (const tediId of [undefined, "named-tedi"]) {
			const chat = (
				action: string,
				input: Record<string, unknown>,
				phase: "describe" | "run" = "run",
			) =>
				withCoreStore(h.env, () =>
					workspaceChatAction(h.env, {
						organizationId: "org-1",
						workspaceId,
						turnId: crypto.randomUUID(),
						userId: "user-1",
						tediId,
						phase,
						action,
						input,
					}),
				);
			const preview = await chat("sharing.previewClientShare", draft);
			expect(preview).toMatchObject({
				status: "ok",
				value: { plan: { files: [{ id: outputId }] } },
			});
			if (preview.status !== "ok") throw new Error(preview.message);
			const grantInput = { review: preview.value };
			expect(
				await chat("sharing.grantClientShare", grantInput, "describe"),
			).toMatchObject({
				status: "ok",
				value: expect.stringContaining(draft.recipientEmail),
			});
			expect(await client.list({ workspaceId })).toMatchObject({ shares: [] });
			const grant = await chat("sharing.grantClientShare", grantInput);
			expect(grant).toMatchObject({
				status: "ok",
				value: { share: { id: expect.any(String) } },
			});
			const active = (await client.list({ workspaceId })).shares.find(
				({ share }) => !share.revokedAt,
			);
			expect(active).toBeDefined();
			const revokeInput = { shareId: active!.share.id };
			expect(
				await chat("sharing.revokeClientShare", revokeInput, "describe"),
			).toMatchObject({
				status: "ok",
				value: expect.stringContaining(draft.recipientEmail),
			});
			expect(
				await chat("sharing.revokeClientShare", revokeInput),
			).toMatchObject({ status: "ok" });
			expect(await client.list({ workspaceId })).toMatchObject({ shares: [] });
		}

		const beforeEdit = await client.preview(draft);
		await h.outputs.outputs.revise({
			outputId,
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "Internal update." }],
			},
		});
		await rejects(
			client.create({ workspaceId, review: beforeEdit }),
			"CONFLICT",
		);
	});

	it("lets the named client comment on and approve only the shared version, until access is revoked", async () => {
		const h = await harness();
		const {
			input,
			output,
			allow: grantFileAccess,
		} = await seedPrivateFileShare(h);
		const outputId = input.resourceId;
		const workspaceId = output.workspaceId!;
		await h.outputs.outputs.revise({
			outputId,
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "Launch in March." }],
			},
		});
		await h.outputs.outputs.addComment({
			outputId,
			passage: "Launch",
			body: "Internal negotiation floor",
		});
		const { client } = h.org1.shares;
		const draft = {
			workspaceId,
			title: "Willow proposal",
			recipientEmail: "client@willow.example",
			outputIds: [outputId],
		};
		const grant = async () => {
			const review = await client.preview(draft);
			const { share } = await client.create({ workspaceId, review });
			const opened = (await (
				await handleOsShareOpen(
					h.db,
					share.publicId,
					"tenant-1",
					allow,
					async () => ({
						userId: draft.recipientEmail,
						email: draft.recipientEmail,
					}),
				)
			).json()) as { sessionToken: string };
			return {
				share,
				sessionToken: opened.sessionToken,
				revisionId: review.plan.files[0]!.revisionId,
			};
		};
		const { share, sessionToken, revisionId } = await grant();
		const { handleClientShareRespond, handleClientShareResponses } =
			await import("../../lib/os-client-share-review");
		const announce = vi.fn();
		const respond = (patch: Record<string, unknown> = {}, host = "tenant-1") =>
			handleClientShareRespond(
				h.db,
				host,
				{
					sessionToken,
					outputId,
					revisionId,
					expectedRevision: 0,
					approved: false,
					comment: "Please move the launch to April.",
					...patch,
				},
				announce,
			);
		expect((await respond({}, "tenant-2")).status).toBe(404);
		expect((await respond({ outputId: crypto.randomUUID() })).status).toBe(404);
		expect((await respond({ revisionId: crypto.randomUUID() })).status).toBe(
			409,
		);
		expect((await respond({ comment: "" })).status).toBe(400);
		expect((await respond()).status).toBe(200);
		// A stale answer cannot overwrite the saved one.
		expect((await respond({ approved: true })).status).toBe(409);
		expect(
			await (await respond({ approved: true, expectedRevision: 1 })).json(),
		).toMatchObject({ response: { approved: true, revisionId, revision: 2 } });
		expect(announce).toHaveBeenCalledTimes(2);

		const own = await handleClientShareResponses(h.db, "tenant-1", {
			sessionToken,
		});
		const ownText = JSON.stringify(await own.json());
		expect(ownText).toContain("Please move the launch to April.");
		expect(ownText).not.toContain("Internal negotiation floor");

		const listed = async () =>
			(await client.list({ workspaceId })).shares.find(
				(row) => row.share.id === share.id,
			);
		const approved = [
			{
				outputId,
				revisionId,
				email: draft.recipientEmail,
				approved: true,
				comment: "Please move the launch to April.",
				updatedAt: expect.any(String),
			},
		];
		expect((await listed())?.responses).toMatchObject(approved);
		const comments = () => h.outputs.outputs.listComments({ outputId });
		expect((await comments()).clientAnswers).toMatchObject(approved);
		await grantFileAccess("comment");
		const fileOnly = createRouterClient(osWorkspacesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: userContext({
				...h,
				organizationId: "org-1",
				sub: "kai-user",
				userId: "kai-user",
				permissions: ["os:read", "os:author"],
			}),
		});
		const fileOnlyComments = await fileOnly.outputs.listComments({ outputId });
		expect(fileOnlyComments.threads).toHaveLength(1);
		expect(fileOnlyComments.clientAnswers).toBeUndefined();

		// A later edit is a new version: it cannot be approved through this share,
		// and the approval on record still names the version it was given for.
		const { revision: edited } = await h.outputs.outputs.revise({
			outputId,
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "Launch in May." }],
			},
		});
		expect(
			(await respond({ approved: true, expectedRevision: 2 })).status,
		).toBe(404);
		const afterEdit = await client.list({ workspaceId });
		expect(afterEdit.files.find(({ id }) => id === outputId)?.revisionId).toBe(
			edited.id,
		);
		expect((await listed())?.responses[0]?.revisionId).toBe(revisionId);
		await h.org1.shares.revoke({ shareId: share.id });
		expect(await listed()).toMatchObject({
			share: { revokedAt: expect.any(String) },
			responses: approved,
		});
		expect((await comments()).clientAnswers).toMatchObject(approved);
		expect(
			(await handleClientShareResponses(h.db, "tenant-1", { sessionToken }))
				.status,
		).toBe(404);

		const second = await grant();
		await h.org1.shares.revoke({ shareId: second.share.id });
		expect(
			(
				await handleClientShareRespond(h.db, "tenant-1", {
					sessionToken: second.sessionToken,
					outputId,
					revisionId: second.revisionId,
					expectedRevision: 0,
					approved: true,
					comment: "",
				})
			).status,
		).toBe(404);
		const { saveOsClientShareResponse } =
			await import("@tedix/db/queries/os-client-share-responses");
		// The write itself refuses once the share is revoked.
		expect(
			await saveOsClientShareResponse(h.db, {
				organizationId: "org-1",
				shareLinkId: second.share.id,
				outputId,
				revisionId: second.revisionId,
				title: "Willow proposal",
				createdById: "user-1",
				email: draft.recipientEmail,
				sessionHash: await hashOsShareToken(second.sessionToken),
				expectedRevision: 0,
				approved: true,
				comment: "",
				now: new Date().toISOString(),
			}),
		).toBeUndefined();
	});

	it("shows a named person what is shared with them only while it opens", async () => {
		const h = await harness();
		const input = await seedOutput(h);
		await h.db.insert(organizationMembers).values({
			id: "m-kai",
			organizationId: "org-1",
			userId: "kai-user",
			email: "Kai@example.test",
			name: "Kai",
			role: "member",
			status: "active",
			kind: "human",
		});
		const { share } = await h.org1.shares.create({
			...input,
			access: "invited",
		});
		const shareId = share.id;
		await h.org1.shares.invitees.add({ shareId, email: "kai@example.test" });
		const as = (userId: string, organizationId = "org-1") =>
			createRouterClient(osSharesContractRouter, {
				interceptors: [workspaceTestRequest],
				context: userContext({
					env: h.env,
					db: h.db,
					organizationId,
					userId,
					permissions: ["os:read"],
				}),
			}).shares.received;

		const received = as("kai-user");
		const activeFiles = { excludeArchivedWorkspaceFiles: true };
		expect((await received(activeFiles)).items).toMatchObject([
			{ title: "Launch brief", unread: true, resourceId: input.resourceId },
		]);
		expect((await as("someone-else")({})).items).toEqual([]);
		expect((await as("kai-user", "org-2")({})).items).toEqual([]);

		const { output } = await h.outputs.outputs.get({
			outputId: input.resourceId,
		});
		const workspaceId = output.workspaceId!;
		await h.outputs.workspaces.archive({ workspaceId });
		expect((await received(activeFiles)).items).toEqual([]);
		expect((await received({})).items).toMatchObject([
			{ resourceId: input.resourceId },
		]);

		await handleOsShareOpen(
			h.db,
			share.publicId,
			"tenant-1",
			undefined,
			async () => ({ userId: "kai-user", email: null }),
		);
		expect((await received({})).items).toMatchObject([{ unread: false }]);
		await h.outputs.workspaces.restore({ workspaceId });
		expect((await received(activeFiles)).items).toMatchObject([
			{ resourceId: input.resourceId },
		]);

		await h.org1.shares.setDisabled({ shareId, disabled: true });
		expect((await received({})).items).toEqual([]);
	});
});
