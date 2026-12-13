import type { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { projects } from "../schema/projects";
import { acceptWorkItem } from "./work-items/crud";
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
	publisherTediSlug: PUBLISHER_SLUG,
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

describe("buildGrantScope / buildGrantScopeCandidates", () => {
	it("rejects a half-open '*:tool' pattern (would leak across apps)", () => {
		expect(() => buildGrantScope("*", TOOL)).toThrow();
	});
});

describe("MCP tool-approval grants — real SQLite lifecycle", () => {
	it("a grant for tool A never satisfies a call to tool B (exact match only)", async () => {
		const db = realDb();
		await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: "delete_order",
			grantKind: "always",
		});

		const forDifferentTool = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: "delete_orders_bulk", // shares a prefix with "delete_order" — must NOT match
			grantKind: "always",
		});
		expect(forDifferentTool).toBeUndefined();

		const forPrefixedApp = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: "shopify", // shares a prefix with "shop" — must NOT match
			toolId: TOOL,
			grantKind: "always",
		});
		expect(forPrefixedApp).toBeUndefined();
	});

	it("an app-wildcard grant covers any tool in that app but not other apps", async () => {
		const db = realDb();
		await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: "*",
			grantKind: "always",
		});

		const inApp = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: "any_tool_at_all",
			grantKind: "always",
		});
		expect(inApp).toBeDefined();

		const otherApp = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: "other-app",
			toolId: TOOL,
			grantKind: "always",
		});
		expect(otherApp).toBeUndefined();
	});

	it("a grant scoped to organization X never satisfies a call under organization Y", async () => {
		const db = realDb();
		await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
		});

		const crossOrg = await findActiveGrant(db, {
			organizationId: OTHER_ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
		});
		expect(crossOrg).toBeUndefined();
	});

	it("a grant issued to one subject never satisfies a call from a different subject", async () => {
		const db = realDb();
		await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
		});

		const otherSubject = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: "tedi-2",
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
		});
		expect(otherSubject).toBeUndefined();
	});

	it("an expired grant never satisfies a call", async () => {
		const db = realDb();
		await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
			expiresAt: "2026-01-01T00:00:00.000Z",
		});

		const expired = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
			nowIso: "2026-06-01T00:00:00.000Z",
		});
		expect(expired).toBeUndefined();

		const stillValid = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
			nowIso: "2025-06-01T00:00:00.000Z",
		});
		expect(stillValid).toBeDefined();
	});

	it("a NULL expiry never expires", async () => {
		const db = realDb();
		await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
			expiresAt: null,
		});
		const found = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
			nowIso: "2099-01-01T00:00:00.000Z",
		});
		expect(found).toBeDefined();
	});

	it("grantKind must match exactly — an 'always' grant does not satisfy an 'once' lookup and vice versa", async () => {
		const db = realDb();
		await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
		});
		const onceLookup = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "once",
		});
		expect(onceLookup).toBeUndefined();
	});

	it("consumeGrant never consumes a grant under the wrong organization", async () => {
		const db = realDb();
		const grant = await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "once",
		});
		const wrongOrg = await consumeGrant(db, {
			grantId: grant.id,
			organizationId: OTHER_ORG,
		});
		expect(wrongOrg.consumed).toBe(false);

		// Still consumable under the correct org afterward.
		const rightOrg = await consumeGrant(db, {
			grantId: grant.id,
			organizationId: ORG,
		});
		expect(rightOrg.consumed).toBe(true);
	});

	it("a consumed 'once' grant is inactive: findActiveGrant no longer returns it", async () => {
		const db = realDb();
		const grant = await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "once",
		});
		await consumeGrant(db, { grantId: grant.id, organizationId: ORG });

		const found = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "once",
		});
		expect(found).toBeUndefined();
	});

	it("resolveToolApprovalGrant races: exactly one of two concurrent 'once' calls is approved", async () => {
		const db = realDb();
		await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "once",
		});

		const [a, b] = await Promise.all([
			resolveToolApprovalGrant(db, {
				organizationId: ORG,
				subjectId: SUBJECT,
				appSlug: APP,
				toolId: TOOL,
				grantKind: "once",
			}),
			resolveToolApprovalGrant(db, {
				organizationId: ORG,
				subjectId: SUBJECT,
				appSlug: APP,
				toolId: TOOL,
				grantKind: "once",
			}),
		]);

		const approvedCount = [a, b].filter((r) => r.approved).length;
		expect(approvedCount).toBe(1);
	});

	it("resolveToolApprovalGrant returns approved:false (fail-closed) when no grant exists", async () => {
		const db = realDb();
		const result = await resolveToolApprovalGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "once",
		});
		expect(result).toEqual({ approved: false, grantId: null });
	});

	it("resolveToolApprovalGrant with an 'always' grant approves without consuming — repeatable", async () => {
		const db = realDb();
		const grant = await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
		});

		const first = await resolveToolApprovalGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
		});
		const second = await resolveToolApprovalGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
		});
		expect(first).toEqual({ approved: true, grantId: grant.id });
		expect(second).toEqual({ approved: true, grantId: grant.id });
	});

	it("most-specific scope wins: an exact-tool grant is returned over a same-app wildcard grant", async () => {
		const db = realDb();
		await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: "*",
			grantKind: "always",
			reason: "wildcard",
		});
		const exact = await createGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
			reason: "exact",
		});

		const found = await findActiveGrant(db, {
			organizationId: ORG,
			subjectId: SUBJECT,
			appSlug: APP,
			toolId: TOOL,
			grantKind: "always",
		});
		expect(found?.id).toBe(exact.id);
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
		await set("group_off", "runs", true);
		await set("group_off", "runs", true);
		await set("tool_on", "Request_OS_Workspace_File_Upload", true);
		await set("tool_off", "rename_os_output", true, OTHER_ORG);
		expect(
			await listOrganizationAutoApproval(db, {
				organizationId: ORG,
				nowIso: NOW,
			}),
		).toEqual({
			disabledGroups: ["runs"],
			addedTools: ["request_os_workspace_file_upload"],
			removedTools: [],
		});
		await set("tool_off", "request_os_workspace_file_upload", true);
		await set("group_off", "runs", false);
		expect(
			await listOrganizationAutoApproval(db, {
				organizationId: ORG,
				nowIso: NOW,
			}),
		).toEqual({
			disabledGroups: [],
			addedTools: [],
			removedTools: ["request_os_workspace_file_upload"],
		});
		expect(
			await listOrganizationAutoApproval(db, {
				organizationId: OTHER_ORG,
				nowIso: NOW,
			}),
		).toEqual({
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
		const first = await setActionTypeOptIn(db, {
			organizationId: ORG,
			actionType: "comment_on_issue",
			enabled: true,
			reason: "set by user:owner-1",
			nowIso: NOW,
		});
		const again = await setActionTypeOptIn(db, {
			organizationId: ORG,
			actionType: "comment_on_issue",
			enabled: true,
			reason: "set by user:owner-1",
			nowIso: NOW,
		});
		expect(again?.grantId).toBe(first?.grantId);
		expect(
			await findActionTypeOptIn(db, {
				organizationId: ORG,
				actionType: "comment_on_issue",
				nowIso: NOW,
			}),
		).toMatchObject({ actionType: "comment_on_issue" });
		expect(
			await findActionTypeOptIn(db, {
				organizationId: ORG,
				actionType: "close_issue",
				nowIso: NOW,
			}),
		).toBeUndefined();
		expect(
			await findActionTypeOptIn(db, {
				organizationId: OTHER_ORG,
				actionType: "comment_on_issue",
				nowIso: NOW,
			}),
		).toBeUndefined();
		expect(
			(
				await listActionTypeOptIns(db, { organizationId: ORG, nowIso: NOW })
			).map((optIn) => optIn.actionType),
		).toEqual(["comment_on_issue"]);

		await setActionTypeOptIn(db, {
			organizationId: ORG,
			actionType: "comment_on_issue",
			enabled: false,
			reason: "set by user:owner-1",
			nowIso: NOW,
		});
		expect(
			await findActionTypeOptIn(db, {
				organizationId: ORG,
				actionType: "comment_on_issue",
				nowIso: NOW,
			}),
		).toBeUndefined();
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
				organizationId: ORG,
				subjectId: SUBJECT,
				appSlug: "action_type",
				toolId: "comment_on_issue",
				grantKind: "always",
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
		const call = {
			...ownedChannelCall,
			subjectId: "agent",
			websiteCall: {
				site: "example",
				sessionId: "session",
				action: "theme_deploy" as const,
			},
			args: { sourceCommit: commit },
			nowIso: NOW,
		};
		const resolve = (
			overrides: Partial<
				Parameters<typeof resolveWorkItemAuthorization>[1]
			> = {},
		) => resolveWorkItemAuthorization(db, { ...call, ...overrides });
		expect((await resolve()).approved).toBe(true);
		const candidateId = `cms-12345678-1234-1234-1234-123456789012-e0-v1-s${commit}`;
		expect((await resolve({ args: { candidateId } })).approved).toBe(true);
		expect(
			(await resolve({ args: { candidateId: candidateId.replace(/a$/, "b") } }))
				.approved,
		).toBe(false);
		const stage = { ...call.websiteCall, action: "stage_theme" as const };
		const preview = {
			...call.websiteCall,
			action: "get_theme_candidate" as const,
		};
		expect((await resolve({ websiteCall: stage })).approved).toBe(true);
		expect(
			(
				await resolve({
					websiteCall: stage,
					args: { sourceCommit: "b".repeat(40) },
				})
			).approved,
		).toBe(false);
		expect(
			(await resolve({ websiteCall: preview, args: { candidateId } })).approved,
		).toBe(true);
		expect((await resolve({ websiteCall: preview })).approved).toBe(false);
		expect(
			(
				await resolve({
					websiteCall: preview,
					args: { candidateId: candidateId.replace(/a$/, "b") },
				})
			).approved,
		).toBe(false);
		const read = { ...call.websiteCall, action: "media_list" as const };
		expect((await resolve({ websiteCall: read, args: {} })).approved).toBe(
			true,
		);
		const publish = { ...call.websiteCall, action: "content_publish" as const };
		expect((await resolve({ websiteCall: publish, args: page })).approved).toBe(
			true,
		);
		expect(
			(
				await resolve({
					websiteCall: publish,
					args: { ...page, _rev: "other" },
				})
			).approved,
		).toBe(false);
		expect(
			(await resolve({ websiteCall: { ...call.websiteCall, site: "other" } }))
				.approved,
		).toBe(false);
		expect(
			(
				await resolve({
					websiteCall: { ...call.websiteCall, sessionId: "other" },
				})
			).approved,
		).toBe(false);
		expect(
			(await resolve({ nowIso: "2026-08-01T12:00:00.000Z" })).approved,
		).toBe(false);
		await db
			.update(attempts)
			.set({ runtimeState: "finished", outcome: "succeeded", finishedAt: NOW })
			.where(eq(attempts.id, "attempt"));
		expect((await resolve()).approved).toBe(false);
		expect((await resolve({ websiteCall: read, args: {} })).approved).toBe(
			false,
		);
	},
	120000,
);

