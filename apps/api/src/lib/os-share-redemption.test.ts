import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { CATALOG_SURFACE_ENTRY } from "@tedix/api-contract/schemas/os-catalog-surface";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import {
	LOCAL_DEMO_PROJECT_ID,
	LOCAL_DEMO_TENANT_ID,
	LOCAL_DEMO_TOKEN,
	LOCAL_DEMO_USER_EMAIL,
	LOCAL_DEMO_USER_ID,
} from "@tedix/auth/local-demo";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { organizationMembers } from "@tedix/db/schema-pg/tables/access";
import {
	osShareEmailCodes,
	osShareLinkInvitees,
	osShareLinks,
	osShareSessions,
	osWorkspaces,
} from "@tedix/db/schema-pg/tables/workspaces";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	requestOsShareEmailCode,
	verifyOsShareEmailCode,
} from "./os-share-email-code";
import { eq } from "drizzle-orm";
import {
	createOsShareLink,
	restrictOsShareLink,
	revokeOsShareLink,
} from "@tedix/db/queries/os-shares";
import {
	listOsShareEmailOpens,
	summarizeOsShareOpens,
} from "@tedix/db/queries/os-share-guests";
import { createOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { createOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	readFullOutputRevision,
	saveNewOutput,
	saveOutputRevision,
} from "../services/workspace-output-revisions";
import { getWorkspaceOutputRuntime } from "../services/workspace-output-storage-runtime";
import { updateOsOutput } from "../services/workspace-output-storage-writes";
import { type NewOsShareLinkRow } from "@tedix/db/schema/os-shares";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Hono } from "hono";
import { registerOsSharedRoutes } from "../http/os-shared-routes";
import {
	generateOsShareToken,
	handleOsShareOpen,
	handleOsSharePreview,
	handleOsShareRedemption,
	handleOsShareSessionOutput,
	handleOsShareSessionRead,
	hashOsShareToken,
} from "./os-share-redemption";
import { hashOsSharePassword } from "./os-share-password";

async function fixture() {
	const { db, engine } = await createWorkspaceTestCore();
	await engine.exec(
		"INSERT INTO organizations (id, name, slug, logo_url, descope_tenant_id) VALUES ('org-1', 'Example', 'example', 'https://images.example.test/org.png', 'tenant-1'), ('org-2', 'Other', 'other', NULL, 'tenant-2');",
	);
	await engine.exec(
		"INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status, kind) VALUES ('m-1', 'org-1', 'user-1', 'maya@example.test', 'Maya Chen', 'admin', 'active', 'human');",
	);
	workspaceOutputFixture(db);
	return db;
}

const PUBLIC_ID = "AbCdEfGhIjKlMnOpQrStUv";
const UNKNOWN_ID = "0000000000000000000000";
const HOST = "tenant-1";

async function openById(
	db: DbQueryClient,
	options: {
		host?: string | null;
		authorize?: Parameters<typeof handleOsShareOpen>[3];
		identify?: Parameters<typeof handleOsShareOpen>[4];
		id?: string;
	} = {},
) {
	return handleOsShareOpen(
		db,
		options.id ?? PUBLIC_ID,
		options.host === undefined ? HOST : options.host,
		options.authorize,
		options.identify,
	);
}

const asInvitee = async () => ({
	userId: "guest-user",
	email: "Guest@Example.test",
});

const accountability = {
	organizationId: "org-1",
	createdByKind: "user" as const,
	createdById: "user-1",
	createdAt: "2026-08-14T10:00:00.000Z",
};

const allowRecipient = async () => true;
const denyRecipient = async () => false;

const protectedEnvelope = {
	version: 1,
	sources: [
		{
			workspaceResourceId: "00000000-0000-4000-8000-000000000001",
			workspaceId: "00000000-0000-4000-8000-000000000002",
			providerId: "github",
			resourceType: "repository",
			providerResourceId: "example/project",
			connectionScope: "tenant",
			requiredScopes: ["repo:read"],
			operations: ["read"],
		},
	],
};

async function seedOutput(
	db: DbQueryClient,
	accessEnvelope: string | null = JSON.stringify({ version: 1, sources: [] }),
	createdById = accountability.createdById,
) {
	await saveNewOutput(
		db,
		{
			...accountability,
			id: "out-1",
			createdById,
			workspaceId: "output-workspace",
			kind: "document",
			title: "Launch brief",
			status: "active",
			currentRevisionId: "rev-1",
			updatedAt: accountability.createdAt,
		},
		{
			...accountability,
			id: "rev-1",
			outputId: "out-1",
			revision: 1,
			content: '{"kind":"document","blocks":[]}',
			note: null,
			accessEnvelope,
		},
	);
}

async function seedShare(
	db: DbQueryClient,
	overrides: Partial<NewOsShareLinkRow> = {},
): Promise<string> {
	const token = generateOsShareToken();
	await createOsShareLink(db, {
		...accountability,
		id: crypto.randomUUID(),
		publicId: PUBLIC_ID,
		resourceType: "output",
		resourceId: "out-1",
		tokenHash: await hashOsShareToken(token),
		role: "viewer",
		expiresAt: null,
		revokedAt: null,
		disabledAt: null,
		...overrides,
	});
	return token;
}

