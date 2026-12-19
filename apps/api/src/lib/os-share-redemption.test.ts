import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import {
	requestOsShareEmailCode,
	verifyOsShareEmailCode,
} from "./os-share-email-code";
import { organizations } from "@tedix/db/schema/organizations";
import { apiKeys } from "@tedix/db/schema/api-keys";
import { externalAgentPrincipals } from "@tedix/db/schema/external-agent-identity";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { tedis } from "@tedix/db/schema/tedis";
import { eq } from "drizzle-orm";
import { DatabaseSync } from "node:sqlite";
import {
	createOsShareLink,
	restrictOsShareLink,
	revokeOsShareLink,
} from "@tedix/db/queries/os-shares";
import { listOsShareEmailOpens } from "@tedix/db/queries/os-share-guests";
import { createOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { createOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	createOsOutput,
	createOsOutputRevision,
} from "../services/workspace-output-revisions";
import { createDbQueryClient } from "@tedix/db/query-client";
import { osWorkspaceCollaborators } from "@tedix/db/schema/os-collaborators";
import {
	type NewOsShareLinkRow,
	osShareLinkInvitees,
	osShareEmailCodes,
	osShareLinks,
	osShareSessions,
} from "@tedix/db/schema/os-shares";
import { osGadgetRevisions, osGadgets } from "@tedix/db/schema/os-gadgets";
import {
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import {
	osOutputRevisions,
	osOutputs,
} from "@tedix/db/tenant-store/outputs-schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	generateOsShareToken,
	handleOsShareOpen,
	handleOsSharePreview,
	handleOsShareRedemption,
	handleOsShareSessionRead,
	hashOsShareToken,
} from "./os-share-redemption";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			organizations,
			organizationMembers,
			tedis,
			externalAgentPrincipals,
			apiKeys,
			osOutputs,
			osOutputRevisions,
			osWorkspaces,
			osWorkspaceResources,
			osGadgets,
			osGadgetRevisions,
			osShareLinks,
			osShareSessions,
			osShareLinkInvitees,
			osShareEmailCodes,
			osWorkspaceCollaborators,
		),
	);
	sqlite.exec(
		"INSERT INTO organizations (id, name, slug, logo_url, descope_tenant_id) VALUES ('org-1', 'Example', 'example', 'https://images.example.test/org.png', 'tenant-1'), ('org-2', 'Other', 'other', NULL, 'tenant-2');",
	);
	sqlite.exec(
		"INSERT INTO organization_members (id, organization_id, descope_user_id, email, name, role, status, kind) VALUES ('m-1', 'org-1', 'user-1', 'maya@example.test', 'Maya Chen', 'admin', 'active', 'human');",
	);
	workspaceOutputFixture(sqlite);
	return createDbQueryClient(createD1Facade(sqlite));
}

const PUBLIC_ID = "AbCdEfGhIjKlMnOpQrStUv";
const UNKNOWN_ID = "0000000000000000000000";
const HOST = "tenant-1";

async function openById(
	db: ReturnType<typeof fixture>,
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
	db: ReturnType<typeof fixture>,
	accessEnvelope: string | null = JSON.stringify({ version: 1, sources: [] }),
) {
	await createOsOutput(
		db,
		{
			...accountability,
			id: "out-1",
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
	db: ReturnType<typeof fixture>,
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
	const db = fixture();
	await seedOutput(db, accessEnvelope);
	const token = await seedShare(db, overrides);
	return { db, token };
}

async function seedGadget(
	db: ReturnType<typeof fixture>,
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
			const db = fixture();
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
		const db = fixture();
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

	it("returns not found for a standalone share with a corrupt app manifest", async () => {
		const db = fixture();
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
		await db
			.update(osShareLinks)
			.set({ disabledAt: null })
			.where(eq(osShareLinks.publicId, PUBLIC_ID));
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
		await db.insert(osShareLinkInvitees).values({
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
		await db.delete(osShareLinkInvitees);
		expect(
			(await handleOsShareSessionRead(db, sessionToken, undefined, asInvitee))
				.status,
		).toBe(404);
		await db.insert(osShareLinkInvitees).values({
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

describe("handleOsShareRedemption", () => {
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
		await createOsOutputRevision(db, {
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
		const db = fixture();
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
		const db = fixture();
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
		const db = fixture();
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
		const beforeMembers = await t.db.select().from(organizationMembers);
		const beforeWorkspaces = await t.db.select().from(osWorkspaces);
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
		expect(await t.db.select().from(organizationMembers)).toEqual(
			beforeMembers,
		);
		expect(await t.db.select().from(osWorkspaces)).toEqual(beforeWorkspaces);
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
		vi.useFakeTimers();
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
		vi.useFakeTimers();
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
		vi.useFakeTimers();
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
