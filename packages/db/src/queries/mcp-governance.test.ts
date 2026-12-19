import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { apps } from "../schema/apps";
import { organizations } from "../schema/organizations";
import { projects } from "../schema/projects";
import { tedis } from "../schema/tedis";
import { appTools } from "../schema/tools";
import { acceptWorkItem } from "./work-items/work-item-accept";
import { workAttempts } from "../schema/work-attempts";
import { workEvents } from "../schema/work-events";
import { workItems } from "../schema/work-items";
import { createD1Facade, type SyncSqliteDatabase } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import { coreTable } from "../core-store/client";
import {
	buildGrantScope,
	consumeGrant,
	createGrant,
	findActiveGrant,
	resolveToolApprovalGrant,
} from "@tedix/db/queries/mcp-grants";
import {
	findActionTypeOptIn,
	setActionTypeOptIn,
} from "@tedix/db/queries/mcp-action-type-opt-ins";
import {
	OWNED_CHANNEL_AUTHORIZATION_EVENT,
	OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY,
	OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
	signOwnedChannelAuthorizationProof,
} from "@tedix/db/queries/owned-channel-authorization";
import { resolveWorkItemAuthorization } from "@tedix/db/queries/mcp-governance";
import {
	listOrganizationAutoApproval,
	setOrganizationAutoApprovalEntry,
} from "@tedix/db/queries/mcp-auto-approval";