async function outputShare(
	overrides: Partial<NewOsShareLinkRow> = {},
	accessEnvelope?: string,
) {
	const db = await fixture();
	await seedOutput(db, accessEnvelope);
	const token = await seedShare(db, overrides);
	return { db, token };
}

async function seedGadget(
	db: DbQueryClient,
	manifest = JSON.stringify({
		entry: "ui://widgets/mcp-app/tedix/r/launch.html",
		capabilities: ["metrics.read"],
		notes: "private build notes",
	}),
) {
	await db.insert(osWorkspaces).values({
		...accountability,
		id: "workspace-1",
		name: "Shared workspace",
		description: "Safe collaboration",
		status: "active",
		updatedAt: accountability.createdAt,
	});
	await createOsGadget(db, {
		...accountability,
		id: "gadget-1",
		workspaceId: "workspace-1",
		name: "Launch dashboard",
		description: "Metrics",
		status: "active",
		currentRevisionId: null,
		updatedAt: accountability.createdAt,
	});
	const first = await createOsGadgetRevision(db, {
		id: "gadget-rev-1",
		organizationId: "org-1",
		gadgetId: "gadget-1",
		manifest,
		createdByKind: "user",
		createdById: "user-1",
	});
	if (!first.ok) throw new Error("failed to seed Gadget revision");
}

