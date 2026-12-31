import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../test/workspace-test-core";
import {
	saveNewOutput,
	saveOutputRevision,
} from "../services/workspace-output-revisions";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { createRouterClient } from "@orpc/server";
import { verifyWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import type { DbClient } from "@tedix/db/client";
import {
	organizationMembers,
	organizations,
} from "@tedix/db/schema-pg/tables/access";
import {
	osGadgetCode,
	osGadgetCodeBlobs,
	osGadgetExecutions,
	osGadgetRevisions,
	osGadgets,
} from "@tedix/db/schema-pg/tables/os-apps";
import {
	osShareLinkInvitees,
	osShareLinks,
	osShareSessions,
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema-pg/tables/workspaces";
import { createOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	createOsShareLink,
	getScopedOsShareLink,
} from "@tedix/db/queries/os-shares";
import { workspaceSkillCollaboration } from "../services/workspace-skill-collaboration";
import {
	approvedGuestSkillRead,
	prepareGuestSkillReadGrants,
} from "../services/os-share-skill-read-grants";
import { type NewOsShareLinkRow } from "@tedix/db/schema/os-shares";
import { osOutputRevisions } from "@tedix/db/tenant-store/outputs-schema";
import { eq, sql } from "drizzle-orm";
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
	hashOsShareToken,
	openOsShareSession,
} from "./os-share-redemption";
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
const widgetGadgetId = "55555555-5555-4555-8555-555555555555";
const widgetRevisionId = "66666666-6666-4666-8666-666666666666";
const outputId = "77777777-7777-4777-8777-777777777777";
const key = "fictional-api-app-key";
const by = { createdByKind: "user", createdById: "user-1" } as const;
const readGrant = { slot: "opportunities", operations: ["outputs.read"] };
const past = "2000-01-01T00:00:00.000Z";
const files = {
	"server.js": "export class App { async verdicts() { return []; } }",
	"client.js": "export default function mount() {}",
};

type Grants = Array<{ slot: string; operations: string[] }>;

/** A runtime app manifest that grants these operations on workspace slots. */
function runtimeManifest(
	resourceGrants: Grants,
	privateOutputSlots?: string[],
) {
	return JSON.stringify({
		entry: "tedix:runtime/v1",
		capabilities: [],
		config: { version: 1, privateOutputSlots },
		resourceGrants,
	});
}

async function seedSheet(
	db: DbClient,
	workspaceId: string,
	outputId: string,
	slot: string,
) {
	const sheetRevisionId = crypto.randomUUID();
	await saveNewOutput(
		db,
		{
			id: outputId,
			organizationId: "org-1",
			workspaceId,
			kind: "sheet",
			title: "Opportunities",
			currentRevisionId: sheetRevisionId,
			...by,
		},
		{
			id: sheetRevisionId,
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
		slot,
		providerId: "tedix",
		connectionScope: "tenant" as const,
		resourceType: "output",
		providerResourceId: outputId,
		name: "Opportunities sheet",
		...by,
	});
}

async function fixture() {
	const { db, engine, url } = await createWorkspaceTestCore();
	const { tenant: outputDb } = workspaceOutputFixture(db);
	await db
		.insert(organizations)
		.values({ id: "org-1", name: "Fictional Org", slug: "fictional" });
	await engine.exec(
		"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('owner-member','org-1','user-1','owner@example.test','owner','active')",
	);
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
			manifest: runtimeManifest([readGrant]),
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
	await seedSheet(db, workspaceId, outputId, "opportunities");
	await seedSheet(db, workspaceId, crypto.randomUUID(), "other");
	const fetch = vi.fn(async (_request: Request) => Response.json([]));
	const env = {
		ENVIRONMENT: "test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		testDb: db,
		SECRETS_MASTER_KEY: key,
		TEDI_SERVICE: { fetch },
	} as unknown as CloudflareEnv & { testDb: DbClient };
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

async function guest(
	db: Fixture["db"],
	overrides?: Partial<NewOsShareLinkRow>,
) {
	const link = await seedLink(db, overrides);
	const sessionToken = await redeem(db, link.token);
	expect(sessionToken).toBeTruthy();
	return { link, sessionToken: sessionToken! };
}

/** Change what the app's current revision may reach. */
function setGrants(db: Fixture["db"], resourceGrants: Grants) {
	const revisions = osGadgetRevisions;
	return db
		.update(revisions)
		.set({ manifest: runtimeManifest(resourceGrants) })
		.where(eq(revisions.id, revisionId));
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
function host(env: Fixture["env"]) {
	return createRouterClient(createOsAppRuntimeRouter(), {
		context: userContext({
			env,
			db: env.testDb,
			headers: { "X-Service-Binding": "true" },
		}),
		interceptors: [workspaceTestRequest],
	});
}

function useOutput(
	env: Fixture["env"],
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
	it("opens the form but keeps a private Output slot out of guest sessions and file reads", async () => {
		const { db, env } = await fixture();
		await db
			.update(osGadgetRevisions)
			.set({
				manifest: runtimeManifest(
					[{ ...readGrant, operations: ["outputs.read", "outputs.write"] }],
					[readGrant.slot],
				),
			})
			.where(eq(osGadgetRevisions.id, revisionId));
		const { sessionToken } = await guest(db);
		const response = await handleGuestAppOpen(env, db, { sessionToken });
		expect(response.status).toBe(200);
		const opened = (await response.json()) as {
			session: string;
			app: { grants: Grants };
		};
		expect(opened.app.grants).toEqual([]);
		await expect(useOutput(env, opened.session)).rejects.toMatchObject(
			forbidden,
		);
		const request = { sessionToken, slot: readGrant.slot };
		expect((await handleGuestAppRead(db, request)).status).toBe(404);
		expect((await handleGuestAppRevision(db, request)).status).toBe(404);
	});

	it("admits a signed-out guest through a use link to a runtime app only", async () => {
		const { db } = await fixture();
		for (const overrides of [
			{ resourceId: widgetGadgetId },
			{ role: "build" },
			{ role: "viewer" },
		] as const) {
			const { token } = await seedLink(db, overrides);
			expect(await redeem(db, token)).toBeNull();
		}
		await guest(db, {
			role: "build",
			policyMaxRole: "use",
			policyReason: "policy",
			policyRestrictedAt: "2026-10-25T10:00:00.000Z",
		});
	});

	it("omits speaker notes from public app slot reads, historical revisions and changes", async () => {
		const { db } = await fixture();
		const presentationId = crypto.randomUUID();
		const firstRevisionId = crypto.randomUUID();
		const scope = { organizationId: "org-1", outputId: presentationId };
		const firstNote = "Synthetic amber rehearsal note";
		const secondNote = "Synthetic jade rehearsal note";
		const accessEnvelope = JSON.stringify({ version: 1, sources: [] });
		const slides = (title: string, notes: string) =>
			JSON.stringify(
				canonicalizeOutputContent({
					kind: "presentation",
					slides: [{ title, bullets: [], notes }],
				}),
			);
		await saveNewOutput(
			db,
			{
				id: presentationId,
				organizationId: scope.organizationId,
				workspaceId,
				kind: "presentation",
				title: "Public slot presentation",
				currentRevisionId: firstRevisionId,
				...by,
			},
			{
				...scope,
				id: firstRevisionId,
				revision: 1,
				content: slides("Original public title", firstNote),
				accessEnvelope,
				...by,
			},
		);
		await db
			.update(osWorkspaceResources)
			.set({ providerResourceId: presentationId })
			.where(eq(osWorkspaceResources.slot, readGrant.slot));
		const { sessionToken } = await guest(db);
		const requested = { sessionToken, slot: readGrant.slot };
		await saveOutputRevision(db, {
			...scope,
			id: crypto.randomUUID(),
			content: slides("Updated public title", secondNote),
			accessEnvelope,
			...by,
		});
		for (const [response, title] of [
			[await handleGuestAppRead(db, requested), "Updated public title"],
			[
				await handleGuestAppRevision(db, { ...requested, revision: 1 }),
				"Original public title",
			],
			[
				await handleGuestAppChanges(db, { ...requested, sinceRevision: 1 }),
				"Updated public title",
			],
		] as const) {
			expect(response.status).toBe(200);
			const raw = await response.text();
			expect(raw).toContain(title);
			expect(raw).not.toContain('"notes":');
			expect(raw).not.toContain(firstNote);
			expect(raw).not.toContain(secondNote);
		}
	});

	it("gives the guest a TSX client and the modules it imports, never the server module", async () => {
		const { db, env } = await fixture();
		const { sessionToken } = await guest(db);
		const client = 'import { App } from "./data.js";\nexport default App;';
		const data = "export class App { async overview() { return {}; } }";
		const revised = await createOsGadgetRevision(db, {
			id: crypto.randomUUID(),
			organizationId: "org-1",
			gadgetId,
			manifest: runtimeManifest([readGrant]),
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
		const response = await handleGuestAppOpen(env, db, { sessionToken });
		const body = (await response.json()) as {
			app: { files: Record<string, string> };
		};
		expect(body.app.files).toEqual({ "client.tsx": client, "data.js": data });
		expect(JSON.stringify(body)).not.toContain("serverOnly()");
	});

	it("runs server calls as the share session that opened the app and records them", async () => {
		const { db, env, fetch } = await fixture();
		const { link, sessionToken } = await guest(db);
		expect(
			(
				await handleGuestAppOpen(env, db, {
					sessionToken,
					guestName: "Maya\u202e",
				})
			).status,
		).toBe(404);
		const session = await openSession(env, db, sessionToken);
		// Even another session for this same link cannot use the signed app session.
		const otherSessionToken = await redeem(db, link.token);
		expect(otherSessionToken).toBeTruthy();
		for (const otherToken of [otherSessionToken, null])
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
		expect(body).not.toHaveProperty("CALLER");
		const executions = osGadgetExecutions;
		const [execution] = await db
			.select()
			.from(executions)
			.where(eq(executions.gadgetId, gadgetId));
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

	it("logs a failed guest call once, without its message, and still answers 404", async () => {
		const { db, env, fetch } = await fixture();
		const { sessionToken } = await guest(db);
		const session = await openSession(env, db, sessionToken);
		fetch.mockRejectedValueOnce(new TypeError("secret runtime detail"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => warn.mockRestore());
		const response = await handleGuestAppCall(env, db, {
			sessionToken,
			session,
			method: "verdicts",
			args: [],
		});
		expect(response.status).toBe(404);
		const failures = warn.mock.calls.filter(
			([entry]) => entry?.event === "os_guest_app_failed",
		);
		expect(failures).toEqual([
			[
				{
					event: "os_guest_app_failed",
					operation: "call",
					stage: "runtime",
					exception: { type: "TypeError" },
				},
			],
		]);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
	});

	it("refuses a guest an app that may reach a connected account or an unbound slot", async () => {
		const { db, env, fetch } = await fixture();
		const { sessionToken } = await guest(db);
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

	it("opens a granted file that sorts after 200 other names", async () => {
		const { db, env } = await fixture();
		await db.insert(osWorkspaceResources).values(
			Array.from({ length: 200 }, (_, i) => ({
				id: crypto.randomUUID(),
				organizationId: "org-1",
				workspaceId,
				providerId: "tedix",
				connectionScope: "tenant" as const,
				resourceType: "file",
				providerResourceId: `file-${i}`,
				name: `File ${i}`,
				...by,
			})),
		);
		const { sessionToken } = await guest(db);
		await openSession(env, db, sessionToken);
		const read = await handleGuestAppRead(db, {
			sessionToken,
			slot: "opportunities",
		});
		expect(await read.json()).toMatchObject({ output: { id: outputId } });
	});

	it("reads only granted, sourceless Outputs for the guest", async () => {
		const { db, outputDb, env } = await fixture();
		const { sessionToken } = await guest(db);
		const granted = await handleGuestAppRead(db, {
			sessionToken,
			slot: "opportunities",
		});
		expect(await granted.json()).toMatchObject({
			// The editors check the file against the workspace they opened in.
			output: { id: outputId, workspaceId, kind: "sheet" },
			revision: { content: { kind: "sheet" } },
		});
		expect(
			(await handleGuestAppRead(db, { sessionToken, slot: "other" })).status,
		).toBe(404);
		const session = await openSession(env, db, sessionToken);
		expect(await useOutput(env, session)).toMatchObject({
			output: { id: outputId },
		});
		await outputDb.update(osOutputRevisions).set({
			accessEnvelope: connectedEnvelope,
		});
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
	});

	it.each([
		"link revoked",
		"role narrowed",
		"session expired",
		"workspace made private",
	] as const)("denies all guest paths after %s", async (change) => {
		const { db, env, fetch } = await fixture();
		const { sessionToken } = await guest(db);
		const session = await openSession(env, db, sessionToken);
		if (change === "workspace made private") {
			await db.update(osWorkspaces).set({ visibility: "private" });
		} else if (change === "session expired") {
			await db.update(osShareSessions).set({ expiresAt: past });
		} else {
			await db
				.update(osShareLinks)
				.set(
					change === "link revoked"
						? { revokedAt: past }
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
		}
		await expect(useOutput(env, session)).rejects.toMatchObject(forbidden);
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("Anyone-with-the-link workspace links", () => {
	const workspaceLink = (overrides: Partial<NewOsShareLinkRow> = {}) => ({
		resourceType: "workspace" as const,
		resourceId: workspaceId,
		access: "anyone_with_link" as const,
		...overrides,
	});

	it("cuts off a moved app for the workspace link and for existing app capabilities", async () => {
		const { db, env } = await fixture();
		const { sessionToken } = await guest(db, workspaceLink());
		const open = (appId?: string) =>
			handleGuestAppOpen(env, db, { sessionToken, appId });
		const opened = await open(gadgetId);
		expect(await opened.json()).toMatchObject({
			role: "use",
			app: { id: gadgetId, workspaceId },
		});
		expect((await open()).status).toBe(404);
		expect((await open(widgetGadgetId)).status).toBe(404);
		const read = await handleGuestAppRead(db, {
			sessionToken,
			appId: gadgetId,
			slot: "opportunities",
		});
		expect(read.status).toBe(200);

		const appGuest = await guest(db);
		const appSession = await openSession(env, db, appGuest.sessionToken);
		const otherWorkspaceId = crypto.randomUUID();
		await db.insert(osWorkspaces).values({
			id: otherWorkspaceId,
			organizationId: "org-1",
			name: "Other workspace",
			...by,
		});
		const gadgets = osGadgets;
		await db
			.update(gadgets)
			.set({ workspaceId: otherWorkspaceId })
			.where(eq(gadgets.id, gadgetId));
		const otherOutputId = crypto.randomUUID();
		await seedSheet(db, otherWorkspaceId, otherOutputId, "opportunities");
		// A fresh direct app session still works in the new workspace.
		const fresh = await openSession(env, db, appGuest.sessionToken);
		expect(await useOutput(env, fresh)).toMatchObject({
			output: { id: otherOutputId },
		});
		expect((await open(gadgetId)).status).toBe(404);
		await expect(useOutput(env, appSession)).rejects.toMatchObject(forbidden);
	});

	it("requires a workspace use link and denies unverified restricted links", async () => {
		const { db, env } = await fixture();
		const viewer = await guest(db, workspaceLink({ role: "viewer" }));
		const open = await handleGuestAppOpen(env, db, {
			sessionToken: viewer.sessionToken,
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
	});
});

it("runs an organization link's app for a member and stops once they leave", async () => {
	const { db, env } = await fixture();
	await db.insert(organizationMembers).values({
		id: "member-1",
		organizationId: "org-1",
		userId: "member-user",
		email: "member@example.test",
		status: "active",
	});
	const link = await seedLink(db, { access: "organization" });
	const open = (userId: string) =>
		handleOsShareRedemption(
			db,
			link.token,
			async () => true,
			async () => ({ userId, email: null }),
		).then(async (response) => {
			const { sessionToken } = (await response.json()) as {
				sessionToken: string;
			};
			return handleGuestAppOpen(env, db, { sessionToken });
		});
	expect((await open("someone-else")).status).toBe(404);
	const opened = await open("member-user");
	expect(opened.status).toBe(200);
	const { session } = (await opened.json()) as { session: string };
	expect(await useOutput(env, session)).toMatchObject({
		output: { id: outputId },
	});
	await db
		.update(organizationMembers)
		.set({ status: "deactivated" })
		.where(eq(organizationMembers.id, "member-1"));
	await expect(useOutput(env, session)).rejects.toMatchObject(forbidden);
	expect((await open("member-user")).status).toBe(404);
});

describe("owner-approved guest skill reads", () => {
	const researchGrant = { slot: "research", operations: ["skills.read"] };

	async function researchFixture() {
		const f = await fixture();
		await f.db.run(sql.raw(signInIdentities({ "user-1": "provider-owner" })));
		await setGrants(f.db, [researchGrant]);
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
		const { link, sessionToken } = await guest(f.db);
		const row = (await getScopedOsShareLink(f.db, {
			organizationId: "org-1",
			shareLinkId: link.id,
		}))!;
		const context = userContext({
			env: f.env,
			db: f.db,
			organizationId: "org-1",
			userId: "user-1",
			sub: "provider-owner",
			permissions: ["os:author", "os:admin", "tedis:read"],
			userRole: "owner",
		});
		const scope = {
			organizationId: "org-1",
			workspaceId,
			gadgetId,
			revisionId,
			shareLinkId: link.id,
		};
		const saveApprovals = (
			grants: Awaited<ReturnType<typeof prepareGuestSkillReadGrants>>["grants"],
		) =>
			workspaceSkillCollaboration({
				operation: "setShareGrants",
				params: scope,
				grants,
			});
		const approve = async () =>
			saveApprovals(
				(await prepareGuestSkillReadGrants(context, row, ["research"])).grants,
			);
		const update = createRouterClient(sharesUpdate, {
			context,
			interceptors: [workspaceTestRequest],
		});
		const updateApproval = () =>
			update({ shareId: link.id, guestSkillReadSlots: ["research"] });
		return {
			...f,
			sessionToken,
			row,
			context,
			scope,
			approve,
			saveApprovals,
			updateApproval,
		};
	}

	it("keeps an approved share readable after a code revision and withdraws access on revocation", async () => {
		const f = await researchFixture();
		const { sessionToken } = f;
		expect(
			(await handleGuestAppOpen(f.env, f.db, { sessionToken })).status,
		).toBe(404);
		await f.approve();
		const revised = await createOsGadgetRevision(f.db, {
			id: crypto.randomUUID(),
			organizationId: "org-1",
			gadgetId,
			manifest: runtimeManifest([researchGrant]),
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
		const session = await openSession(f.env, f.db, sessionToken);
		const reader = await import("../services/os-app-skill-read");
		const read = vi
			.spyOn(reader, "readWorkspaceAppSkill")
			.mockResolvedValue({ count: 11 });
		onTestFinished(() => read.mockRestore());
		const use = (operation: "skills.read" | "skills.run", slot = "research") =>
			host(f.env).capability({ session, operation, slot, args: {} });
		await use("skills.read");
		// The read runs as the approving owner, against the bound skill.
		expect(read.mock.calls[0]?.[0].userId).toBe("user-1");
		expect(read.mock.calls[0]?.[0].user?.sub).toBe("provider-owner");
		expect(read.mock.calls[0]?.[1].providerResourceId).toBe("fictional-skill");
		await expect(use("skills.read", "other")).rejects.toMatchObject(forbidden);
		await expect(use("skills.run")).rejects.toMatchObject(forbidden);
		// The approval belongs to one link, not to every link to the app.
		const other = await guest(f.db);
		expect(
			(
				await handleGuestAppOpen(f.env, f.db, {
					sessionToken: other.sessionToken,
				})
			).status,
		).toBe(404);
		await f.saveApprovals([]);
		await expect(use("skills.read")).rejects.toMatchObject(forbidden);
		expect(read).toHaveBeenCalledTimes(1);
	});

	it.each([
		"resource rebound",
		"approver removed",
		"approver demoted",
		"new revision adds skills.run",
	])("invalidates approval after %s", async (change) => {
		const f = await researchFixture();
		await f.approve();
		const scope = { ...f.scope };
		const resources = osWorkspaceResources;
		const members = organizationMembers;
		if (change === "resource rebound")
			await f.db
				.update(resources)
				.set({ providerResourceId: "other-skill" })
				.where(eq(resources.id, "research-resource"));
		if (change === "approver removed")
			await f.db.update(members).set({ status: "deactivated" });
		if (change === "approver demoted")
			await f.db.update(members).set({ role: "member" });
		if (change === "new revision adds skills.run") {
			scope.revisionId = crypto.randomUUID();
			await f.db.insert(osGadgetRevisions).values({
				id: scope.revisionId,
				organizationId: "org-1",
				gadgetId,
				revision: 2,
				manifest: runtimeManifest([
					{ slot: "research", operations: ["skills.read", "skills.run"] },
				]),
				...by,
			});
		}
		expect(await approvedGuestSkillRead(f.db, scope, "research")).toBeNull();
	});

	it("rejects a corrupt stored manifest with a typed error", async () => {
		const f = await researchFixture();
		const revisions = osGadgetRevisions;
		await f.db
			.update(revisions)
			.set({ manifest: "{}" })
			.where(eq(revisions.id, revisionId));
		await expect(f.updateApproval()).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});

	it.each(["expiresAt", "revokedAt", "disabledAt"] as const)(
		"returns a conflict when the link has a past %s",
		async (field) => {
			const f = await researchFixture();
			const links = osShareLinks;
			await f.db
				.update(links)
				.set({ [field]: past })
				.where(eq(links.id, f.scope.shareLinkId));
			await expect(f.updateApproval()).rejects.toMatchObject({
				code: "CONFLICT",
			});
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

	async function visitor(overrides: Partial<NewOsShareLinkRow> = {}) {
		const h = await fixture();
		const { db } = h;
		await setGrants(db, [
			{ ...readGrant, operations: ["outputs.read", "outputs.write"] },
		]);
		const seeded = await seedLink(db, {
			role: "edit",
			access: "invited",
			...overrides,
		});
		let sessionToken: string | null;
		if (overrides.access === "anyone_with_link") {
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
			const links = osShareLinks;
			const [link] = await db
				.select()
				.from(links)
				.where(eq(links.id, seeded.id));
			const opened = await openOsShareSession(
				db,
				link!,
				new Date().toISOString(),
				undefined,
				undefined,
				undefined,
				email,
			);
			expect(opened.status).toBe(200);
			sessionToken = ((await opened.json()) as { sessionToken: string })
				.sessionToken;
		}
		expect(sessionToken).toBeTruthy();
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
		expect((await save({ slot: "other" })).status).toBe(404);
		expect(await revisions()).toHaveLength(1);
		expect((await save()).status).toBe(200);
		expect(
			await (
				await handleGuestAppRevision(db, {
					sessionToken,
					slot: "opportunities",
				})
			).json(),
		).toMatchObject({ revision: { revision: 2, content: { rows: [[2]] } } });
		expect((await revisions()).find((row) => row.revision === 2)).toMatchObject(
			{
				createdByKind: "service",
				createdById: expect.stringMatching(/^share_session:/),
			},
		);
		await expect(
			useOutput(env, opened.session, "outputs.write"),
		).rejects.toMatchObject(forbidden);
	});

	it("names a visitor by their verified email and cuts app access once they are removed", async () => {
		const { db, env, sessionToken, save, revisions } = await visitor();
		const app = await handleGuestAppOpen(env, db, {
			sessionToken,
			guestName: "Spoofed name",
		});
		const body = (await app.json()) as {
			session: string;
			verifiedEmail: string;
		};
		expect(body.verifiedEmail).toBe(email);
		expect(
			(await verifyWorkspaceAppSession(key, body.session))?.guestName,
		).toBe(email);
		const call = await handleGuestAppCall(env, db, {
			sessionToken,
			session: body.session,
			method: "verdicts",
		});
		expect(call.status).toBe(200);
		const executions = osGadgetExecutions;
		const [execution] = await db
			.select()
			.from(executions)
			.where(eq(executions.gadgetId, gadgetId));
		expect(JSON.parse(execution!.policyDecision)).toMatchObject({
			guestName: email,
			guestIdentity: "verified_email",
		});
		expect(await useOutput(env, body.session)).toMatchObject({
			output: { id: outputId },
		});
		await db.delete(osShareLinkInvitees);
		await expect(useOutput(env, body.session)).rejects.toMatchObject(forbidden);
		expect((await save()).status).toBe(404);
		expect(await revisions()).toHaveLength(1);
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
		["a public edit link", { access: "anyone_with_link" }],
		["a build link capped at edit", { role: "build", policyMaxRole: "edit" }],
	] as const)("refuses a save through %s", async (_name, link) => {
		const { save, revisions } = await visitor(link);
		const refused = await save();
		expect(refused.status).toBe(404);
		expect(await revisions()).toHaveLength(1);
	});

	it.each([
		"link capped at use",
		"app grant narrowed to read",
		"connected data",
	] as const)("refuses a save after %s", async (change) => {
		const { db, outputDb, save, revisions } = await visitor();
		if (change === "link capped at use")
			await db.update(osShareLinks).set({ policyMaxRole: "use" });
		else if (change === "app grant narrowed to read")
			await setGrants(db, [readGrant]);
		else
			await outputDb
				.update(osOutputRevisions)
				.set({ accessEnvelope: connectedEnvelope });
		expect((await save()).status).toBe(404);
		expect(await revisions()).toHaveLength(1);
	});

	it("lets a view-only visitor follow changes and read a revision, but never save or reach another slot", async () => {
		const { db, sessionToken, save, revisions } = await visitor({
			role: "use",
		});
		expect((await save()).status).toBe(404);
		expect(await revisions()).toHaveLength(1);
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
			handleGuestAppChanges(db, {
				sessionToken,
				slot: "other",
				sinceRevision: 1,
			}),
			handleGuestAppImage(db, {
				sessionToken,
				slot: "opportunities",
				url: "https://example.test/a.png",
			}),
		])
			expect((await refused).status).toBe(404);
	});
});