function realDb(
	beforePrepare?: (sql: string, sqlite: SyncSqliteDatabase) => void,
) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	// Leaves seed a running checkout without an admission; the Attempt fences
	// are not what this suite checks.
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		DROP TRIGGER work_attempt_admission_update_guard;`);
	return {
		db: createDbClient(createD1Facade(sqlite, { onPrepare: beforePrepare })),
		sqlite,
	};
}

const ORG = "org-1";
const OTHER_ORG = "org-2";
const SUBJECT = "tedi-1";
const APP = "shop";
const TOOL = "delete_order";
const NOW = "2026-07-25T12:00:00.000Z";
const AUTHORIZATION_SIGNING_SECRET = "owned-channel-test-signing-key";
const OWNED_CHANNEL = "example.com/blog";
const PUBLISHER_SLUG = "brand-lead";
const GATEWAY_ROUTE = {
	appSlug: "acme-gateway",
	toolId: "cms_blog__content_publish",
};
const OWNED_CHANNEL_SETTINGS = {
	channel: OWNED_CHANNEL,
	publisherTediId: SUBJECT,
	collection: "posts",
	locales: ["en"],
};

async function seedOrganizations(db: DbClient) {
	await db.insert(coreTable(db, organizations)).values([
		{
			id: ORG,
			name: "Example",
			slug: ORG,
			metadata: { ownedChannel: OWNED_CHANNEL_SETTINGS },
		},
		{ id: OTHER_ORG, name: "Other", slug: OTHER_ORG },
	]);
}

async function grantDb() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await seedOrganizations(db);
	return db;
}

async function declareRoute(db: DbClient, orgId: string, route: string) {
	const appId = `${orgId}-cms`;
	await db.insert(coreTable(db, apps)).values({
		id: appId,
		organizationId: orgId,
		slug: "cms",
		name: "cms",
	});
	await db.insert(coreTable(db, appTools)).values({
		id: `${appId}-publish`,
		appId,
		toolId: "content_publish",
		config: { ownedChannelPublish: { routes: [route] } },
		toolTypeId: "tool",
		title: "Publish",
	});
}

const CAMPAIGN = "promptwatch-repositioning";
const campaignWork = {
	orgId: ORG,
	admissionSpecRevision: "r1",
	title: "Improve the owned-channel campaign",
	workKind: "communication",
	disposition: "accepted",
	priority: "high",
	projectId: "project-1",
	accountableOwnerType: "tedi",
	accountableOwnerId: SUBJECT,
	acceptedAt: "2026-07-25T10:00:00.000Z",
	metadata: { marketingCampaign: { key: CAMPAIGN } },
	createdAt: "2026-07-25T09:00:00.000Z",
} satisfies Omit<typeof workItems.$inferInsert, "id">;

async function seedActiveTediLeaf(
	db: DbClient,
	{ id = "leaf-1", subjectId = SUBJECT } = {},
) {
	await db.insert(coreTable(db, workItems)).values({
		...campaignWork,
		id,
		accountableOwnerId: subjectId,
	});
	await db.insert(coreTable(db, workAttempts)).values({
		id: `checkout-${id}`,
		workItemId: id,
		orgId: ORG,
		executorType: "tedi",
		executorId: subjectId,
		runtimeState: "running",
		attemptNumber: 1,
		startedAt: "2026-07-25T10:00:00.000Z",
		heartbeatAt: "2026-07-25T10:00:00.000Z",
		metadata: {},
	});
	return id;
}

function authorizationBody(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		version: 1,
		campaignKey: CAMPAIGN,
		channel: OWNED_CHANNEL,
		allowedAction: "content_publish",
		contentRisk: "low",
		collection: "posts",
		contentIds: ["post-1"],
		validUntil: "2026-08-01T12:00:00.000Z",
		...overrides,
	});
}

async function makeAuthorization(
	workItemId: string,
	input: {
		authorType?: "user" | "tedi" | "external_agent" | "system";
		authorId?: string;
		body?: string;
		createdAt?: string;
		eventType?:
			| typeof OWNED_CHANNEL_AUTHORIZATION_EVENT
			| typeof OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT;
		sign?: boolean;
	} = {},
) {
	const id = crypto.randomUUID();
	const authorId = input.authorId ?? "owner-user-1";
	const body = input.body ?? authorizationBody();
	const eventType = input.eventType ?? OWNED_CHANNEL_AUTHORIZATION_EVENT;
	const createdAt = input.createdAt ?? "2026-07-25T11:00:00.000Z";
	const signature =
		input.sign !== false
			? await signOwnedChannelAuthorizationProof(AUTHORIZATION_SIGNING_SECRET, {
					commentId: id,
					workItemId,
					organizationId: ORG,
					authorId,
					eventType,
					body,
					createdAt,
				})
			: null;
	const payload: NonNullable<(typeof workEvents.$inferInsert)["payload"]> = {
		body,
	};
	if (signature) {
		payload[OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY] = { version: 1, signature };
	}
	return {
		id,
		workItemId,
		orgId: ORG,
		actorType: input.authorType ?? "user",
		actorId: authorId,
		eventType,
		payload,
		occurredAt: createdAt,
	} satisfies typeof workEvents.$inferInsert;
}

async function seedAuthorization(
	db: DbClient,
	...args: Parameters<typeof makeAuthorization>
) {
	await db
		.insert(coreTable(db, workEvents))
		.values(await makeAuthorization(...args));
}

const ownedChannelCall = {
	organizationId: ORG,
	subjectId: SUBJECT,
	...GATEWAY_ROUTE,
	args: { collection: "posts", id: "post-1" },
	authorizationSigningSecret: AUTHORIZATION_SIGNING_SECRET,
	nowIso: NOW,
};

type CallOverrides = Partial<
	Parameters<typeof resolveWorkItemAuthorization>[1]
>;

const grantKey = {
	organizationId: ORG,
	subjectId: SUBJECT,
	appSlug: APP,
	toolId: TOOL,
	grantKind: "always" as const,
};
const onceKey = { ...grantKey, grantKind: "once" as const };

describe("buildGrantScope / buildGrantScopeCandidates", () => {
	it("rejects a half-open '*:tool' pattern (would leak across apps)", () => {
		expect(() => buildGrantScope("*", TOOL)).toThrow();
	});
});

describe("MCP tool-approval grants on Postgres", () => {
	it("a grant never satisfies a call that differs in tool, app, organization, subject or kind", async () => {
		const db = await grantDb();
		await createGrant(db, grantKey);

		for (const different of [
			{ toolId: "delete_orders_bulk" },
			{ appSlug: "shopify" },
			{ organizationId: OTHER_ORG },
			{ subjectId: "tedi-2" },
			{ grantKind: "once" as const },
		]) {
			expect(
				await findActiveGrant(db, { ...grantKey, ...different }),
			).toBeUndefined();
		}
		expect(await findActiveGrant(db, grantKey)).toBeDefined();
	});

	it("uses app wildcards only within their app and prefers exact grants", async () => {
		const db = await grantDb();
		await createGrant(db, { ...grantKey, toolId: "*" });
		const exact = await createGrant(db, grantKey);

		expect(
			await findActiveGrant(db, { ...grantKey, toolId: "any_tool_at_all" }),
		).toBeDefined();
		expect(
			await findActiveGrant(db, { ...grantKey, appSlug: "other-app" }),
		).toBeUndefined();
		expect((await findActiveGrant(db, grantKey))?.id).toBe(exact.id);
	});

	it("an expired grant never satisfies a call, while a NULL expiry never expires", async () => {
		const db = await grantDb();
		await createGrant(db, {
			...grantKey,
			expiresAt: "2026-01-01T00:00:00.000Z",
		});
		await createGrant(db, { ...grantKey, toolId: "forever", expiresAt: null });

		expect(
			await findActiveGrant(db, {
				...grantKey,
				nowIso: "2026-06-01T00:00:00.000Z",
			}),
		).toBeUndefined();
		expect(
			await findActiveGrant(db, {
				...grantKey,
				nowIso: "2025-06-01T00:00:00.000Z",
			}),
		).toBeDefined();
		expect(
			await findActiveGrant(db, {
				...grantKey,
				toolId: "forever",
				nowIso: "2099-01-01T00:00:00.000Z",
			}),
		).toBeDefined();
	});

	it("allows only the grant's organization to consume it, and only once under concurrent calls", async () => {
		const db = await grantDb();
		const grant = await createGrant(db, onceKey);

		const wrongOrg = await consumeGrant(db, {
			grantId: grant.id,
			organizationId: OTHER_ORG,
		});
		expect(wrongOrg.consumed).toBe(false);
		const results = await Promise.all([
			resolveToolApprovalGrant(db, onceKey),
			resolveToolApprovalGrant(db, onceKey),
		]);

		expect(results.filter((r) => r.approved)).toHaveLength(1);
		expect(await findActiveGrant(db, onceKey)).toBeUndefined();
	});

	it("resolveToolApprovalGrant fails closed without a grant, and an 'always' grant approves repeatably", async () => {
		const db = await grantDb();
		expect(await resolveToolApprovalGrant(db, grantKey)).toEqual({
			approved: false,
			grantId: null,
		});

		const grant = await createGrant(db, grantKey);
		for (let call = 0; call < 2; call++) {
			expect(await resolveToolApprovalGrant(db, grantKey)).toEqual({
				approved: true,
				grantId: grant.id,
			});
		}
	});
});

describe("organization auto-approval changes on Postgres", () => {
	it("records groups and tools per organization, and a tool flips between added and asking", async () => {
		const db = await grantDb();
		const set = (
			kind: "group_off" | "tool_on" | "tool_off",
			value: string,
			enabled: boolean,
			organizationId = ORG,
		) =>
			setOrganizationAutoApprovalEntry(db, {
				organizationId,
				kind,
				value,
				enabled,
				reason: "set by user:owner-1",
				nowIso: NOW,
			});
		const list = (organizationId: string) =>
			listOrganizationAutoApproval(db, { organizationId, nowIso: NOW });
		await set("group_off", "runs", true);
		await set("group_off", "runs", true);
		await set("tool_on", "Request_OS_Workspace_File_Upload", true);
		await set("tool_off", "rename_os_output", true, OTHER_ORG);
		expect(await list(ORG)).toEqual({
			disabledGroups: ["runs"],
			addedTools: ["request_os_workspace_file_upload"],
			removedTools: [],
		});
		await set("tool_off", "request_os_workspace_file_upload", true);
		await set("group_off", "runs", false);
		expect(await list(ORG)).toEqual({
			disabledGroups: [],
			addedTools: [],
			removedTools: ["request_os_workspace_file_upload"],
		});
		expect(await list(OTHER_ORG)).toEqual({
			disabledGroups: [],
			addedTools: [],
			removedTools: ["rename_os_output"],
		});
	});
});

describe("organization opt-in per tool action type on Postgres", () => {
	it("keeps opt-ins scoped to the organization and action, never to a per-subject grant", async () => {
		const db = await grantDb();
		const optIn = (enabled: boolean) =>
			setActionTypeOptIn(db, {
				organizationId: ORG,
				actionType: "comment_on_issue",
				enabled,
				reason: "set by user:owner-1",
				nowIso: NOW,
			});
		const find = (organizationId: string, actionType: string) =>
			findActionTypeOptIn(db, { organizationId, actionType, nowIso: NOW });
		const first = await optIn(true);
		expect((await optIn(true))?.grantId).toBe(first?.grantId);
		expect(await find(ORG, "comment_on_issue")).toMatchObject({
			actionType: "comment_on_issue",
		});
		expect(await find(ORG, "close_issue")).toBeUndefined();
		expect(await find(OTHER_ORG, "comment_on_issue")).toBeUndefined();

		expect(
			await resolveToolApprovalGrant(db, {
				...grantKey,
				appSlug: "action_type",
				toolId: "comment_on_issue",
			}),
		).toEqual({ approved: false, grantId: null });
		await optIn(false);
		expect(await find(ORG, "comment_on_issue")).toBeUndefined();
	});
});

it.each(["d1", "postgres"] as const)(
	"binds website calls to the accepted scope and the live Attempt on %s",
	async (store) => {
		const db = await governanceDb(store);
		await seedOrganizations(db);
		await db.insert(coreTable(db, projects)).values({
			id: "project",
			orgId: ORG,
			key: "WEB",
			name: "Website",
			createdAt: NOW,
		});
		const items = coreTable(db, workItems);
		const attempts = coreTable(db, workAttempts);
		const id = "website";
		const commit = "a".repeat(40);
		const page = { collection: "pages", id: "home", _rev: "reviewed-revision" };
		await db.insert(items).values({
			id,
			orgId: ORG,
			projectId: "project",
			title: "Update website",
			workKind: "coding",
			disposition: "proposed",
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
			admissionSpecRevision: "proposal",
			createdAt: NOW,
		});
		await acceptWorkItem(db, {
			orgId: ORG,
			workItemId: id,
			actor: { type: "user", id: "owner" },
			acceptanceContract: {
				version: 1,
				doneLooksLike: "Activate the reviewed theme",
			},
			acceptedAt: NOW,
			websiteAuthorization: {
				scope: { site: "example", sourceCommit: commit, content: [page] },
				signingSecret: AUTHORIZATION_SIGNING_SECRET,
			},
		});
		const expiresAt = "2026-07-26T12:00:00.000Z";
		await db.insert(attempts).values({
			id: "attempt",
			orgId: ORG,
			workItemId: id,
			admissionId: "admission",
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "session",
			externalSessionKey: "t3:website-test",
			attemptNumber: 1,
			runtimeState: "running",
			startedAt: NOW,
			heartbeatAt: NOW,
			expiresAt,
		});
		const site = { site: "example", sessionId: "session" };
		const call = {
			...ownedChannelCall,
			subjectId: "agent",
			websiteCall: { ...site, action: "theme_deploy" },
			args: { sourceCommit: commit },
		} satisfies Parameters<typeof resolveWorkItemAuthorization>[1];
		const approved = async (overrides: CallOverrides = {}) =>
			(
				await resolveWorkItemAuthorization(db, {
					...call,
					...overrides,
				})
			).approved;
		const candidateId = `cms-12345678-1234-1234-1234-123456789012-e0-v1-s${commit}`;
		const otherCandidateId = candidateId.replace(/a$/, "b");
		const stage = { ...site, action: "stage_theme" as const };
		const preview = { ...site, action: "get_theme_candidate" as const };
		const read = { ...site, action: "media_list" as const };
		const publish = { ...site, action: "content_publish" as const };
		const cases: [string, CallOverrides, boolean][] = [
			["deploy of the accepted commit", {}, true],
			["deploy of the accepted candidate", { args: { candidateId } }, true],
			["stage of the accepted commit", { websiteCall: stage }, true],
			[
				"stage of another commit",
				{ websiteCall: stage, args: { sourceCommit: "b".repeat(40) } },
				false,
			],
			[
				"preview of the accepted candidate",
				{ websiteCall: preview, args: { candidateId } },
				true,
			],
			["preview without a candidate", { websiteCall: preview }, false],
			[
				"preview of another candidate",
				{ websiteCall: preview, args: { candidateId: otherCandidateId } },
				false,
			],
			["read-only media list", { websiteCall: read, args: {} }, true],
			[
				"publish of the reviewed page",
				{ websiteCall: publish, args: page },
				true,
			],
			[
				"publish of another revision",
				{ websiteCall: publish, args: { ...page, _rev: "other" } },
				false,
			],
			[
				"another site",
				{ websiteCall: { ...site, site: "other", action: "theme_deploy" } },
				false,
			],
			[
				"another session",
				{
					websiteCall: { ...site, sessionId: "other", action: "theme_deploy" },
				},
				false,
			],
			["after the Attempt expired", { nowIso: expiresAt }, false],
		];
		for (const [label, overrides, expected] of cases) {
			expect(await approved(overrides), label).toBe(expected);
		}
		await db
			.update(attempts)
			.set({ runtimeState: "finished", outcome: "succeeded", finishedAt: NOW })
			.where(eq(attempts.id, "attempt"));
		expect(
			await approved({ websiteCall: read, args: {} }),
			"read after the Attempt finished",
		).toBe(false);
	},
	120000,
);

const revocationBody = JSON.stringify({
	version: 1,
	campaignKey: CAMPAIGN,
	reason: "owner paused the campaign",
});

async function governanceDb(
	store: "d1" | "postgres",
	beforePrepare?: Parameters<typeof realDb>[0],
	onQuery?: (sql: string) => void,
) {
	if (store === "d1") return realDb(beforePrepare).db;
	const { db, engine, close } = await createMigratedPostgres(onQuery);
	onTestFinished(close);
	// Seed already-admitted checkouts; keep foreign keys and other triggers on.
	await engine.exec(`
		ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard;
		ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_update_guard;
	`);
	return db;
}

describe.each(["d1", "postgres"] as const)(
	"Work Item owned-channel authorization on %s",
	(store) => {
		async function seeded(
			authorize = true,
			race?: Awaited<ReturnType<typeof makeAuthorization>>,
		) {
			let racedWrite: Promise<unknown> | undefined;
			const db: DbClient = await governanceDb(
				store,
				(statement, sqlite) => {
					if (!race || !statement.includes("owned-channel-linearization"))
						return;
					sqlite
						.prepare(`INSERT INTO work_events
					(id, work_item_id, org_id, actor_type, actor_id, event_type, payload, occurred_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
						.run(
							race.id,
							race.workItemId,
							race.orgId,
							race.actorType,
							race.actorId,
							race.eventType,
							JSON.stringify(race.payload),
							race.occurredAt,
						);
				},
				(statement) => {
					if (!race || !statement.includes("owned-channel-linearization"))
						return;
					// The fixture queues this insert before sending the final read.
					racedWrite = Promise.resolve(
						db.insert(coreTable(db, workEvents)).values(race).execute(),
					);
				},
			);
			await seedOrganizations(db);
			await db.insert(coreTable(db, tedis)).values({
				id: SUBJECT,
				organizationId: ORG,
				name: PUBLISHER_SLUG,
				slug: PUBLISHER_SLUG,
				status: "active",
			});
			await declareRoute(
				db,
				ORG,
				`${GATEWAY_ROUTE.appSlug}:${GATEWAY_ROUTE.toolId}`,
			);
			await db.insert(coreTable(db, projects)).values({
				id: campaignWork.projectId,
				orgId: ORG,
				key: "MARKETING",
				name: "Marketing",
				status: "active",
				createdAt: campaignWork.createdAt,
			});
			const leafId = await seedActiveTediLeaf(db);
			if (authorize) await seedAuthorization(db, leafId);
			return { db, leafId, pendingRace: () => racedWrite };
		}
		const resolve = (db: DbClient, overrides: CallOverrides = {}) =>
			resolveWorkItemAuthorization(db, { ...ownedChannelCall, ...overrides });
		const denied = (reason: string, extra: Record<string, unknown> = {}) => ({
			approved: false,
			reason,
			...extra,
		});

		it("refuses a route the organization did not declare, or declared only in another organization, or a neighbouring tool", async () => {
			const { db } = await seeded();
			await declareRoute(db, OTHER_ORG, "other-gateway:content_publish");
			for (const route of [
				{ appSlug: "acme-gateway", toolId: "cms_old__content_publish" },
				{ appSlug: "other-gateway", toolId: "content_publish" },
				{ appSlug: "acme-gateway", toolId: "cms_blog__content_unpublish" },
			]) {
				await expect(resolve(db, route)).resolves.toMatchObject(
					denied("tool_scope_mismatch"),
				);
			}
		});

		it("approves only the configured collection, locales and content, and needs a configured publisher", async () => {
			const { db, leafId } = await seeded();
			await expect(
				resolve(db, {
					args: { collection: "posts", id: "post-1", locale: "en" },
				}),
			).resolves.toMatchObject({
				approved: true,
				workItemId: leafId,
				campaignKey: CAMPAIGN,
			});
			await expect(
				resolve(db, {
					args: { collection: "posts", id: "post-1", locale: "de" },
				}),
			).resolves.toMatchObject(denied("argument_scope_mismatch"));
			await expect(
				resolve(db, { args: { collection: "pages", id: "page-1" } }),
			).resolves.toMatchObject(denied("argument_scope_mismatch"));
			await expect(
				resolve(db, {
					args: { collection: "posts", id: "post-not-authorized" },
				}),
			).resolves.toMatchObject(denied("no_current_user_authorization"));
			const orgs = coreTable(db, organizations);
			await db
				.update(orgs)
				.set({
					metadata: {
						ownedChannel: { ...OWNED_CHANNEL_SETTINGS, collection: "pages" },
					},
				})
				.where(eq(orgs.id, ORG));
			await expect(
				resolve(db, { args: { collection: "pages", id: "post-1" } }),
			).resolves.toMatchObject(denied("no_current_user_authorization"));
			await db
				.update(orgs)
				.set({
					metadata: {
						ownedChannel: {
							channel: OWNED_CHANNEL,
							collection: "posts",
							locales: ["en"],
						},
					},
				})
				.where(eq(orgs.id, ORG));
			await expect(resolve(db)).resolves.toMatchObject(
				denied("owned_channel_not_configured"),
			);
		});

		it("rejects a receipt whose body was changed without replacing its signature", async () => {
			const { db, leafId } = await seeded(false);
			const receipt = await makeAuthorization(leafId);
			await db.insert(coreTable(db, workEvents)).values({
				...receipt,
				payload: {
					...receipt.payload,
					body: authorizationBody({ contentIds: ["post-1", "post-forged"] }),
				},
			});
			await expect(resolve(db)).resolves.toMatchObject(
				denied("no_current_user_authorization"),
			);
		});

		it("sees a signed revocation inserted at the final authorization read", async () => {
			const event = await makeAuthorization("leaf-1", {
				eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
				body: revocationBody,
				createdAt: "2026-07-25T11:30:00.000Z",
			});
			const { db, leafId, pendingRace } = await seeded(true, event);

			await expect(resolve(db)).resolves.toMatchObject(
				denied("authorization_revoked", { workItemId: leafId }),
			);
			await pendingRace();
		});

		it("honors an external agent's same-time revocation until a later explicit authorization", async () => {
			const { db, leafId } = await seeded();
			await seedAuthorization(db, leafId, {
				eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
				body: revocationBody,
				authorType: "external_agent",
				authorId: "external-agent-principal-1",
			});
			await expect(resolve(db)).resolves.toMatchObject(
				denied("authorization_revoked", { workItemId: leafId }),
			);
			await seedAuthorization(db, leafId, {
				createdAt: "2026-07-25T11:30:00.000Z",
			});

			await expect(resolve(db)).resolves.toMatchObject({
				approved: true,
				reason: "active_user_receipt",
				workItemId: leafId,
			});
		});

		it("denies when the campaign project is paused", async () => {
			const { db } = await seeded();
			const table = coreTable(db, projects);
			await db
				.update(table)
				.set({ status: "paused" })
				.where(eq(table.id, "project-1"));

			await expect(resolve(db)).resolves.toMatchObject(
				denied("no_active_tedi_leaf"),
			);
		});

		it.each([
			["unsigned", { sign: false }],
			["malformed", { body: "not-json" }],
			["expired", { body: authorizationBody({ validUntil: NOW }) }],
			[
				"overlong",
				{ body: authorizationBody({ validUntil: "2026-09-01T11:00:00.000Z" }) },
			],
			["system-authored", { authorType: "system" }],
			["unattributed", { authorId: " " }],
			[
				"for another channel",
				{ body: authorizationBody({ channel: "old.example.com/blog" }) },
			],
			[
				"for another campaign",
				{ body: authorizationBody({ campaignKey: "unrelated-campaign" }) },
			],
			[
				"self-authorized",
				{
					authorType: "tedi",
					authorId: SUBJECT,
					body: authorizationBody({ validUntil: "2026-07-30T12:00:00.000Z" }),
				},
			],
		] satisfies [
			string,
			NonNullable<Parameters<typeof makeAuthorization>[1]>,
		][])("denies a receipt that is %s", async (_label, entry) => {
			const { db, leafId } = await seeded(false);
			await seedAuthorization(db, leafId, entry);
			await expect(resolve(db)).resolves.toMatchObject(
				denied("no_current_user_authorization", { workItemId: leafId }),
			);
		});

		it("approves an external-agent or a different tedi's receipt within the agent window", async () => {
			// The default fixture window (7 days + 1 hour) is beyond what an agent may grant.
			const withinAgentWindow = authorizationBody({
				validUntil: "2026-07-30T12:00:00.000Z",
			});
			for (const [authorType, authorId] of [
				["external_agent", "external-agent-principal-1"],
				["tedi", "tedi-reviewer"],
			] as const) {
				const { db, leafId } = await seeded(false);
				await seedAuthorization(db, leafId, {
					authorType,
					authorId,
					body: withinAgentWindow,
				});

				await expect(resolve(db)).resolves.toMatchObject({
					approved: true,
					workItemId: leafId,
				});
			}
		});

		it("holds a non-human authorizer to the shorter agent window, not the 30-day human ceiling", async () => {
			// 14 days out: inside the human ceiling, past the agent one.
			const body = authorizationBody({
				validUntil: "2026-08-08T11:00:00.000Z",
			});
			for (const authorType of ["external_agent", "tedi"] as const) {
				const { db, leafId } = await seeded(false);
				await seedAuthorization(db, leafId, {
					authorType,
					authorId: `${authorType}-principal`,
					body,
				});
				await expect(resolve(db)).resolves.toMatchObject(
					denied("no_current_user_authorization", { workItemId: leafId }),
				);
			}

			const { db, leafId } = await seeded(false);
			await seedAuthorization(db, leafId, { body });
			await expect(resolve(db)).resolves.toMatchObject({
				approved: true,
				workItemId: leafId,
			});
		});

		it("denies a receipt on another leaf or for another tedi", async () => {
			const { db, leafId } = await seeded(false);
			const otherLeaf = await seedActiveTediLeaf(db, {
				id: "leaf-2",
				subjectId: "tedi-2",
			});
			await seedAuthorization(db, otherLeaf);

			await expect(resolve(db)).resolves.toMatchObject(
				denied("no_current_user_authorization", { workItemId: leafId }),
			);
		});

		it("denies an ambiguous active claim instead of choosing a receipt", async () => {
			const { db } = await seeded();
			await seedActiveTediLeaf(db, { id: "leaf-2" });

			await expect(resolve(db)).resolves.toMatchObject(
				denied("ambiguous_active_tedi_leaf"),
			);
		});

		it("denies released, expired, non-publisher, and non-leaf claim projections", async () => {
			for (const mutation of [
				"released",
				"expired",
				"non-publisher",
				"non-leaf",
			]) {
				const { db, leafId } = await seeded();
				const attempts = coreTable(db, workAttempts);
				const orgs = coreTable(db, organizations);
				if (mutation === "released") {
					await db
						.update(attempts)
						.set({
							runtimeState: "finished",
							outcome: "succeeded",
							finishedAt: NOW,
						})
						.where(eq(attempts.workItemId, leafId));
				} else if (mutation === "expired") {
					await db
						.update(attempts)
						.set({ expiresAt: "2026-07-25T11:59:59.000Z" })
						.where(eq(attempts.workItemId, leafId));
				} else if (mutation === "non-publisher") {
					await db
						.update(orgs)
						.set({
							metadata: {
								ownedChannel: {
									...OWNED_CHANNEL_SETTINGS,
									publisherTediId: "tedi-other",
								},
							},
						})
						.where(eq(orgs.id, ORG));
				} else {
					await db.insert(coreTable(db, workItems)).values({
						...campaignWork,
						id: "child-1",
						parentWorkItemId: leafId,
					});
				}

				await expect(resolve(db)).resolves.toMatchObject(
					denied("no_active_tedi_leaf"),
				);
			}
		});
	},
);