describe("handleOsShareOpen", () => {
	it.each(["{", '{"workspace":{"name":"Shared workspace"}}'])(
		"returns not found for an unreadable pinned workspace snapshot: %s",
		async (pinnedSnapshot) => {
			const db = await fixture();
			await seedGadget(db);
			await seedShare(db, {
				resourceType: "workspace",
				resourceId: "workspace-1",
				revisionMode: "pinned",
				pinnedSnapshot,
			});
			expect((await openById(db)).status).toBe(404);
		},
	);

	it("keeps a workspace share readable when its app manifest is corrupt", async () => {
		const db = await fixture();
		await seedGadget(db, "null");
		await seedShare(db, {
			resourceType: "workspace",
			resourceId: "workspace-1",
		});
		const response = await openById(db);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			resource: {
				gadgets: [
					{ id: "gadget-1", opensWithoutSignIn: false, revision: null },
				],
			},
		});
	});

	it("lists older shareable files and counts hidden files in a 250-file workspace", async () => {
		const db = await fixture();
		await seedGadget(db);
		const scope = {
			organizationId: accountability.organizationId,
			workspaceId: "workspace-1",
		};
		const ids = Array.from(
			{ length: 250 },
			(_, index) => `workspace-file-${String(index).padStart(3, "0")}`,
		);
		const runtime = getWorkspaceOutputRuntime();
		for (const [index, id] of ids.entries()) {
			const revisionId = `${id}-revision`;
			await runtime.outputQuery(scope, {
				op: "create",
				output: {
					...accountability,
					id,
					workspaceId: scope.workspaceId,
					title: id,
					kind: "document",
					currentRevisionId: revisionId,
					updatedAt: accountability.createdAt,
				},
				revision: {
					...accountability,
					id: revisionId,
					outputId: id,
					revision: 1,
					content: "",
					bodyR2Key: `${id}/body`,
					accessEnvelope:
						index === 0
							? JSON.stringify(protectedEnvelope)
							: index === 1
								? "{"
								: JSON.stringify({ version: 1, sources: [] }),
				},
			});
		}
		await seedShare(db, {
			resourceType: "workspace",
			resourceId: scope.workspaceId,
			access: "anyone_with_link",
		});
		const read = vi.spyOn(runtime, "outputQuery");
		const response = await openById(db);
		expect(read).toHaveBeenCalledTimes(1);
		expect(response.status).toBe(200);
		const { resource } = (await response.json()) as {
			resource: { files: Array<{ id: string }>; hiddenFileCount: number };
		};
		expect(resource.files.map(({ id }) => id)).toEqual(ids.slice(2).reverse());
		expect(resource.hiddenFileCount).toBe(2);
	});

	it("returns not found for a standalone share with a corrupt app manifest", async () => {
		const db = await fixture();
		await seedGadget(db, "null");
		await seedShare(db, {
			resourceType: "gadget",
			resourceId: "gadget-1",
			role: "use",
		});
		expect((await openById(db, { authorize: allowRecipient })).status).toBe(
			404,
		);
	});

	it("refuses a turned-off link until it is turned back on", async () => {
		const { db, token } = await outputShare({
			disabledAt: "2026-08-14T11:00:00.000Z",
		});
		expect((await openById(db)).status).toBe(404);
		expect((await handleOsShareRedemption(db, token)).status).toBe(404);
		const links = osShareLinks;
		await db
			.update(links)
			.set({ disabledAt: null })
			.where(eq(links.publicId, PUBLIC_ID));
		expect((await openById(db)).status).toBe(200);
		expect((await handleOsShareRedemption(db, token)).status).toBe(200);
	});

	it("resolves only on the link's own organization host", async () => {
		const { db } = await outputShare();
		// Another organization's host, the launcher (no tenant) and a missing host.
		expect((await openById(db, { host: "tenant-2" })).status).toBe(404);
		expect((await openById(db, { host: "org-2" })).status).toBe(404);
		expect((await openById(db, { host: null })).status).toBe(404);
		// OIDC organizations are asserted by organization id instead.
		expect((await openById(db, { host: "org-1" })).status).toBe(200);
		expect((await openById(db, { host: "tenant-1" })).status).toBe(200);
	});

	it("refuses expired, malformed, and unknown permanent ids", async () => {
		const { db } = await outputShare({
			expiresAt: "2020-01-01T00:00:00.000Z",
		});
		expect((await openById(db)).status).toBe(404);
		expect((await openById(db, { id: "nope" })).status).toBe(404);
		expect((await openById(db, { id: UNKNOWN_ID })).status).toBe(404);
	});

	it("an organization link asks for sign-in, then admits only a member of that organization", async () => {
		const { db } = await outputShare({ access: "organization" });
		const signedOut = await openById(db);
		expect(signedOut.status).toBe(200);
		expect(await signedOut.json()).toEqual({
			needsSignIn: true,
			access: "organization",
			organization: {
				name: "Example",
				logoUrl: "https://images.example.test/org.png",
				locale: null,
				copy: {},
			},
		});
		// Signed in, but the membership check fails: same 404 as an unknown link.
		const outsider = await openById(db, {
			identify: asInvitee,
			authorize: denyRecipient,
		});
		expect(outsider.status).toBe(404);
		const member = await openById(db, {
			identify: asInvitee,
			authorize: allowRecipient,
		});
		expect(member.status).toBe(200);
		const { sessionToken } = (await member.json()) as { sessionToken: string };
		// Every read re-proves membership; a session alone opens nothing.
		expect((await handleOsShareSessionRead(db, sessionToken)).status).toBe(404);
		expect(
			(await handleOsShareSessionRead(db, sessionToken, allowRecipient)).status,
		).toBe(200);
	});

	it("an invited link offers email verification, then admits people on its list by user id or email", async () => {
		const { db } = await outputShare({ access: "invited" });
		const link = (await db.select().from(osShareLinks).limit(1))[0]!;
		const invitees = osShareLinkInvitees;
		const prompt = await openById(db);
		expect(prompt.status).toBe(200);
		const signedOut = await prompt.json();
		expect(signedOut).toMatchObject({
			needsSignIn: false,
			needsEmailCode: true,
			access: "invited",
		});
		const outsider = await openById(db, {
			identify: asInvitee,
			authorize: allowRecipient,
		});
		expect(outsider.status).toBe(200);
		expect(await outsider.json()).toEqual(signedOut);
		expect(await db.select().from(osShareSessions)).toEqual([]);
		await db.insert(invitees).values({
			id: "invitee-1",
			organizationId: "org-1",
			shareLinkId: link.id,
			email: "guest@example.test",
			userId: null,
			addedByKind: "user",
			addedById: "user-1",
		});
		// Email match is case-insensitive; no organization membership needed.
		const byEmail = await openById(db, { identify: asInvitee });
		expect(byEmail.status).toBe(200);
		const { sessionToken } = (await byEmail.json()) as { sessionToken: string };
		expect(
			(await handleOsShareSessionRead(db, sessionToken, undefined, asInvitee))
				.status,
		).toBe(200);
		// Removing the person ends their access on the next read.
		await db.delete(invitees);
		expect(
			(await handleOsShareSessionRead(db, sessionToken, undefined, asInvitee))
				.status,
		).toBe(404);
		await db.insert(invitees).values({
			id: "invitee-2",
			organizationId: "org-1",
			shareLinkId: link.id,
			email: "other@example.test",
			userId: "guest-user",
			addedByKind: "user",
			addedById: "user-1",
		});
		expect(
			(
				await openById(db, {
					identify: async () => ({ userId: "guest-user", email: null }),
				})
			).status,
		).toBe(200);
	});
});

describe("a link's open history", () => {
	const scope = async (db: DbQueryClient) => {
		const [link] = await db.select().from(osShareLinks);
		return { organizationId: "org-1", shareLinkId: link!.id };
	};
	const colleague = async () => ({
		userId: "user-1",
		email: "maya@example.test",
	});
	const open = (
		db: DbQueryClient,
		preview: boolean,
		mayManage: boolean,
		identify = colleague,
	) =>
		handleOsShareOpen(
			db,
			PUBLIC_ID,
			HOST,
			allowRecipient,
			identify,
			async () => mayManage,
			undefined,
			preview,
		);

	it("counts public visits without ever naming the visitor", async () => {
		const { db } = await outputShare({ access: "anyone_with_link" });
		await open(db, false, false);
		await open(db, false, false);
		expect(await summarizeOsShareOpens(db, await scope(db))).toMatchObject({
			count: 2,
			colleagues: [],
		});
	});

	it("names colleagues on an organization link and skips a manager's preview", async () => {
		const { db } = await outputShare({ access: "organization" });
		await open(db, false, false);
		await open(db, true, true);
		// Saying "preview" does not hide a visit by someone who cannot manage it.
		await open(db, true, false);
		expect(await summarizeOsShareOpens(db, await scope(db))).toMatchObject({
			count: 2,
			colleagues: [{ name: "Maya Chen", count: 2 }],
		});
		expect(
			await summarizeOsShareOpens(db, {
				...(await scope(db)),
				organizationId: "org-2",
			}),
		).toEqual({ count: 0, lastOpenedAt: null, colleagues: [] });
	});
});

