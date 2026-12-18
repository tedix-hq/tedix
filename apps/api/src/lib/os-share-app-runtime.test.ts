import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createOsOutput } from "../services/os-workspace-outputs";
import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { verifyWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { createDbClient } from "@tedix/db/client";
import { createOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	createOsShareLink,
	getScopedOsShareLink,
	setOsShareSkillReadGrants,
} from "@tedix/db/queries/os-shares";
import {
	approvedGuestSkillRead,
	prepareGuestSkillReadGrants,
} from "../services/os-share-skill-read-grants";
import { learningInteractionEvents } from "@tedix/db/schema/learning-feedback";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { organizations } from "@tedix/db/schema/organizations";
import {
	auditDeliveryOutbox,
	auditEvents,
} from "@tedix/db/schema/audit-events";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
	osWorkspaceShareKeys,
	osWorkspaceShareLinks,
} from "@tedix/db/schema/os-collaborators";
import {
	type NewOsShareLinkRow,
	osShareLinks,
	osShareSessions,
	osShareLinkInvitees,
	osShareSkillReadGrants,
} from "@tedix/db/schema/os-shares";
import {
	osGadgetCode,
	osGadgetCodeBlobs,
	osGadgetExecutions,
	osGadgetRevisions,
	osGadgets,
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import { osOutputRevisions } from "@tedix/db/tenant-store/outputs-schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userContext } from "../rpc/test-context";
import { createOsAppRuntimeRouter } from "../rpc/routers/os-app-runtime";
import { sharesUpdate } from "../rpc/routers/share-link-writes";
import { handleGuestAppCall, handleGuestAppOpen } from "./os-share-app-runtime";
import {
	handleGuestAppChanges,
	handleGuestAppImage,
	handleGuestAppRead,
	handleGuestAppRevision,
	handleGuestAppSave,
} from "./os-share-app-outputs";
import {
	generateOsShareToken,
	handleOsShareRedemption,
	handleOsShareSessionOutput,
	hashOsShareToken,
	openOsShareSession,
} from "./os-share-redemption";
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
const widgetGadgetId = "55555555-5555-4555-8555-555555555555";
const widgetRevisionId = "66666666-6666-4666-8666-666666666666";
const outputId = "77777777-7777-4777-8777-777777777777";
const key = "fictional-api-app-key";
const by = { createdByKind: "user", createdById: "user-1" } as const;
const files = {
	"server.js": "export class App { async verdicts() { return []; } }",
	"client.js": "export default function mount() {}",
};

type Grants = Array<{ slot: string; operations: string[] }>;

/** A runtime app manifest that grants these operations on workspace slots. */
function runtimeManifest(resourceGrants: Grants) {
	return JSON.stringify({
		entry: "tedix:runtime/v1",
		capabilities: [],
		config: { version: 1 },
		resourceGrants,
	});
}

async function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			organizations,
			auditEvents,
			auditDeliveryOutbox,
			organizationMembers,
			osWorkspaces,
			osGadgets,
			osGadgetRevisions,
			osGadgetCode,
			osGadgetCodeBlobs,
			osGadgetExecutions,
			osWorkspaceResources,
			osShareLinks,
			osShareSessions,
			osShareLinkInvitees,
			osShareSkillReadGrants,
			osWorkspaceAccessEdges,
			osWorkspaceCollaborators,
			osWorkspaceShareLinks,
			osWorkspaceShareKeys,
			learningInteractionEvents,
		),
	);
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
	const { objectSql } = workspaceOutputFixture(sqlite);
	const outputDb = createDbClient(createD1Facade(objectSql));
	await db
		.insert(organizations)
		.values({ id: "org-1", name: "Fictional Org", slug: "fictional" });
	await db.insert(osWorkspaces).values({
		id: workspaceId,
		organizationId: "org-1",
		name: "Reddit opportunities",
		...by,
	});
	await db.insert(osGadgets).values([
		{
			id: gadgetId,
			organizationId: "org-1",
			workspaceId,
			name: "Opportunity cards",
			currentRevisionId: revisionId,
			...by,
		},
		{
			id: widgetGadgetId,
			organizationId: "org-1",
			workspaceId,
			name: "Launch dashboard",
			currentRevisionId: widgetRevisionId,
			...by,
		},
	]);
	await db.insert(osGadgetRevisions).values([
		{
			id: revisionId,
			organizationId: "org-1",
			gadgetId,
			revision: 1,
			manifest: runtimeManifest([
				{ slot: "opportunities", operations: ["outputs.read"] },
			]),
			...by,
		},
		{
			id: widgetRevisionId,
			organizationId: "org-1",
			gadgetId: widgetGadgetId,
			revision: 1,
			manifest: JSON.stringify({
				entry: "ui://widgets/mcp-app/tedix/r/launch.html",
				capabilities: [],
			}),
			...by,
		},
	]);
	await insertGadgetCode(db, {
		revisionId,
		organizationId: "org-1",
		gadgetId,
		files: JSON.stringify(files),
		codeLength: files["server.js"].length,
	});
	await createOsOutput(
		db,
		{
			id: outputId,
			organizationId: "org-1",
			workspaceId,
			kind: "sheet",
			title: "Opportunities",
			currentRevisionId: "88888888-8888-4888-8888-888888888888",
			...by,
		},
		{
			id: "88888888-8888-4888-8888-888888888888",
			organizationId: "org-1",
			outputId,
			revision: 1,
			content: JSON.stringify({ kind: "sheet", columns: ["#"], rows: [[1]] }),
			accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
			...by,
		},
	);
	await db.insert(osWorkspaceResources).values({
		id: crypto.randomUUID(),
		organizationId: "org-1",
		workspaceId,
		slot: "opportunities",
		providerId: "tedix",
		connectionScope: "tenant",
		resourceType: "output",
		providerResourceId: outputId,
		name: "Opportunities sheet",
		...by,
	});
	const fetch = vi.fn(async (_request: Request) => Response.json([]));
	const env = {
		ENVIRONMENT: "test",
		DB: facade,
		SECRETS_MASTER_KEY: key,
		TEDI_SERVICE: { fetch },
	} as unknown as CloudflareEnv;
	return { db, outputDb, env, fetch };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function seedLink(
	db: Fixture["db"],
	overrides: Partial<NewOsShareLinkRow> = {},
) {
	const token = generateOsShareToken();
	const id = crypto.randomUUID();
	await createOsShareLink(db, {
		id,
		publicId: id.replaceAll("-", "").slice(0, 22),
		organizationId: "org-1",
		resourceType: "gadget",
		resourceId: gadgetId,
		tokenHash: await hashOsShareToken(token),
		role: "use",
		expiresAt: null,
		revokedAt: null,
		createdByKind: "user",
		createdById: "user-1",
		createdAt: "2026-10-25T10:00:00.000Z",
		...overrides,
	});
	return { token, id };
}