describe("Work Item owned-channel authorization — real SQLite", () => {
	it("approves a matching user receipt on the one active tedi-owned leaf", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId);

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: true,
			reason: "active_user_receipt",
			workItemId: leafId,
			campaignKey: "promptwatch-repositioning",
		});
	});

	it("refuses a route the organization did not declare, or declared only in another organization", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId);
		const sqlite = sqliteByDb.get(db);
		sqlite
			?.prepare(
				"INSERT INTO apps (id, organization_id, slug, name) VALUES (?, ?, ?, ?3)",
			)
			.run("other-cms", OTHER_ORG, "cms");
		sqlite
			?.prepare(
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
		]) {
			await expect(
				resolveWorkItemAuthorization(db, { ...ownedChannelCall, ...route }),
			).resolves.toMatchObject({
				approved: false,
				reason: "tool_scope_mismatch",
			});
		}
	});

	it("honors a receipt only while it names the organization's configured channel", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId, {
			body: authorizationBody({ channel: "old.example.com/blog" }),
		});
		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "no_current_user_authorization",
		});
		await seedAuthorization(db, leafId);
		sqliteByDb.get(db)?.exec("UPDATE organizations SET metadata = '{}'");
		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "owned_channel_not_configured",
		});
	});

	it("approves only the configured collection and locales, and needs a configured publisher", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId);
		await expect(
			resolveWorkItemAuthorization(db, {
				...ownedChannelCall,
				args: { collection: "posts", id: "post-1", locale: "en" },
			}),
		).resolves.toMatchObject({ approved: true });
		await expect(
			resolveWorkItemAuthorization(db, {
				...ownedChannelCall,
				args: { collection: "posts", id: "post-1", locale: "de" },
			}),
		).resolves.toMatchObject({
			approved: false,
			reason: "argument_scope_mismatch",
		});
		const sqlite = sqliteByDb.get(db);
		sqlite?.exec(
			`UPDATE organizations SET metadata = json_set(metadata, '$.ownedChannel.collection', 'pages')`,
		);
		await expect(
			resolveWorkItemAuthorization(db, {
				...ownedChannelCall,
				args: { collection: "pages", id: "post-1" },
			}),
		).resolves.toMatchObject({
			approved: false,
			reason: "no_current_user_authorization",
		});
		sqlite?.exec(
			`UPDATE organizations SET metadata = json_set(json_remove(metadata, '$.ownedChannel.publisherTediSlug'), '$.ownedChannel.collection', 'posts')`,
		);
		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "owned_channel_not_configured",
		});
	});

	it("stays an allowlist: a neighbouring publish tool or app is still refused", async () => {
		const cases = [
			// Right shape, wrong app — the edge's connection-label catch-all is
			// deliberately NOT reproduced here, so this must not slip through.
			{ appSlug: "cms-other", toolId: "cms_other__content_publish" },
			// Right app, adjacent tool.
			{ appSlug: "acme-gateway", toolId: "cms_blog__content_unpublish" },
			{ appSlug: "acme-gateway", toolId: "cms_blog__content_update" },
		];
		for (const scope of cases) {
			const db = realDb();
			const leafId = await seedActiveTediLeaf(db);
			await seedAuthorization(db, leafId);
			await expect(
				resolveWorkItemAuthorization(db, { ...ownedChannelCall, ...scope }),
			).resolves.toMatchObject({
				approved: false,
				reason: "tool_scope_mismatch",
			});
		}
	});

	it("rejects historical unsigned receipts and receipts changed after signing", async () => {
		for (const mutation of ["unsigned", "changed"] as const) {
			const db = realDb();
			const leafId = await seedActiveTediLeaf(db);
			await seedAuthorization(db, leafId, {
				sign: mutation !== "unsigned",
			});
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
			await expect(
				resolveWorkItemAuthorization(db, ownedChannelCall),
			).resolves.toMatchObject({
				approved: false,
				reason: "no_current_user_authorization",
			});
		}
	});

	it("sees a signed revocation inserted at the final SQLite linearization point", async () => {
		const revocationId = "revocation-at-linearization";
		const revocationBody = JSON.stringify({
			version: 1,
			campaignKey: "promptwatch-repositioning",
			reason: "owner stopped the lane during authorization",
		});
		const revocationCreatedAt = "2026-07-25T11:30:00.000Z";
		const signature = await signOwnedChannelAuthorizationProof(
			AUTHORIZATION_SIGNING_SECRET,
			{
				commentId: revocationId,
				workItemId: "leaf-1",
				organizationId: ORG,
				authorId: "owner-user-1",
				eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
				body: revocationBody,
				createdAt: revocationCreatedAt,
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
						body: revocationBody,
						[OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY]: {
							version: 1,
							signature,
						},
					}),
					revocationCreatedAt,
				);
		});
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId);

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "authorization_revoked",
			workItemId: leafId,
		});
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

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: true,
			workItemId: leafId,
			authorizationScopeWorkItemId: "campaign-1",
			attemptId: `checkout-${leafId}`,
		});
	});

	it("honors a later owner/admin revocation on the authorized campaign scope", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId, {
			createdAt: "2026-07-25T10:30:00.000Z",
		});
		await seedAuthorization(db, leafId, {
			eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
			body: JSON.stringify({
				version: 1,
				campaignKey: "promptwatch-repositioning",
				reason: "owner paused the campaign",
			}),
			createdAt: "2026-07-25T11:30:00.000Z",
		});

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "authorization_revoked",
			workItemId: leafId,
		});
	});

	it("fails closed when authorization and revocation share a timestamp", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId, {
			createdAt: "2026-07-25T11:30:00.000Z",
		});
		await seedAuthorization(db, leafId, {
			eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
			body: JSON.stringify({
				version: 1,
				campaignKey: "promptwatch-repositioning",
				reason: "owner paused the campaign",
			}),
			createdAt: "2026-07-25T11:30:00.000Z",
		});

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "authorization_revoked",
			workItemId: leafId,
		});
	});

	it("allows a later explicit authorization to supersede an older revocation", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId, {
			eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
			body: JSON.stringify({
				version: 1,
				campaignKey: "promptwatch-repositioning",
				reason: "owner paused the campaign",
			}),
			createdAt: "2026-07-25T10:30:00.000Z",
		});
		await seedAuthorization(db, leafId, {
			createdAt: "2026-07-25T11:30:00.000Z",
		});

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: true,
			reason: "active_user_receipt",
			workItemId: leafId,
		});
	});

	it("denies when the campaign project is paused", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId);
		await db
			.update(projects)
			.set({ status: "paused" })
			.where(eq(projects.id, "project-1"));

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "no_active_tedi_leaf",
		});
	});

	it("denies absent, malformed, expired, overlong, and unattributed receipts", async () => {
		const cases = [
			{ body: "not-json" },
			{
				body: authorizationBody({
					validUntil: "2026-07-25T11:59:59.000Z",
				}),
			},
			{
				body: authorizationBody({
					validUntil: "2026-09-01T11:00:00.000Z",
				}),
			},
			// A `system` receipt has no accountable principal behind it and is
			// still refused. `tedi` and `external_agent` moved OUT of this list
			// deliberately — see the separation-of-duties tests below.
			{ authorType: "system" as const },
			{ authorId: " " },
		];
		for (const entry of cases) {
			const db = realDb();
			const leafId = await seedActiveTediLeaf(db);
			await seedAuthorization(db, leafId, entry);
			await expect(
				resolveWorkItemAuthorization(db, ownedChannelCall),
			).resolves.toMatchObject({
				approved: false,
				reason: "no_current_user_authorization",
				workItemId: leafId,
			});
		}
	});

	// The default fixture window is 7 days + 1 hour, which a human may grant and
	// an agent may not. Agent approval cases therefore state their own window.
	const withinAgentWindow = authorizationBody({
		validUntil: "2026-07-30T12:00:00.000Z",
	});

	it("approves an external-agent receipt — the authorizer need not be human", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId, {
			authorType: "external_agent",
			authorId: "external-agent-principal-1",
			body: withinAgentWindow,
		});

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: true,
			workItemId: leafId,
			campaignKey: "promptwatch-repositioning",
		});
	});

	it("approves a tedi receipt authored by a DIFFERENT tedi than the publisher", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId, {
			authorType: "tedi",
			authorId: "tedi-reviewer",
			body: withinAgentWindow,
		});

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: true,
			workItemId: leafId,
		});
	});

	it("SEPARATION OF DUTIES: denies a tedi receipt authored by the publishing tedi itself", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		// SUBJECT is the tedi that holds the leaf and will publish. Authorizing
		// its own publish would collapse a two-party control into one party.
		await seedAuthorization(db, leafId, {
			authorType: "tedi",
			authorId: SUBJECT,
		});

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "no_current_user_authorization",
			workItemId: leafId,
		});
	});

	it("holds a non-human authorizer to the shorter agent window, not the 30-day human ceiling", async () => {
		// 14 days out: comfortably inside the human ceiling, past the agent one.
		const beyondAgentWindow = authorizationBody({
			validUntil: "2026-08-08T11:00:00.000Z",
		});
		for (const authorType of ["external_agent", "tedi"] as const) {
			const db = realDb();
			const leafId = await seedActiveTediLeaf(db);
			await seedAuthorization(db, leafId, {
				authorType,
				authorId: `${authorType}-principal`,
				body: beyondAgentWindow,
			});
			await expect(
				resolveWorkItemAuthorization(db, ownedChannelCall),
			).resolves.toMatchObject({
				approved: false,
				reason: "no_current_user_authorization",
				workItemId: leafId,
			});
		}

		// The identical window from a human authorizer is still fine, which is
		// what proves the ceiling is author-derived and not just "too long".
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId, { body: beyondAgentWindow });
		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({ approved: true, workItemId: leafId });
	});

	it("honours a revocation authored by an agent, not only by a human", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId);
		await seedAuthorization(db, leafId, {
			authorType: "external_agent",
			authorId: "external-agent-principal-1",
			eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
			body: JSON.stringify({
				version: 1,
				campaignKey: "promptwatch-repositioning",
				reason: "reviewing agent stopped the lane",
			}),
			createdAt: "2026-07-25T11:30:00.000Z",
		});

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			workItemId: leafId,
		});
	});

	it("denies a receipt on another leaf or for another tedi", async () => {
		const db = realDb();
		const publisherLeaf = await seedActiveTediLeaf(db);
		const otherLeaf = await seedActiveTediLeaf(db, {
			id: "leaf-2",
			subjectId: "tedi-2",
		});
		await seedAuthorization(db, otherLeaf);

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "no_current_user_authorization",
			workItemId: publisherLeaf,
		});
	});

	it("denies an ambiguous active claim instead of choosing a receipt", async () => {
		const db = realDb();
		const first = await seedActiveTediLeaf(db);
		await seedAuthorization(db, first);
		await seedActiveTediLeaf(db, { id: "leaf-2" });

		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "ambiguous_active_tedi_leaf",
		});
	});

	it("denies released, expired, non-publisher, and non-leaf claim projections", async () => {
		for (const mutation of [
			"released",
			"expired",
			"non-publisher",
			"non-leaf",
		]) {
			const db = realDb();
			const leafId = await seedActiveTediLeaf(db);
			await seedAuthorization(db, leafId);
			const sqlite = sqliteByDb.get(db)!;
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
					.prepare("UPDATE tedis SET slug = 'cto' WHERE id = ?")
					.run(SUBJECT);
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

			await expect(
				resolveWorkItemAuthorization(db, ownedChannelCall),
			).resolves.toMatchObject({
				approved: false,
				reason:
					mutation === "non-publisher"
						? "owned_channel_not_configured"
						: "no_active_tedi_leaf",
			});
		}
	});

	it("denies a receipt whose campaign key is not canonical on its scope", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId, {
			body: authorizationBody({ campaignKey: "unrelated-campaign" }),
		});
		await expect(
			resolveWorkItemAuthorization(db, ownedChannelCall),
		).resolves.toMatchObject({
			approved: false,
			reason: "no_current_user_authorization",
		});
	});

	it("denies the wrong gateway tool or publish arguments", async () => {
		const db = realDb();
		const leafId = await seedActiveTediLeaf(db);
		await seedAuthorization(db, leafId);

		await expect(
			resolveWorkItemAuthorization(db, {
				...ownedChannelCall,
				toolId: "cms_blog__content_unpublish",
			}),
		).resolves.toMatchObject({
			approved: false,
			reason: "tool_scope_mismatch",
		});
		await expect(
			resolveWorkItemAuthorization(db, {
				...ownedChannelCall,
				args: { collection: "pages", id: "page-1" },
			}),
		).resolves.toMatchObject({
			approved: false,
			reason: "argument_scope_mismatch",
		});
		await expect(
			resolveWorkItemAuthorization(db, {
				...ownedChannelCall,
				args: { collection: "posts", id: "post-not-authorized" },
			}),
		).resolves.toMatchObject({
			approved: false,
			reason: "no_current_user_authorization",
		});
	});
});