describe("signed-in access to an invited file link", () => {
	it("recognizes the file creator and keeps archive status private", async () => {
		const { db, engine, url } = await createWorkspaceTestCore("org-1");
		await engine.exec(
			`UPDATE organizations SET descope_tenant_id = '${LOCAL_DEMO_TENANT_ID}' WHERE id = 'org-1'`,
		);
		workspaceOutputFixture(db);
		await db.insert(organizationMembers).values({
			id: "demo-member",
			organizationId: "org-1",
			userId: LOCAL_DEMO_USER_ID,
			email: LOCAL_DEMO_USER_EMAIL,
			role: "member",
			status: "active",
		});
		await db.insert(osWorkspaces).values({
			...accountability,
			id: "output-workspace",
			name: "Private workspace",
			visibility: "private",
			ownerUserId: LOCAL_DEMO_USER_ID,
			status: "active",
			updatedAt: accountability.createdAt,
		});
		await seedOutput(db, undefined, LOCAL_DEMO_USER_ID);
		await seedShare(db, {
			access: "invited",
			standalone: true,
			createdById: LOCAL_DEMO_USER_ID,
		});
		const env = {
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: url,
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
		} as CloudflareEnv;
		const app = new Hono<{ Bindings: CloudflareEnv }>();
		registerOsSharedRoutes(app);
		const post = (path: string, body: object, signedIn = true) =>
			withCoreStore(env, () =>
				app.request(
					`http://localhost/os-shared/${path}`,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Tedix-Tenant-Id": LOCAL_DEMO_TENANT_ID,
							...(signedIn ? { Cookie: `DS=${LOCAL_DEMO_TOKEN}` } : {}),
						},
						body: JSON.stringify(body),
					},
					env,
				),
			);
		const preview = await (
			await post("open", { id: PUBLIC_ID, preview: true })
		).json();
		expect(preview).toMatchObject({ needsEmailCode: true });
		expect(preview).not.toHaveProperty("resource");

		const opened = await (await post("open", { id: PUBLIC_ID })).json();
		expect(opened).toMatchObject({
			ownFile: "active",
			resource: { type: "output", output: { title: "Launch brief" } },
			sessionToken: expect.any(String),
		});
		expect(await db.select().from(osShareLinkInvitees)).toEqual([]);
		expect(await db.select().from(osShareSessions)).toMatchObject([
			{ verifiedEmail: null },
		]);
		const { sessionToken } = opened as { sessionToken: string };
		expect(
			await (await post("session", { sessionToken })).json(),
		).toMatchObject({
			ownFile: "active",
		});
		expect(
			(await post("session", { sessionToken, preview: true })).status,
		).toBe(404);
		expect((await post("session", { sessionToken }, false)).status).toBe(404);
		const guest = await (await post("open", { id: PUBLIC_ID }, false)).json();
		expect(guest).toMatchObject({ needsEmailCode: true });
		await updateOsOutput(
			db,
			{
				organizationId: "org-1",
				workspaceId: "output-workspace",
				outputId: "out-1",
			},
			{ status: "archived" },
		);
		const archived = {
			needsSignIn: false,
			ownFile: "archived",
			access: "invited",
			organization: null,
		};
		expect(await (await post("open", { id: PUBLIC_ID })).json()).toEqual(
			archived,
		);
		expect(await (await post("session", { sessionToken })).json()).toEqual(
			archived,
		);
		expect(await (await post("open", { id: PUBLIC_ID }, false)).json()).toEqual(
			guest,
		);
		expect((await post("session", { sessionToken }, false)).status).toBe(404);
		expect(
			await (await post("open", { id: PUBLIC_ID, preview: true })).json(),
		).toEqual(preview);
		await db
			.update(osWorkspaces)
			.set({ ownerUserId: "another-owner" })
			.where(eq(osWorkspaces.id, "output-workspace"));
		expect((await post("session", { sessionToken })).status).toBe(404);
		expect(await (await post("open", { id: PUBLIC_ID })).json()).toEqual(
			preview,
		);
	});
});