/** Redeem as a signed-out guest: no recipient authorizer at all. */
async function redeem(db: Fixture["db"], token: string) {
	const response = await handleOsShareRedemption(db, token);
	if (response.status !== 200) return null;
	const body = (await response.json()) as { sessionToken: string };
	return body.sessionToken;
}

/** Change what the app's current revision may reach. */
function setGrants(db: Fixture["db"], resourceGrants: Grants) {
	return db
		.update(osGadgetRevisions)
		.set({ manifest: runtimeManifest(resourceGrants) })
		.where(eq(osGadgetRevisions.id, revisionId));
}

/** Open the shared app as a guest and return its signed app session. */
async function openSession(
	env: CloudflareEnv,
	db: Fixture["db"],
	sessionToken: string | null,
) {
	const response = await handleGuestAppOpen(env, db, {
		sessionToken,
		guestName: "Maya",
	});
	expect(response.status).toBe(200);
	return ((await response.json()) as { session: string }).session;
}

/** The host's capability path, as the app's server code reaches it. */
function host(env: CloudflareEnv) {
	return createRouterClient(createOsAppRuntimeRouter(), {
		context: userContext({ env, headers: { "X-Service-Binding": "true" } }),
	});
}

function useOutput(
	env: CloudflareEnv,
	session: string,
	operation: "outputs.read" | "outputs.write" = "outputs.read",
) {
	return host(env).capability({
		session,
		operation,
		slot: "opportunities",
		args: null,
	});
}

const forbidden = { code: "FORBIDDEN" };

const connectedEnvelope = JSON.stringify({
	version: 1,
	sources: [{ kind: "connection", id: "conn-1" }],
});

