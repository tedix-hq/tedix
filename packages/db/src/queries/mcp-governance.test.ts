import type { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { projects } from "../schema/projects";
import { acceptWorkItem } from "./work-items/work-item-accept";
import { workAttempts, workEvents, workItems } from "../schema/work-items";
import { createD1Facade, type SyncSqliteDatabase } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedStore } from "../test/migrated-stores";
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
	listActionTypeOptIns,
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

/**
 * MCP tool-approval grant lifecycle against a REAL in-memory SQLite engine via
 * the production createDbClient path (mirrors work-items-lease-sweep.test.ts).
 *
 * Invariants under test (see the CRITICAL SECURITY INVARIANTS in the batch
 * task): exact-scope matching (no prefix/substring leakage), org isolation,
 * exactly-once consumption of a "once" grant under a real concurrent race,
 * expiry enforcement, and fail-closed behavior on absence/malformed input.
 */

const sqliteByDb = new WeakMap<object, DatabaseSync>();

function realDb(
	beforePrepare?: (sql: string, sqlite: SyncSqliteDatabase) => void,
): DbClient {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Leaves seed a running checkout without an admission; the Attempt fences
	// are not what this suite checks.
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		DROP TRIGGER work_attempt_admission_update_guard;`);
	const db = createDbClient(
		createD1Facade(sqlite, { onPrepare: beforePrepare }),
	);
	sqliteByDb.set(db, sqlite);
	return db;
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
const DIRECT_ROUTE = { appSlug: "acme-cms", toolId: "content_publish" };
const OWNED_CHANNEL_SETTINGS = {
	channel: OWNED_CHANNEL,
	publisherTediId: SUBJECT,
	collection: "posts",
	locales: ["en"],
};

async function seedActiveTediLeaf(
	db: DbClient,
	input: {
		id?: string;
		subjectId?: string;
		status?: "claimed" | "in_progress" | "done" | "cancelled";
		parentWorkItemId?: string;
	} = {},
): Promise<string> {
	const id = input.id ?? "leaf-1";
	const subjectId = input.subjectId ?? SUBJECT;
	const sqlite = sqliteByDb.get(db);
	if (!sqlite) throw new Error("missing test sqlite");
	sqlite
		.prepare(
			"INSERT OR IGNORE INTO tedis (id, organization_id, name, slug, status) VALUES (?, ?, ?, ?, 'active')",
		)
		.run(subjectId, ORG, PUBLISHER_SLUG, PUBLISHER_SLUG);
	sqlite
		.prepare(
			"INSERT OR IGNORE INTO organizations (id, name, slug, metadata) VALUES (?, ?, ?1, ?)",
		)
		.run(
			ORG,
			"Example",
			JSON.stringify({ ownedChannel: OWNED_CHANNEL_SETTINGS }),
		);
	// The organization's own publisher declaration, as the MCP edge reads it.
	sqlite
		.prepare(
			"INSERT OR IGNORE INTO apps (id, organization_id, slug, name) VALUES (?, ?, ?, ?3)",
		)
		.run("cms-app", ORG, "cms");
	sqlite
		.prepare(
			"INSERT OR IGNORE INTO app_tools (id, app_id, tool_id, config, tool_type_id, title) VALUES (?, ?, ?, ?, 'tool', ?3)",
		)
		.run(
			"cms-publish",
			"cms-app",
			"content_publish",
			JSON.stringify({
				ownedChannelPublish: {
					routes: [
						`${GATEWAY_ROUTE.appSlug}:${GATEWAY_ROUTE.toolId}`,
						`${DIRECT_ROUTE.appSlug}:${DIRECT_ROUTE.toolId}`,
					],
					connectionLabels: ["acme"],
				},
			}),
		);
	await db
		.insert(projects)
		.values({
			id: "project-1",
			orgId: ORG,
			key: "MARKETING",
			name: "Marketing",
			status: "active",
			createdAt: "2026-07-25T08:00:00.000Z",
		})
		.onConflictDoNothing();
	await db.insert(workItems).values({
		id,
		orgId: ORG,
		admissionSpecRevision: "r1",
		title: "Improve the owned-channel campaign",
		workKind: "communication",
		disposition:
			input.status === "done"
				? "completed"
				: input.status === "cancelled"
					? "cancelled"
					: "accepted",
		priority: "high",
		projectId: "project-1",
		accountableOwnerType: "tedi",
		accountableOwnerId: subjectId,
		acceptedAt: "2026-07-25T10:00:00.000Z",
		parentWorkItemId: input.parentWorkItemId,
		metadata: {
			marketingCampaign: { key: "promptwatch-repositioning" },
		},
		createdAt: "2026-07-25T09:00:00.000Z",
	});
	await db.insert(workAttempts).values({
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
		campaignKey: "promptwatch-repositioning",
		channel: OWNED_CHANNEL,
		allowedAction: "content_publish",
		contentRisk: "low",
		collection: "posts",
		contentIds: ["post-1"],
		validUntil: "2026-08-01T12:00:00.000Z",
		...overrides,
	});
}

async function seedAuthorization(
	db: DbClient,
	workItemId: string,
	input: {
		authorType?: "user" | "tedi" | "external_agent" | "system";
		authorId?: string;
		body?: string;
		createdAt?: string;
		eventType?: string;
		sign?: boolean;
	} = {},
): Promise<void> {
	const id = crypto.randomUUID();
	const authorId = input.authorId ?? "owner-user-1";
	const body = input.body ?? authorizationBody();
	const eventType = input.eventType ?? OWNED_CHANNEL_AUTHORIZATION_EVENT;
	const createdAt = input.createdAt ?? "2026-07-25T11:00:00.000Z";
	const signature =
		input.sign !== false &&
		authorId &&
		(eventType === OWNED_CHANNEL_AUTHORIZATION_EVENT ||
			eventType === OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT)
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
	await db.insert(workEvents).values({
		id,
		workItemId,
		orgId: ORG,
		actorType: input.authorType ?? "user",
		actorId: authorId,
		eventType,
		payload: signature
			? {
					body,
					[OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY]: {
						version: 1,
						signature,
					},
				}
			: { body },
		occurredAt: createdAt,
	});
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

describe("MCP tool-approval grants — real SQLite lifecycle", () => {
	it("a grant never satisfies a call that differs in tool, app, organization, subject or kind", async () => {
		const db = realDb();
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

	it("an app-wildcard grant covers any tool in that app but not other apps", async () => {
		const db = realDb();
		await createGrant(db, { ...grantKey, toolId: "*" });

		expect(
			await findActiveGrant(db, { ...grantKey, toolId: "any_tool_at_all" }),
		).toBeDefined();
		expect(
			await findActiveGrant(db, { ...grantKey, appSlug: "other-app" }),
		).toBeUndefined();
	});

	it("an expired grant never satisfies a call, while a NULL expiry never expires", async () => {
		const db = realDb();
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

	it("consumeGrant refuses the wrong organization, and a consumed 'once' grant is no longer active", async () => {
		const db = realDb();
		const grant = await createGrant(db, onceKey);

		const wrongOrg = await consumeGrant(db, {
			grantId: grant.id,
			organizationId: OTHER_ORG,
		});
		expect(wrongOrg.consumed).toBe(false);
		const rightOrg = await consumeGrant(db, {
			grantId: grant.id,
			organizationId: ORG,
		});
		expect(rightOrg.consumed).toBe(true);
		expect(await findActiveGrant(db, onceKey)).toBeUndefined();
	});

	it("resolveToolApprovalGrant races: exactly one of two concurrent 'once' calls is approved", async () => {
		const db = realDb();
		await createGrant(db, onceKey);

		const results = await Promise.all([
			resolveToolApprovalGrant(db, onceKey),
			resolveToolApprovalGrant(db, onceKey),
		]);

		expect(results.filter((r) => r.approved)).toHaveLength(1);
	});

	it("resolveToolApprovalGrant fails closed without a grant, and an 'always' grant approves repeatably", async () => {
		const db = realDb();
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

	it("most-specific scope wins: an exact-tool grant is returned over a same-app wildcard grant", async () => {
		const db = realDb();
		await createGrant(db, { ...grantKey, toolId: "*" });
		const exact = await createGrant(db, grantKey);

		expect((await findActiveGrant(db, grantKey))?.id).toBe(exact.id);
	});
});

describe("organization auto-approval changes — real SQLite", () => {
	it("records groups and tools per organization, and a tool flips between added and asking", async () => {
		const db = realDb();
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
		expect(
			await listActionTypeOptIns(db, { organizationId: ORG, nowIso: NOW }),
		).toEqual([]);
	});
});

describe("organization opt-in per tool action type — real SQLite", () => {
	it("turns on once, stays org-scoped, and turns off without deleting history", async () => {
		const db = realDb();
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

		await optIn(false);
		expect(await find(ORG, "comment_on_issue")).toBeUndefined();
		expect(
			sqliteByDb
				.get(db)
				?.prepare("SELECT count(*) AS n FROM mcp_tool_approval_grants")
				.get(),
		).toEqual({ n: 1 });
	});

	it("never satisfies a per-subject tool grant lookup", async () => {
		const db = realDb();
		await setActionTypeOptIn(db, {
			organizationId: ORG,
			actionType: "comment_on_issue",
			enabled: true,
			reason: "set by user:owner-1",
		});
		expect(
			await resolveToolApprovalGrant(db, {
				...grantKey,
				appSlug: "action_type",
				toolId: "comment_on_issue",
			}),
		).toEqual({ approved: false, grantId: null });
	});
});

it.each(["d1", "postgres"] as const)(
	"binds website calls to the accepted scope and the live Attempt on %s",
	async (store) => {
		const pg =
			store === "postgres" ? await createMigratedStore(store) : undefined;
		if (pg) {
			onTestFinished(pg.close);
			// Seed the already-admitted Attempt, as in the SQLite fixture above.
			await pg.engine!.exec("SET session_replication_role = replica");
		}
		const db = pg?.db ?? realDb();
		const items = coreTable(db, workItems);
		const attempts = coreTable(db, workAttempts);
		const events = coreTable(db, workEvents);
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
		const [receipt] = await db
			.select({ payload: events.payload })
			.from(events)
			.where(eq(events.eventType, "work.accepted"));
		expect(receipt?.payload.websiteAuthorization).toEqual({
			site: "example",
			sourceCommit: commit,
			content: [page],
		});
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
			expiresAt: "2026-08-03T12:00:00.000Z",
		});
		const site = { site: "example", sessionId: "session" };
		const call: CallOverrides = {
			...ownedChannelCall,
			subjectId: "agent",
			websiteCall: { ...site, action: "theme_deploy" },
			args: { sourceCommit: commit },
		};
		const approved = async (overrides: CallOverrides = {}) =>
			(
				await resolveWorkItemAuthorization(db, {
					...call,
					...overrides,
				} as never)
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
			[
				"deploy of another candidate",
				{ args: { candidateId: otherCandidateId } },
				false,
			],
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
			[
				"after the Attempt expired",
				{ nowIso: "2026-08-01T12:00:00.000Z" },
				false,
			],
		];
		for (const [label, overrides, expected] of cases) {
			expect(await approved(overrides), label).toBe(expected);
		}
		await db
			.update(attempts)
			.set({ runtimeState: "finished", outcome: "succeeded", finishedAt: NOW })
			.where(eq(attempts.id, "attempt"));
		expect(await approved(), "deploy after the Attempt finished").toBe(false);
		expect(
			await approved({ websiteCall: read, args: {} }),
			"read after the Attempt finished",
		).toBe(false);
	},
	120000,
);

const revocationBody = (reason = "owner paused the campaign") =>
	JSON.stringify({
		version: 1,
		campaignKey: "promptwatch-repositioning",
		reason,
	});

describe("Work Item owned-channel authorization — real SQLite", () => {
	async function seeded(
		options: Parameters<typeof seedActiveTediLeaf>[1] = {},
		authorize = true,
	) {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db, options);
		if (authorize) await seedAuthorization(db, leafId);
		return { db, leafId, sqlite: sqliteByDb.get(db)! };
	}
	const resolve = (db: DbClient, overrides: CallOverrides = {}) =>
		resolveWorkItemAuthorization(db, { ...ownedChannelCall, ...overrides });
	const denied = (reason: string, extra: Record<string, unknown> = {}) => ({
		approved: false,
		reason,
		...extra,
	});

	it("approves a matching user receipt on the one active tedi-owned leaf", async () => {
		const { db, leafId } = await seeded();

		await expect(resolve(db)).resolves.toMatchObject({
			approved: true,
			reason: "active_user_receipt",
			workItemId: leafId,
			campaignKey: "promptwatch-repositioning",
		});
	});

	it("refuses a route the organization did not declare, or declared only in another organization, or a neighbouring tool", async () => {
		const { db, sqlite } = await seeded();
		sqlite
			.prepare(
				"INSERT INTO apps (id, organization_id, slug, name) VALUES (?, ?, ?, ?3)",
			)
			.run("other-cms", OTHER_ORG, "cms");
		sqlite
			.prepare(
				"INSERT INTO app_tools (id, app_id, tool_id, config, tool_type_id, title) VALUES (?, ?, ?, ?, 'tool', ?3)",
			)
			.run(
				"other-publish",
				"other-cms",
				"content_publish",
				JSON.stringify({
					ownedChannelPublish: { routes: ["other-gateway:content_publish"] },
				}),
			);
		for (const route of [
			{ appSlug: "acme-gateway", toolId: "cms_old__content_publish" },
			{ appSlug: "other-gateway", toolId: "content_publish" },
			{ appSlug: "cms-other", toolId: "cms_other__content_publish" },
			{ appSlug: "acme-gateway", toolId: "cms_blog__content_unpublish" },
			{ appSlug: "acme-gateway", toolId: "cms_blog__content_update" },
		]) {
			await expect(resolve(db, route)).resolves.toMatchObject(
				denied("tool_scope_mismatch"),
			);
		}
	});

	it("honors a receipt only while it names the organization's configured channel", async () => {
		const { db, leafId, sqlite } = await seeded({}, false);
		await seedAuthorization(db, leafId, {
			body: authorizationBody({ channel: "old.example.com/blog" }),
		});
		await expect(resolve(db)).resolves.toMatchObject(
			denied("no_current_user_authorization"),
		);
		await seedAuthorization(db, leafId);
		sqlite.exec("UPDATE organizations SET metadata = '{}'");
		await expect(resolve(db)).resolves.toMatchObject(
			denied("owned_channel_not_configured"),
		);
	});

	it("approves only the configured collection, locales and content, and needs a configured publisher", async () => {
		const { db, sqlite } = await seeded();
		await expect(
			resolve(db, {
				args: { collection: "posts", id: "post-1", locale: "en" },
			}),
		).resolves.toMatchObject({ approved: true });
		await expect(
			resolve(db, {
				args: { collection: "posts", id: "post-1", locale: "de" },
			}),
		).resolves.toMatchObject(denied("argument_scope_mismatch"));
		await expect(
			resolve(db, { args: { collection: "pages", id: "page-1" } }),
		).resolves.toMatchObject(denied("argument_scope_mismatch"));
		await expect(
			resolve(db, { args: { collection: "posts", id: "post-not-authorized" } }),
		).resolves.toMatchObject(denied("no_current_user_authorization"));
		sqlite.exec(
			`UPDATE organizations SET metadata = json_set(metadata, '$.ownedChannel.collection', 'pages')`,
		);
		await expect(
			resolve(db, { args: { collection: "pages", id: "post-1" } }),
		).resolves.toMatchObject(denied("no_current_user_authorization"));
		sqlite.exec(
			`UPDATE organizations SET metadata = json_set(json_remove(metadata, '$.ownedChannel.publisherTediId'), '$.ownedChannel.collection', 'posts')`,
		);
		await expect(resolve(db)).resolves.toMatchObject(
			denied("owned_channel_not_configured"),
		);
	});

	it("rejects historical unsigned receipts and receipts changed after signing", async () => {
		for (const mutation of ["unsigned", "changed"] as const) {
			const { db, leafId } = await seeded({}, false);
			await seedAuthorization(db, leafId, { sign: mutation !== "unsigned" });
			if (mutation === "changed") {
				await db
					.update(workEvents)
					.set({
						payload: {
							body: authorizationBody({
								contentIds: ["post-1", "post-forged"],
							}),
						},
					})
					.where(eq(workEvents.workItemId, leafId));
			}
			await expect(resolve(db)).resolves.toMatchObject(
				denied("no_current_user_authorization"),
			);
		}
	});

	it("sees a signed revocation inserted at the final SQLite linearization point", async () => {
		const revocationId = "revocation-at-linearization";
		const body = revocationBody("owner stopped the lane during authorization");
		const createdAt = "2026-07-25T11:30:00.000Z";
		const signature = await signOwnedChannelAuthorizationProof(
			AUTHORIZATION_SIGNING_SECRET,
			{
				commentId: revocationId,
				workItemId: "leaf-1",
				organizationId: ORG,
				authorId: "owner-user-1",
				eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
				body,
				createdAt,
			},
		);
		let injected = false;
		const db = realDb((statement, sqlite) => {
			if (injected || !statement.includes("owned-channel-linearization")) {
				return;
			}
			injected = true;
			sqlite
				.prepare(
					`INSERT INTO work_events
					 (id, work_item_id, org_id, actor_type, actor_id, event_type, payload, occurred_at)
					 VALUES (?, 'leaf-1', ?, 'user', 'owner-user-1', ?, ?, ?)`,
				)
				.run(
					revocationId,
					ORG,
					OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
					JSON.stringify({
						body,
						[OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY]: { version: 1, signature },
					}),
					createdAt,
				);
		});
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId);

		await expect(resolve(db)).resolves.toMatchObject(
			denied("authorization_revoked", { workItemId: leafId }),
		);
		expect(injected).toBe(true);
	});

	it("lets one bounded owner/admin campaign receipt authorize a verified descendant leaf", async () => {
		const db = realDb();
		await db.insert(workItems).values({
			id: "campaign-1",
			orgId: ORG,
			admissionSpecRevision: "r1",
			title: "PromptWatch repositioning campaign",
			workKind: "communication",
			disposition: "accepted",
			accountableOwnerType: "tedi",
			accountableOwnerId: SUBJECT,
			acceptedAt: "2026-07-25T08:00:00.000Z",
			priority: "high",
			projectId: "project-1",
			metadata: {
				marketingCampaign: { key: "promptwatch-repositioning" },
			},
			createdAt: "2026-07-25T08:00:00.000Z",
		});
		const leafId = await seedActiveTediLeaf(db, {
			parentWorkItemId: "campaign-1",
		});
		await seedAuthorization(db, "campaign-1");

		await expect(resolve(db)).resolves.toMatchObject({
			approved: true,
			workItemId: leafId,
			authorizationScopeWorkItemId: "campaign-1",
			attemptId: `checkout-${leafId}`,
		});
	});

	it("honors a revocation that is later than, or shares a timestamp with, the authorization", async () => {
		const revocations = [
			{
				authorizedAt: "2026-07-25T10:30:00.000Z",
				revokedAt: "2026-07-25T11:30:00.000Z",
			},
			{
				authorizedAt: "2026-07-25T11:30:00.000Z",
				revokedAt: "2026-07-25T11:30:00.000Z",
			},
			{
				authorizedAt: "2026-07-25T11:00:00.000Z",
				revokedAt: "2026-07-25T11:30:00.000Z",
				authorType: "external_agent" as const,
				authorId: "external-agent-principal-1",
			},
		];
		for (const { authorizedAt, revokedAt, ...revoker } of revocations) {
			const { db, leafId } = await seeded({}, false);
			await seedAuthorization(db, leafId, { createdAt: authorizedAt });
			await seedAuthorization(db, leafId, {
				...revoker,
				eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
				body: revocationBody(),
				createdAt: revokedAt,
			});

			await expect(resolve(db)).resolves.toMatchObject(
				denied("authorization_revoked", { workItemId: leafId }),
			);
		}
	});

	it("allows a later explicit authorization to supersede an older revocation", async () => {
		const { db, leafId } = await seeded({}, false);
		await seedAuthorization(db, leafId, {
			eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
			body: revocationBody(),
			createdAt: "2026-07-25T10:30:00.000Z",
		});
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
		await db
			.update(projects)
			.set({ status: "paused" })
			.where(eq(projects.id, "project-1"));

		await expect(resolve(db)).resolves.toMatchObject(
			denied("no_active_tedi_leaf"),
		);
	});

	it("denies absent, malformed, expired, overlong, and unattributed receipts", async () => {
		const cases = [
			{ body: "not-json" },
			{ body: authorizationBody({ validUntil: "2026-07-25T11:59:59.000Z" }) },
			{ body: authorizationBody({ validUntil: "2026-09-01T11:00:00.000Z" }) },
			// A `system` receipt has no accountable principal behind it.
			{ authorType: "system" as const },
			{ authorId: " " },
		];
		for (const entry of cases) {
			const { db, leafId } = await seeded({}, false);
			await seedAuthorization(db, leafId, entry);
			await expect(resolve(db)).resolves.toMatchObject(
				denied("no_current_user_authorization", { workItemId: leafId }),
			);
		}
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
			const { db, leafId } = await seeded({}, false);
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

	it("SEPARATION OF DUTIES: denies a tedi receipt authored by the publishing tedi itself", async () => {
		const { db, leafId } = await seeded({}, false);
		await seedAuthorization(db, leafId, {
			authorType: "tedi",
			authorId: SUBJECT,
		});

		await expect(resolve(db)).resolves.toMatchObject(
			denied("no_current_user_authorization", { workItemId: leafId }),
		);
	});

	it("holds a non-human authorizer to the shorter agent window, not the 30-day human ceiling", async () => {
		// 14 days out: inside the human ceiling, past the agent one.
		const body = authorizationBody({ validUntil: "2026-08-08T11:00:00.000Z" });
		for (const authorType of ["external_agent", "tedi"] as const) {
			const { db, leafId } = await seeded({}, false);
			await seedAuthorization(db, leafId, {
				authorType,
				authorId: `${authorType}-principal`,
				body,
			});
			await expect(resolve(db)).resolves.toMatchObject(
				denied("no_current_user_authorization", { workItemId: leafId }),
			);
		}

		const { db, leafId } = await seeded({}, false);
		await seedAuthorization(db, leafId, { body });
		await expect(resolve(db)).resolves.toMatchObject({
			approved: true,
			workItemId: leafId,
		});
	});

	it("denies a receipt on another leaf or for another tedi", async () => {
		const { db, leafId } = await seeded({}, false);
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
			const { db, leafId, sqlite } = await seeded();
			if (mutation === "released") {
				sqlite
					.prepare(
						"UPDATE work_attempts SET runtime_state = 'finished', outcome = 'succeeded', finished_at = ? WHERE work_item_id = ?",
					)
					.run(NOW, leafId);
			} else if (mutation === "expired") {
				sqlite
					.prepare(
						"UPDATE work_attempts SET expires_at = '2026-07-25T11:59:59.000Z' WHERE work_item_id = ?",
					)
					.run(leafId);
			} else if (mutation === "non-publisher") {
				sqlite
					.prepare(
						"UPDATE organizations SET metadata = json_set(metadata, '$.ownedChannel.publisherTediId', 'tedi-other') WHERE id = ?",
					)
					.run(ORG);
			} else {
				await db.insert(workItems).values({
					id: "child-1",
					orgId: ORG,
					admissionSpecRevision: "r1",
					title: "Child",
					workKind: "communication",
					disposition: "accepted",
					accountableOwnerType: "tedi",
					accountableOwnerId: SUBJECT,
					acceptedAt: "2026-07-25T11:00:00.000Z",
					priority: "low",
					projectId: "project-1",
					parentWorkItemId: leafId,
					createdAt: "2026-07-25T11:00:00.000Z",
				});
			}

			await expect(resolve(db)).resolves.toMatchObject(
				denied("no_active_tedi_leaf"),
			);
		}
	});

	it("denies a receipt whose campaign key is not canonical on its scope", async () => {
		const { db, leafId } = await seeded({}, false);
		await seedAuthorization(db, leafId, {
			body: authorizationBody({ campaignKey: "unrelated-campaign" }),
		});
		await expect(resolve(db)).resolves.toMatchObject(
			denied("no_current_user_authorization"),
		);
	});
});