describe("handleOsSharePreview", () => {
	const GENERIC = { kind: "generic" };
	async function preview(
		db: ReturnType<typeof fixture>,
		options: { id?: string; host?: string | null } = {},
	) {
		return handleOsSharePreview(
			db,
			options.id ?? PUBLIC_ID,
			options.host === undefined ? HOST : options.host,
		);
	}

	it.each(["organization", "invited"] as const)(
		"keeps %s links generic",
		async (access) => {
			const { db } = await outputShare({ access });
			expect(await (await preview(db)).json()).toEqual(GENERIC);
		},
	);

	it("keeps protected files generic: their content needs a checked recipient", async () => {
		const { db } = await outputShare({}, JSON.stringify(protectedEnvelope));
		expect(await (await preview(db)).json()).toEqual(GENERIC);
	});

	it("answers unknown, revoked and other-host ids with the same generic preview", async () => {
		const { db } = await outputShare();
		const publicPreview = await preview(db);
		expect(await publicPreview.json()).toMatchObject({
			kind: "content",
			title: "Launch brief",
		});
		for (const options of [
			{ host: "tenant-2" },
			{ host: null },
			{ id: "nope" },
			{ id: UNKNOWN_ID },
		]) {
			expect(await (await preview(db, options)).json()).toEqual(GENERIC);
		}
		const [link] = await db.select().from(osShareLinks);
		await revokeOsShareLink(db, {
			organizationId: "org-1",
			shareLinkId: link!.id,
		});
		const revoked = await preview(db);
		expect(revoked.status).toBe(200);
		expect(revoked.headers.get("cache-control")).toBe("private, no-store");
		expect(revoked.headers.get("x-robots-tag")).toBe("noindex");
		expect(await revoked.json()).toEqual(GENERIC);
	});
});

describe("a public link with a password", () => {
	it("opens with the password only, limits tries, and names nothing before that", async () => {
		const { db } = await outputShare({
			passwordHash: await hashOsSharePassword("correct horse"),
		});
		const attempt = (password: string, ip = "203.0.113.1") =>
			handleOsShareOpen(
				db,
				PUBLIC_ID,
				HOST,
				undefined,
				undefined,
				undefined,
				undefined,
				false,
				{ password, ip, secretKey: "test-secret" },
			);
		for (const response of [
			await attempt(""),
			await attempt("wrong guess"),
			await handleOsSharePreview(db, PUBLIC_ID, HOST),
		])
			expect(await response.text()).not.toContain("Launch");
		expect(await (await attempt("wrong guess")).json()).toMatchObject({
			needsPassword: true,
			wrongPassword: true,
		});
		// A right password gives its try back, so visitors do not use up the limit.
		const opened = await attempt("correct horse");
		expect(await opened.json()).toMatchObject({ share: { slug: "" } });
		// Two wrong tries so far; eight more reach the limit of ten.
		for (let index = 0; index < 8; index++) await attempt("wrong guess");
		expect((await attempt("correct horse")).status).toBe(429);
		expect((await attempt("correct horse", "203.0.113.2")).status).toBe(200);
	});
});