describe("share-link guests on a runtime app", () => {
	it("admits a signed-out guest through a use link to a runtime app only", async () => {
		const { db } = await fixture();
		const runtime = await seedLink(db);
		expect(await redeem(db, runtime.token)).toMatch(/^[A-Za-z0-9_-]+$/);
		const widget = await seedLink(db, { resourceId: widgetGadgetId });
		expect(await redeem(db, widget.token)).toBeNull();
		const build = await seedLink(db, { role: "build" });
		expect(await redeem(db, build.token)).toBeNull();
		const viewer = await seedLink(db, { role: "viewer" });
		expect(await redeem(db, viewer.token)).toBeNull();
		const capped = await seedLink(db, {
			role: "build",
			policyMaxRole: "use",
			policyReason: "policy",
			policyRestrictedAt: "2026-10-25T10:00:00.000Z",
		});
		expect(await redeem(db, capped.token)).not.toBeNull();
	});

	it("gives the guest a TSX client and the modules it imports, never the server module", async () => {
		const { db, env } = await fixture();
		const link = await seedLink(db);
		const client = 'import { App } from "./data.js";\nexport default App;';
		const data = "export class App { async overview() { return {}; } }";
		const revised = await createOsGadgetRevision(db, {
			id: crypto.randomUUID(),
			organizationId: "org-1",
			gadgetId,
			manifest: runtimeManifest([
				{ slot: "opportunities", operations: ["outputs.read"] },
			]),
			...by,
			code: {
				files: JSON.stringify({
					"server.ts": 'export { App } from "./data.js"; // serverOnly()',
					"client.tsx": client,
					"data.js": data,
					"README.md": "# Notes",
				}),
				codeLength: data.length,
			},
		});
		expect(revised.ok).toBe(true);
		const response = await handleGuestAppOpen(env, db, {
			sessionToken: await redeem(db, link.token),
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			app: { files: Record<string, string> };
		};
		expect(body.app.files).toEqual({ "client.tsx": client, "data.js": data });
		expect(JSON.stringify(body)).not.toContain("serverOnly()");
	});

	it("runs server calls as the share session that opened the app and records them", async () => {
		const { db, env, fetch } = await fixture();
		const link = await seedLink(db);
		const sessionToken = await redeem(db, link.token);
		// Names that are too long or that could disguise themselves in history.
		for (const guestName of ["x".repeat(81), "Maya\u0000", "Maya\u202e"])
			expect(
				(await handleGuestAppOpen(env, db, { sessionToken, guestName })).status,
			).toBe(404);
		expect((await handleGuestAppOpen(env, db, null)).status).toBe(404);
		const session = await openSession(env, db, sessionToken);
		// Another guest's share session, or none, never carries this app session.
		const other = await redeem(db, (await seedLink(db)).token);
		for (const otherToken of [other, "nope", null])
			expect(
				(
					await handleGuestAppCall(env, db, {
						sessionToken: otherToken,
						session,
						method: "verdicts",
					})
				).status,
			).toBe(404);
		expect(fetch).not.toHaveBeenCalled();
		const response = await handleGuestAppCall(env, db, {
			sessionToken,
			session,
			method: "verdicts",
			args: [],
			guestName: "Forged caller name",
			actorUserId: "owner",
			CALLER: { role: "owner" },
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ result: [] });
		expect(fetch).toHaveBeenCalledTimes(1);
		const body = (await fetch.mock.calls[0]![0].clone().json()) as {
			session: string;
		};
		const signed = await verifyWorkspaceAppSession(key, body.session);
		expect(signed).toMatchObject({
			principal: { kind: "share_session" },
			role: "use",
			guestName: "Maya",
		});
		expect(signed.actorUserId).toBeUndefined();
		expect(Object.keys(body).sort()).toEqual([
			"args",
			"callId",
			"method",
			"session",
		]);
		const [execution] = await db
			.select()
			.from(osGadgetExecutions)
			.where(eq(osGadgetExecutions.gadgetId, gadgetId));
		expect(execution).toMatchObject({
			status: "completed",
			createdByKind: "service",
		});
		expect(execution?.createdById).toMatch(/^share_session:/);
		expect(JSON.parse(execution!.policyDecision)).toMatchObject({
			role: "use",
			shareLinkId: link.id,
			guestName: "Maya",
			guestIdentity: "self_reported",
		});
	});

	it("refuses a guest an app that may reach a connected account or an unbound slot", async () => {
		const { db, env, fetch } = await fixture();
		const link = await seedLink(db);
		const sessionToken = await redeem(db, link.token);
		const session = await openSession(env, db, sessionToken);
		await db.insert(osWorkspaceResources).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			slot: "notes",
			providerId: "notion",
			connectionScope: "tenant",
			resourceType: "database",
			providerResourceId: "fictional-notes-db",
			name: "Team notes",
			...by,
		});
		for (const resourceGrants of [
			[{ slot: "notes", operations: ["outputs.read"] }],
			[{ slot: "opportunities", operations: ["connections.call"] }],
			[{ slot: "unbound", operations: ["outputs.read"] }],
		]) {
			await setGrants(db, resourceGrants);
			expect(
				(await handleGuestAppOpen(env, db, { sessionToken, guestName: "Maya" }))
					.status,
			).toBe(404);
			// A session opened before the grant changed is refused at the call too.
			expect(
				(
					await handleGuestAppCall(env, db, {
						sessionToken,
						session,
						method: "verdicts",
						args: [],
					})
				).status,
			).toBe(404);
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	it("reads only granted, sourceless Outputs for the guest", async () => {
		const { db, outputDb, env } = await fixture();
		const link = await seedLink(db);
		const sessionToken = await redeem(db, link.token);
		const granted = await handleGuestAppRead(db, {
			sessionToken,
			slot: "opportunities",
		});
		expect(granted.status).toBe(200);
		expect(await granted.json()).toMatchObject({
			// The editors check the file against the workspace they opened in.
			output: { id: outputId, workspaceId, kind: "sheet" },
			revision: { content: { kind: "sheet" } },
		});
		expect(
			(await handleGuestAppRead(db, { sessionToken, slot: "other" })).status,
		).toBe(404);
		const session = await openSession(env, db, sessionToken);
		const setEnvelope = (accessEnvelope: string) =>
			outputDb
				.update(osOutputRevisions)
				.set({ accessEnvelope })
				.where(eq(osOutputRevisions.outputId, outputId));
		await setEnvelope(connectedEnvelope);
		expect(
			(await handleGuestAppRead(db, { sessionToken, slot: "opportunities" }))
				.status,
		).toBe(404);
		// The app no longer opens for guests at all once it reads connected data.
		expect(
			(await handleGuestAppOpen(env, db, { sessionToken, guestName: "Maya" }))
				.status,
		).toBe(404);
		// The host's capability path answers the same way for a session opened before.
		await expect(useOutput(env, session)).rejects.toMatchObject(forbidden);
		await setEnvelope(JSON.stringify({ version: 1, sources: [] }));
		expect(await useOutput(env, session)).toMatchObject({
			output: { id: outputId },
		});
	});

	it.each([
		"link revoked",
		"link expired",
		"role narrowed",
		"session revoked",
		"session expired",
		"workspace made private",
	] as const)("denies all guest paths after %s", async (change) => {
		const { db, env, fetch } = await fixture();
		const link = await seedLink(db);
		const sessionToken = await redeem(db, link.token);
		const session = await openSession(env, db, sessionToken);
		const past = "2000-01-01T00:00:00.000Z";
		if (change === "workspace made private") {
			await db.update(osWorkspaces).set({ visibility: "private" });
		} else if (change === "session revoked" || change === "session expired") {
			// The fixture holds this one link and session.
			await db
				.update(osShareSessions)
				.set(
					change === "session revoked"
						? { revokedAt: past }
						: { expiresAt: past },
				);
		} else {
			await db
				.update(osShareLinks)
				.set(
					change === "link revoked"
						? { revokedAt: past }
						: change === "link expired"
							? { expiresAt: past }
							: { policyMaxRole: "viewer" },
				);
		}
		for (const response of [
			await handleGuestAppOpen(env, db, { sessionToken, guestName: "Maya" }),
			await handleGuestAppRead(db, { sessionToken, slot: "opportunities" }),
			await handleGuestAppCall(env, db, {
				sessionToken,
				session,
				method: "verdicts",
			}),
		]) {
			expect(response.status).toBe(404);
			expect(await response.text()).toBe("Share link not found");
		}
		await expect(useOutput(env, session)).rejects.toMatchObject(forbidden);
		expect(fetch).not.toHaveBeenCalled();
		expect(await db.select().from(osGadgetExecutions)).toEqual([]);
	});

	it("denies an already-open server capability once its app moves to another workspace", async () => {
		const { db, env } = await fixture();
		const link = await seedLink(db);
		const session = await openSession(env, db, await redeem(db, link.token));
		expect(await useOutput(env, session)).toMatchObject({
			output: { id: outputId },
		});
		const otherWorkspaceId = crypto.randomUUID();
		await db.insert(osWorkspaces).values({
			id: otherWorkspaceId,
			organizationId: "org-1",
			name: "Other workspace",
			...by,
		});
		await db
			.update(osGadgets)
			.set({ workspaceId: otherWorkspaceId })
			.where(eq(osGadgets.id, gadgetId));
		await expect(useOutput(env, session)).rejects.toMatchObject(forbidden);
	});
});

describe("Anyone-with-the-link workspace links", () => {
	const workspaceLink = (overrides: Partial<NewOsShareLinkRow> = {}) => ({
		resourceType: "workspace" as const,
		resourceId: workspaceId,
		access: "anyone_with_link" as const,
		...overrides,
	});

	it("opens only the workspace's own runtime apps for a guest", async () => {
		const { db, env } = await fixture();
		const link = await seedLink(db, workspaceLink());
		const sessionToken = await redeem(db, link.token);
		const open = (appId?: string) =>
			handleGuestAppOpen(env, db, {
				sessionToken,
				guestName: "Maya",
				...(appId ? { appId } : {}),
			});
		const opened = await open(gadgetId);
		expect(opened.status).toBe(200);
		expect(await opened.json()).toMatchObject({
			role: "use",
			app: { id: gadgetId, workspaceId },
		});
		// The workspace link names no app of its own, and a widget app needs sign-in.
		expect((await open()).status).toBe(404);
		expect((await open(widgetGadgetId)).status).toBe(404);
		// An app from another workspace is never in reach.
		await db.insert(osGadgets).values({
			id: "44444444-4444-4444-8444-444444444444",
			organizationId: "org-1",
			workspaceId: "other-workspace",
			name: "Elsewhere",
			currentRevisionId: revisionId,
			...by,
		});
		expect((await open("44444444-4444-4444-8444-444444444444")).status).toBe(
			404,
		);
		const read = await handleGuestAppRead(db, {
			sessionToken,
			appId: gadgetId,
			slot: "opportunities",
		});
		expect(read.status).toBe(200);
	});

	it("opens no app through viewer, build, organization or invited links, or once the workspace is private", async () => {
		const { db, env } = await fixture();
		const viewer = await seedLink(db, workspaceLink({ role: "viewer" }));
		const open = await handleGuestAppOpen(env, db, {
			sessionToken: await redeem(db, viewer.token),
			guestName: "Maya",
			appId: gadgetId,
		});
		expect(open.status).toBe(404);
		for (const overrides of [
			{ role: "build" },
			{ access: "organization" },
			{ access: "invited" },
		] as const) {
			const closed = await seedLink(db, workspaceLink(overrides));
			expect(await redeem(db, closed.token)).toBeNull();
		}
		const link = await seedLink(db, workspaceLink());
		const sessionToken = await redeem(db, link.token);
		expect(sessionToken).not.toBeNull();
		await db.update(osWorkspaces).set({ visibility: "private" });
		expect(await redeem(db, link.token)).toBeNull();
		expect(
			(await handleOsShareSessionOutput(db, sessionToken!, outputId)).status,
		).toBe(404);
	});
});

describe("owner-approved guest skill reads", () => {
	const researchManifest = (operations: string[]) =>
		runtimeManifest(
			operations.length ? [{ slot: "research", operations }] : [],
		);

	async function researchFixture() {
		const f = await fixture();
		await f.db.insert(organizationMembers).values({
			id: "owner-member",
			organizationId: "org-1",
			userId: "user-1",
			descopeUserId: "provider-owner",
			email: "owner@example.test",
			role: "owner",
			status: "active",
		});
		await setGrants(f.db, [{ slot: "research", operations: ["skills.read"] }]);
		await f.db.insert(osWorkspaceResources).values({
			id: "research-resource",
			organizationId: "org-1",
			workspaceId,
			slot: "research",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "skill",
			providerResourceId: "fictional-skill",
			name: "Research",
			...by,
		});
		const link = await seedLink(f.db);
		const row = (await getScopedOsShareLink(f.db, {
			organizationId: "org-1",
			shareLinkId: link.id,
		}))!;
		const context = userContext({
			env: f.env,
			organizationId: "org-1",
			userId: "user-1",
			sub: "provider-owner",
			permissions: ["settings:manage", "tedis:read"],
			userRole: "owner",
		});
		const scope = {
			organizationId: "org-1",
			workspaceId,
			gadgetId,
			revisionId,
			shareLinkId: link.id,
		};
		const approve = async () =>
			setOsShareSkillReadGrants(
				f.db,
				scope,
				(await prepareGuestSkillReadGrants(context, row, ["research"])).grants,
			);
		return { ...f, link, row, context, scope, approve };
	}

	it("keeps an approved share readable after a code revision and withdraws access on revocation", async () => {
		const f = await researchFixture();
		const sessionToken = await redeem(f.db, f.link.token);
		expect(
			(await handleGuestAppOpen(f.env, f.db, { sessionToken })).status,
		).toBe(404);
		await f.approve();
		const revised = await createOsGadgetRevision(f.db, {
			id: crypto.randomUUID(),
			organizationId: "org-1",
			gadgetId,
			manifest: researchManifest(["skills.read"]),
			...by,
			code: {
				files: JSON.stringify({
					...files,
					"client.js": "export default function mount() { return 'Updated'; }",
				}),
				codeLength: files["server.js"].length,
			},
		});
		expect(revised.ok).toBe(true);
		const session = await openSession(
			f.env,
			f.db,
			await redeem(f.db, f.link.token),
		);
		const reader = await import("../services/os-app-skill-read");
		const read = vi
			.spyOn(reader, "readWorkspaceAppSkill")
			.mockResolvedValue({ count: 11 });
		onTestFinished(() => read.mockRestore());
		const use = (operation: "skills.read" | "skills.run", slot = "research") =>
			host(f.env).capability({ session, operation, slot, args: {} });
		await expect(use("skills.read")).resolves.toEqual({ count: 11 });
		// The read runs as the approving owner, against the bound skill.
		expect(read.mock.calls[0]?.[0].userId).toBe("user-1");
		expect(read.mock.calls[0]?.[0].user?.sub).toBe("provider-owner");
		expect(read.mock.calls[0]?.[1].providerResourceId).toBe("fictional-skill");
		await expect(use("skills.read", "other")).rejects.toMatchObject(forbidden);
		await expect(use("skills.run")).rejects.toMatchObject(forbidden);
		expect(read).toHaveBeenCalledTimes(1);
		// The approval belongs to one link, not to every link to the app.
		const other = await seedLink(f.db);
		expect(
			(
				await handleGuestAppOpen(f.env, f.db, {
					sessionToken: await redeem(f.db, other.token),
					guestName: "Maya",
				})
			).status,
		).toBe(404);
		await setOsShareSkillReadGrants(f.db, f.scope, []);
		await expect(use("skills.read")).rejects.toMatchObject(forbidden);
	});

	it.each([
		"other organization",
		"other app",
		"other revision",
		"resource rebound",
		"approver removed",
		"approver demoted",
		"new revision drops the read",
		"new revision adds skills.run",
	])("invalidates approval after %s", async (change) => {
		const f = await researchFixture();
		await f.approve();
		const scope = { ...f.scope };
		if (change === "other organization") scope.organizationId = "other-org";
		if (change === "other app") scope.gadgetId = widgetGadgetId;
		if (change === "other revision") scope.revisionId = widgetRevisionId;
		if (change === "resource rebound")
			await f.db
				.update(osWorkspaceResources)
				.set({ providerResourceId: "other-skill" })
				.where(eq(osWorkspaceResources.id, "research-resource"));
		if (change === "approver removed")
			await f.db.update(organizationMembers).set({ status: "deactivated" });
		if (change === "approver demoted")
			await f.db.update(organizationMembers).set({ role: "member" });
		if (change.startsWith("new revision")) {
			scope.revisionId = crypto.randomUUID();
			await f.db.insert(osGadgetRevisions).values({
				id: scope.revisionId,
				organizationId: "org-1",
				gadgetId,
				revision: 2,
				manifest: researchManifest(
					change.endsWith("skills.run") ? ["skills.read", "skills.run"] : [],
				),
				...by,
			});
		}
		expect(await approvedGuestSkillRead(f.db, scope, "research")).toBeNull();
	});

	it("rejects a corrupt stored manifest with a typed error", async () => {
		const f = await researchFixture();
		await f.db
			.update(osGadgetRevisions)
			.set({ manifest: "{}" })
			.where(eq(osGadgetRevisions.id, revisionId));
		const update = createRouterClient(sharesUpdate, { context: f.context });
		await expect(
			update({ shareId: f.link.id, guestSkillReadSlots: ["research"] }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "This app cannot grant guest research access",
		});
	});

	it.each(["expiresAt", "revokedAt", "disabledAt"] as const)(
		"returns a conflict when the link has a past %s",
		async (field) => {
			const f = await researchFixture();
			await f.db
				.update(osShareLinks)
				.set({ [field]: "2000-01-01T00:00:00.000Z" })
				.where(eq(osShareLinks.id, f.link.id));
			const update = createRouterClient(sharesUpdate, { context: f.context });
			await expect(
				update({ shareId: f.link.id, guestSkillReadSlots: ["research"] }),
			).rejects.toMatchObject({ code: "CONFLICT" });
		},
	);

	it("rejects non-owner approval, non-read slots and other resource kinds", async () => {
		const f = await researchFixture();
		await expect(
			prepareGuestSkillReadGrants(f.context, f.row, ["opportunities"]),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			prepareGuestSkillReadGrants(
				f.context,
				{ ...f.row, resourceType: "workspace" },
				["research"],
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await f.db.update(organizationMembers).set({ role: "member" });
		await expect(
			prepareGuestSkillReadGrants(f.context, f.row, ["research"]),
		).rejects.toMatchObject(forbidden);
	});
});

describe("invited visitors on an app link", () => {
	// Longer than a self-reported guest name may be.
	const email = `${"a".repeat(64)}@${"b".repeat(30)}.example.test`;
	const change = {
		kind: "sheet",
		ops: [
			{
				op: "set",
				path: ["workbook", "sheets", { id: "sheet-1" }, "rows", 0, 0],
				value: { input: "2", value: 2 },
			},
		],
	};

	/** An app link, the app's grant on its file, and one invited visitor's session. */
	async function visitor(
		overrides: Partial<NewOsShareLinkRow> = {},
		options: {
			operations?: string[];
			verified?: boolean;
			/** A change to the link made after the visitor opened it. */
			later?: Partial<NewOsShareLinkRow>;
			/** The visitor is removed from the link after opening it. */
			uninvited?: boolean;
		} = {},
	) {
		const h = await fixture();
		const { db } = h;
		await setGrants(db, [
			{
				slot: "opportunities",
				operations: options.operations ?? ["outputs.read", "outputs.write"],
			},
		]);
		const seeded = await seedLink(db, {
			role: "edit",
			access: "invited",
			...overrides,
		});
		let sessionToken: string | null;
		if (options.verified === false) {
			sessionToken = await redeem(db, seeded.token);
		} else {
			await db.insert(osShareLinkInvitees).values({
				id: crypto.randomUUID(),
				organizationId: "org-1",
				shareLinkId: seeded.id,
				email,
				addedByKind: "user",
				addedById: "user-1",
			});
			const [link] = await db
				.select()
				.from(osShareLinks)
				.where(eq(osShareLinks.id, seeded.id));
			const opened = await openOsShareSession(
				db,
				link!,
				new Date().toISOString(),
				undefined,
				undefined,
				undefined,
				email,
			);
			sessionToken = ((await opened.json()) as { sessionToken: string })
				.sessionToken;
		}
		// The fixture holds this one link.
		if (options.later) await db.update(osShareLinks).set(options.later);
		if (options.uninvited) await db.delete(osShareLinkInvitees);
		const save = (body: Record<string, unknown> = {}) =>
			handleGuestAppSave(db, {
				sessionToken,
				slot: "opportunities",
				baseRevision: 1,
				patch: change,
				...body,
			});
		// The workspace stores the file's revisions, not the shared database.
		const revisions = () =>
			h.outputDb
				.select()
				.from(osOutputRevisions)
				.where(eq(osOutputRevisions.outputId, outputId));
		return { ...h, sessionToken, save, revisions };
	}

	it("saves an invited visitor's change under their share session, and the app's own code stays read-only", async () => {
		const { db, env, sessionToken, save, revisions } = await visitor();
		const opened = (await (
			await handleGuestAppOpen(env, db, { sessionToken })
		).json()) as { role: string; session: string };
		expect(opened.role).toBe("edit");
		expect((await verifyWorkspaceAppSession(key, opened.session))?.role).toBe(
			"use",
		);
		const saved = await save();
		expect(saved.status).toBe(200);
		expect(await saved.json()).toMatchObject({
			output: { id: outputId },
			revision: { revision: 2 },
			mergedWith: null,
		});
		const rows = await revisions();
		expect(rows).toHaveLength(2);
		const written = rows.find((row) => row.revision === 2)!;
		expect(
			await (
				await handleGuestAppRevision(db, {
					sessionToken,
					slot: "opportunities",
				})
			).json(),
		).toMatchObject({ revision: { revision: 2, content: { rows: [[2]] } } });
		expect(written.createdByKind).toBe("service");
		expect(written.createdById).toMatch(/^share_session:/);
		expect(written.accessEnvelope).toBe(
			JSON.stringify({ version: 1, sources: [] }),
		);
		// The app's server code reaches the file with the `use` session only.
		await expect(
			useOutput(env, opened.session, "outputs.write"),
		).rejects.toMatchObject(forbidden);
	});

	it("names a visitor by their verified email and cuts app access once they are removed", async () => {
		const { db, env, sessionToken } = await visitor({ role: "use" });
		const app = await handleGuestAppOpen(env, db, {
			sessionToken,
			guestName: "Spoofed name",
		});
		expect(app.status).toBe(200);
		const body = (await app.json()) as {
			session: string;
			verifiedEmail: string;
		};
		expect(body.verifiedEmail).toBe(email);
		expect(
			(await verifyWorkspaceAppSession(key, body.session))?.guestName,
		).toBe(email);
		expect(await useOutput(env, body.session)).toMatchObject({
			output: { id: outputId },
		});
		await db.delete(osShareLinkInvitees);
		await expect(useOutput(env, body.session)).rejects.toMatchObject(forbidden);
		expect((await handleGuestAppOpen(env, db, { sessionToken })).status).toBe(
			404,
		);
	});

	it("answers a save made from a revision that does not exist yet with a conflict", async () => {
		const { save, revisions } = await visitor();
		const refused = await save({ baseRevision: 5 });
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({
			code: "CONFLICT",
			data: { currentRevision: 1 },
		});
		expect(await revisions()).toHaveLength(1);
	});

	it.each([
		[
			"an edit link open to anyone, which names nobody",
			{ access: "anyone_with_link" },
			{ verified: false },
		],
		["a link whose policy limit is below edit", { policyMaxRole: "use" }, {}],
		[
			"a build link that policy limited to edit",
			{ role: "build", policyMaxRole: "edit" },
			{},
		],
		[
			"a link narrowed to use since it was opened",
			{},
			{ later: { role: "use" } },
		],
		[
			"a link turned off since it was opened",
			{},
			{ later: { disabledAt: "2026-11-01T00:00:00.000Z" } },
		],
		[
			"a link revoked since it was opened",
			{},
			{ later: { revokedAt: "2026-11-01T00:00:00.000Z" } },
		],
		[
			"a link that expired since it was opened",
			{},
			{ later: { expiresAt: "2026-11-01T00:00:00.000Z" } },
		],
		["a person removed since they opened it", {}, { uninvited: true }],
		[
			"an app that may only read the file",
			{},
			{ operations: ["outputs.read"] },
		],
	] as const)("refuses a save through %s", async (_name, link, options) => {
		const { save, revisions } = await visitor(
			link as Partial<NewOsShareLinkRow>,
			options as Parameters<typeof visitor>[1],
		);
		const refused = await save();
		expect(refused.status).toBe(404);
		expect(await refused.text()).toBe("Share link not found");
		expect(await revisions()).toHaveLength(1);
	});

	it("refuses a save to another slot or to a file that carries connected data", async () => {
		const { outputDb, save, revisions } = await visitor();
		expect((await save({ slot: "other" })).status).toBe(404);
		await outputDb
			.update(osOutputRevisions)
			.set({ accessEnvelope: connectedEnvelope })
			.where(eq(osOutputRevisions.outputId, outputId));
		expect((await save()).status).toBe(404);
		expect(await revisions()).toHaveLength(1);
	});

	it("lets a view-only visitor follow changes and read a revision, but never save or reach another slot", async () => {
		const { db, sessionToken, save } = await visitor({ role: "use" });
		expect((await save()).status).toBe(404);
		const current = await handleGuestAppRevision(db, {
			sessionToken,
			slot: "opportunities",
		});
		expect(await current.json()).toMatchObject({
			output: { id: outputId, workspaceId },
			revision: { revision: 1, content: { rows: [[1]] } },
		});
		const changes = await handleGuestAppChanges(db, {
			sessionToken,
			slot: "opportunities",
			sinceRevision: 1,
		});
		expect(await changes.json()).toMatchObject({
			revision: { revision: 1 },
			patch: null,
		});
		for (const refused of [
			handleGuestAppRevision(db, { sessionToken, slot: "other" }),
			handleGuestAppRevision(db, {
				sessionToken,
				slot: "opportunities",
				revision: 9,
			}),
			handleGuestAppChanges(db, {
				sessionToken,
				slot: "other",
				sinceRevision: 1,
			}),
			handleGuestAppChanges(db, { sessionToken, slot: "opportunities" }),
			handleGuestAppImage(db, {
				sessionToken,
				slot: "opportunities",
				url: "https://example.test/a.png",
			}),
			handleGuestAppImage(db, {
				sessionToken,
				slot: "other",
				url: `tedix-asset:${"a".repeat(64)}`,
			}),
		])
			expect((await refused).status).toBe(404);
	});
});