describe("handleOsShareRedemption", () => {
	it("omits both copies of speaker notes on public slide reads without changing saved revisions", async () => {
		const db = await fixture();
		const scope = { organizationId: "org-1", outputId: "out-1" };
		const workspaceId = "slides-workspace";
		const accessEnvelope = JSON.stringify({ version: 1, sources: [] });
		const firstNote = "Synthetic orchid rehearsal note";
		const nextNote = "Synthetic violet rehearsal note";
		const deck = (title: string, notes: string) =>
			JSON.stringify(
				canonicalizeOutputContent({
					kind: "presentation",
					slides: [
						{ title: "Introduction", bullets: [] },
						{ title, bullets: [], notes },
					],
				}),
			);
		await db.insert(osWorkspaces).values({
			...accountability,
			id: workspaceId,
			name: "Public slides workspace",
			status: "active",
			updatedAt: accountability.createdAt,
		});
		await saveNewOutput(
			db,
			{
				...accountability,
				id: scope.outputId,
				workspaceId,
				kind: "presentation",
				title: "Public slides",
				status: "active",
				currentRevisionId: "rev-1",
				updatedAt: accountability.createdAt,
			},
			{
				...accountability,
				...scope,
				id: "rev-1",
				revision: 1,
				content: deck("Public slide one", firstNote),
				note: null,
				accessEnvelope,
			},
		);
		await seedShare(db);
		const opened = await openById(db);
		const readPublic = async (response: Response, title: string) => {
			expect(response.status).toBe(200);
			const raw = await response.text();
			expect(raw).toContain(title);
			expect(raw).not.toContain('"notes":');
			expect(raw).not.toContain(firstNote);
			expect(raw).not.toContain(nextNote);
			return JSON.parse(raw);
		};
		const { sessionToken, resource } = await readPublic(
			opened,
			"Public slide one",
		);
		const readSession = (knownRevisionId?: string) =>
			handleOsShareSessionRead(
				db,
				sessionToken,
				undefined,
				undefined,
				undefined,
				knownRevisionId,
			);
		// Older tabs identify the unfiltered content by the bare revision ID.
		await readPublic(
			await readSession(resource.revision.id),
			"Public slide one",
		);
		expect(
			(await (await readSession(resource.revision.contentKey)).json()).resource
				.revision,
		).toMatchObject({ unchanged: true });

		await saveOutputRevision(db, {
			...accountability,
			...scope,
			id: "rev-2",
			content: deck("Updated public slide", nextNote),
			accessEnvelope,
		});
		await readPublic(
			await readSession(resource.revision.contentKey),
			"Updated public slide",
		);
		await readPublic(await readSession(), "Updated public slide");

		const pinned = await seedShare(db, {
			publicId: "1111111111111111111111",
			revisionMode: "pinned",
			pinnedRevisionId: "rev-1",
		});
		await readPublic(
			await handleOsShareRedemption(db, pinned),
			"Public slide one",
		);

		const workspaceLink = await seedShare(db, {
			publicId: "2222222222222222222222",
			resourceType: "workspace",
			resourceId: workspaceId,
		});
		const workspace = await handleOsShareRedemption(db, workspaceLink);
		expect(workspace.status).toBe(200);
		const guest = (await workspace.json()).sessionToken;
		await readPublic(
			await handleOsShareSessionOutput(db, guest, scope.outputId),
			"Updated public slide",
		);

		for (const [revisionId, notes] of [
			["rev-1", firstNote],
			["rev-2", nextNote],
		] as const) {
			const saved = await readFullOutputRevision(db, { ...scope, revisionId });
			expect(JSON.parse(saved!.content)).toMatchObject({
				slides: [{}, { notes }],
				deck: { slides: [{}, { notes }] },
			});
		}
	});

	it("fails closed for protected output bytes until the exact envelope is authorized", async () => {
		const { db, token } = await outputShare(
			{},
			JSON.stringify(protectedEnvelope),
		);
		expect((await handleOsShareRedemption(db, token)).status).toBe(404);
		const response = await handleOsShareRedemption(
			db,
			token,
			async (_link, role, access) => {
				expect(role).toBe("viewer");
				expect(access).toEqual(protectedEnvelope);
				return true;
			},
		);
		expect(response.status).toBe(200);
	});

	it("fails closed for malformed output provenance without invoking recipient authorization", async () => {
		const { db, token } = await outputShare(
			{},
			'{"version":1,"sources":"invalid"}',
		);
		const authorizeRecipient = vi.fn(allowRecipient);
		expect(
			(await handleOsShareRedemption(db, token, authorizeRecipient)).status,
		).toBe(404);
		expect(authorizeRecipient).not.toHaveBeenCalled();
	});

	it("rechecks a living link when a later revision becomes source-protected", async () => {
		const { db, token } = await outputShare();
		const opened = (await (
			await handleOsShareRedemption(db, token)
		).json()) as { sessionToken: string };
		await saveOutputRevision(db, {
			id: "rev-protected",
			organizationId: "org-1",
			outputId: "out-1",
			content: '{"kind":"document","blocks":[]}',
			createdByKind: "tedi",
			createdById: "tedi-1",
			accessEnvelope: JSON.stringify(protectedEnvelope),
		});
		expect(
			(await handleOsShareSessionRead(db, opened.sessionToken)).status,
		).toBe(404);
	});

	it("rejects a protected link if authorization is withdrawn during redemption or on a later read", async () => {
		const { db, token } = await outputShare(
			{},
			JSON.stringify(protectedEnvelope),
		);
		const losesAccess = vi
			.fn(denyRecipient)
			.mockImplementationOnce(allowRecipient);
		expect((await handleOsShareRedemption(db, token, losesAccess)).status).toBe(
			404,
		);
		const opened = (await (
			await handleOsShareRedemption(db, token, allowRecipient)
		).json()) as { sessionToken: string };

		expect(
			(await handleOsShareSessionRead(db, opened.sessionToken, denyRecipient))
				.status,
		).toBe(404);
	});

	it("refuses unknown, revoked, expired, and malformed tokens identically", async () => {
		const { db, token: revoked } = await outputShare({
			revokedAt: "2026-08-14T11:00:00.000Z",
		});
		const expired = await seedShare(db, {
			publicId: UNKNOWN_ID,
			expiresAt: "2020-01-01T00:00:00.000Z",
		});
		const refusals = await Promise.all([
			handleOsShareRedemption(db, generateOsShareToken()),
			handleOsShareRedemption(db, revoked),
			handleOsShareRedemption(db, expired),
			handleOsShareRedemption(db, "../../etc/passwd"),
		]);
		const bodies = await Promise.all(refusals.map((r) => r.text()));
		for (const response of refusals) {
			expect(response.status).toBe(404);
		}
		// No oracle: every refusal is byte-identical.
		expect(new Set(bodies).size).toBe(1);
	});

	it("gives use sessions only the runnable entry and no build path", async () => {
		const db = await fixture();
		await seedGadget(db);
		const token = await seedShare(db, {
			resourceType: "gadget",
			resourceId: "gadget-1",
			role: "use",
		});
		expect((await handleOsShareRedemption(db, token)).status).toBe(404);
		const response = await handleOsShareRedemption(db, token, allowRecipient);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			share: { effectiveRole: string };
			resource: {
				revision: { manifest: Record<string, unknown> };
				openPath: string | null;
			};
		};
		expect(body.share.effectiveRole).toBe("use");
		expect(body.resource.revision.manifest).toEqual({
			entry: "ui://widgets/mcp-app/tedix/r/launch.html",
		});
		expect(body.resource.openPath).toBeNull();
	});

	it("opens the declarative dashboard for members and rechecks access on reload", async () => {
		const db = await fixture();
		const config = {
			version: 1,
			root: "page",
			elements: { page: { type: "Text", text: "Workspace Analytics" } },
		};
		await seedGadget(
			db,
			JSON.stringify({
				entry: CATALOG_SURFACE_ENTRY,
				config,
				notes: "private build notes",
			}),
		);
		await seedShare(db, {
			resourceType: "gadget",
			resourceId: "gadget-1",
			access: "organization",
			role: "use",
		});
		const member = { identify: asInvitee, authorize: allowRecipient };
		const opened = await openById(db, member);
		expect(opened.status).toBe(200);
		const payload = (await opened.json()) as { sessionToken: string };
		const expected = {
			resource: {
				revision: { manifest: { entry: CATALOG_SURFACE_ENTRY, config } },
				openPath: null,
			},
		};
		expect(payload).toMatchObject(expected);
		expect(payload).not.toHaveProperty("resource.revision.manifest.notes");
		const reloaded = await handleOsShareSessionRead(
			db,
			payload.sessionToken,
			allowRecipient,
		);
		expect(await reloaded.json()).toMatchObject(expected);
		const denied = { ...member, authorize: denyRecipient };
		expect((await openById(db, denied)).status).toBe(404);
		expect(
			(await handleOsShareSessionRead(db, payload.sessionToken, denyRecipient))
				.status,
		).toBe(404);
	});

	it("mints a fresh session on each redemption and closes all entry points on revoke", async () => {
		const { db, token } = await outputShare();
		const first = (await (await handleOsShareRedemption(db, token)).json()) as {
			share: { id: string };
			sessionToken: string;
		};
		const second = (await (
			await handleOsShareRedemption(db, token)
		).json()) as {
			sessionToken: string;
		};
		expect(first.sessionToken).not.toBe(second.sessionToken);
		const sessions = [first.sessionToken, second.sessionToken];
		for (const session of sessions) {
			expect((await handleOsShareSessionRead(db, session)).status).toBe(200);
		}
		await revokeOsShareLink(db, {
			organizationId: "org-1",
			shareLinkId: first.share.id,
		});
		expect((await openById(db)).status).toBe(404);
		expect((await handleOsShareRedemption(db, token)).status).toBe(404);
		for (const session of sessions) {
			expect((await handleOsShareSessionRead(db, session)).status).toBe(404);
		}
	});

	it("revokes an already-open build session when policy tightens", async () => {
		const db = await fixture();
		await seedGadget(db);
		const token = await seedShare(db, {
			resourceType: "gadget",
			resourceId: "gadget-1",
			role: "build",
		});
		const opened = (await (
			await handleOsShareRedemption(db, token, allowRecipient)
		).json()) as {
			share: { id: string; effectiveRole: string };
			sessionToken: string;
		};
		expect(opened.share.effectiveRole).toBe("build");
		await restrictOsShareLink(db, {
			organizationId: "org-1",
			shareLinkId: opened.share.id,
			maxRole: "use",
			reason: "Sensitive observation",
		});
		expect(
			(await handleOsShareSessionRead(db, opened.sessionToken, allowRecipient))
				.status,
		).toBe(404);
	});
});

describe("invited email codes", () => {
	afterEach(() => vi.useRealTimers());
	async function setup(resourceType: "output" | "workspace" = "output") {
		const db = await fixture();
		if (resourceType === "output") await seedOutput(db);
		else await seedGadget(db);
		await seedShare(db, {
			access: "invited",
			resourceType,
			resourceId: resourceType === "output" ? "out-1" : "workspace-1",
		});
		const link = (await db.select().from(osShareLinks))[0]!;
		await db.insert(osShareLinkInvitees).values({
			id: "email-invite",
			organizationId: "org-1",
			shareLinkId: link.id,
			email: "guest@example.test",
			addedByKind: "user",
			addedById: "user-1",
		});
		const send = vi.fn(async (_message: { text: string }) => ({
			messageId: "test-message",
		}));
		const env = {
			SECRETS_MASTER_KEY: "test-email-hmac-key",
			SHARE_EMAIL_FROM: "noreply@example.test",
			EMAIL: { send },
		} as unknown as CloudflareEnv;
		const input = {
			id: PUBLIC_ID,
			email: "guest@example.test",
			ip: "192.0.2.1",
			hostTenantId: HOST,
		};
		const request = (overrides = {}) =>
			requestOsShareEmailCode(env, db, { ...input, ...overrides });
		const verify = (code: string, overrides = {}) =>
			verifyOsShareEmailCode(env, db, { ...input, code, ...overrides });
		const sentCode = () =>
			send.mock.calls.at(-1)![0].text.match(/Your code is (\d{6})/)![1]!;
		return { db, link, env, send, input, request, verify, sentCode };
	}

	it("opens an invited workspace without provisioning an account or storing the plain code", async () => {
		const t = await setup("workspace");
		const members = organizationMembers;
		const workspaces = osWorkspaces;
		const beforeMembers = await t.db.select().from(members);
		const beforeWorkspaces = await t.db.select().from(workspaces);
		await t.request({ email: " Guest@Example.test " });
		const code = t.sentCode();
		const [challenge] = await t.db.select().from(osShareEmailCodes);
		expect(challenge!.codeHash).not.toContain(code);
		expect(t.send.mock.calls[0]![0].text).toContain("Maya Chen");
		expect(t.send.mock.calls[0]![0].text).toContain("Shared workspace");

		const opened = (await (await t.verify(code)).json()) as {
			sessionToken: string;
		};
		const read = () => handleOsShareSessionRead(t.db, opened.sessionToken);
		expect((await read()).status).toBe(200);
		expect(await (await t.verify(code)).json()).toHaveProperty("error");
		expect(await t.db.select().from(members)).toEqual(beforeMembers);
		expect(await t.db.select().from(workspaces)).toEqual(beforeWorkspaces);
		expect(
			await listOsShareEmailOpens(t.db, {
				organizationId: "org-1",
				shareLinkId: t.link.id,
			}),
		).toMatchObject([{ email: t.input.email }]);
		expect(
			await listOsShareEmailOpens(t.db, {
				organizationId: "org-2",
				shareLinkId: t.link.id,
			}),
		).toEqual([]);
		await t.db.delete(osShareLinkInvitees);
		expect((await read()).status).toBe(404);
	});

	it.each(["background", "awaited"] as const)(
		"logs a %s transport failure once and returns the uniform reply",
		async (delivery) => {
			const t = await setup();
			t.send.mockImplementationOnce(async ({ text }) => {
				throw new Error(t.input.email, { cause: new TypeError(text) });
			});
			const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				const response = await requestOsShareEmailCode(
					t.env,
					t.db,
					t.input,
					delivery === "background" ? waitUntil : undefined,
				);
				if (delivery === "background") {
					expect(waitUntil).toHaveBeenCalledTimes(1);
					await waitUntil.mock.calls[0]![0];
				}
				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({
					message: "If this email is invited, we sent a code",
				});
				expect(t.send).toHaveBeenCalledTimes(1);
				expect(log.mock.calls).toEqual([
					[
						{
							component: "os-share-email-code",
							event: "deliver_failed",
							exception: { type: "Error", cause: { type: "TypeError" } },
						},
					],
				]);
			} finally {
				log.mockRestore();
			}
		},
	);

	it("returns identical replies for wrong email, unknown link and wrong host", async () => {
		const t = await setup();
		const expected = await (await t.request()).text();
		for (const overrides of [
			{ email: "stranger@example.test" },
			{ id: UNKNOWN_ID },
			{ hostTenantId: "other-tenant" },
		]) {
			expect(await (await t.request(overrides)).text()).toBe(expected);
		}
		expect(t.send).toHaveBeenCalledTimes(1);
		expect(
			await (
				await t.verify(t.sentCode(), { email: "stranger@example.test" })
			).json(),
		).toHaveProperty("error");
		expect(await t.db.select().from(osShareSessions)).toHaveLength(0);
	});

	it("rejects a code at ten minutes or after five incorrect guesses", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-11-10T18:00:00Z"));
		const t = await setup();
		await t.request();
		const first = t.sentCode();
		vi.setSystemTime(new Date("2026-11-10T18:10:00Z"));
		expect(await (await t.verify(first)).json()).toHaveProperty("error");
		await t.request();
		const second = t.sentCode();
		for (let i = 0; i < 5; i++) await t.verify("not-a-code");
		expect(await (await t.verify(second)).json()).toHaveProperty("error");
	});

	it("allows the fifth guess but only one concurrent successful redemption", async () => {
		const t = await setup();
		await t.request();
		for (let i = 0; i < 4; i++) await t.verify("wrong");
		const replies = await Promise.all([
			t.verify(t.sentCode()),
			t.verify(t.sentCode()),
		]);
		const bodies = (await Promise.all(replies.map((r) => r.json()))) as Array<{
			sessionToken?: string;
		}>;
		expect(bodies.filter((r) => r.sessionToken)).toHaveLength(1);
		expect(await t.db.select().from(osShareSessions)).toHaveLength(1);
	});

	it("limits sends to three per email and twenty per IP in a rolling fifteen minutes", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-11-10T18:00:00Z"));
		const t = await setup();
		await Promise.all(Array.from({ length: 8 }, () => t.request()));
		expect(t.send).toHaveBeenCalledTimes(3);
		for (let i = 0; i < 25; i++)
			await t.request({ email: `stranger${i}@example.test` });
		expect(await t.db.select().from(osShareEmailCodes)).toHaveLength(20);
		await t.request({ email: "guest@example.test", ip: "192.0.2.2" });
		expect(t.send).toHaveBeenCalledTimes(3);
		vi.setSystemTime(new Date("2026-11-10T18:15:00Z"));
		await t.request();
		expect(t.send).toHaveBeenCalledTimes(4);
	});

	it("refuses a removed invitee's unredeemed code and an expired session", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-11-10T18:00:00Z"));
		const t = await setup();
		await t.request();
		const opened = (await (await t.verify(t.sentCode())).json()) as {
			sessionToken: string;
		};
		const read = () => handleOsShareSessionRead(t.db, opened.sessionToken);
		vi.setSystemTime(new Date("2026-11-17T17:59:59Z"));
		expect((await read()).status).toBe(200);
		vi.setSystemTime(new Date("2026-11-17T18:00:00Z"));
		expect((await read()).status).toBe(404);
		await t.request();
		await t.db.delete(osShareLinkInvitees);
		expect(await (await t.verify(t.sentCode())).json()).toHaveProperty("error");
	});
});
