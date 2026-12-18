import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { eq, sql } from "drizzle-orm";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { apps } from "../schema/apps";
import { appTools } from "../schema/tools";
import { getAppByIdWithToolsForOrganization } from "./app-records";
import { createOsApprovalRule } from "./os-approval-rules";
import {
	claimOwnerToolApprovalExecution,
	consumeHomeToolApprovalCall,
	continueOwnerToolApprovalExecution,
	consumeOwnerToolApproval,
	findPendingOwnerToolApproval,
	listDueOwnerToolApprovals,
	reclaimOwnerToolApprovalExecution,
	queueOwnerToolApprovalExecution,
	requeueStaleContinuableOwnerToolApprovals,
	recordOwnerToolApprovalExecution,
} from "@tedix/db/queries/owner-tool-approval-execution";
import {
	createApprovalRequest,
	createApprovalRequestWithAudit,
	ensurePaymentBudgetOverrideRequest,
	ensureSkillDraftPromotionApprovalRequest,
	expireStaleApprovals,
	resolveApprovalRequest,
} from "./approvals";
import {
	createProvisionalOutcome,
	promoteProvisionalOutcome,
	rollbackProvisionalOutcome,
} from "@tedix/db/queries/provisional-outcomes";
import {
	getApprovalRequestById,
	listApprovalRequests,
} from "@tedix/db/queries/approval-reads";
import {
	resolveToolCatalogApprovalRequest,
	reconcileToolReviewApproval,
	getPendingToolReviewApprovalId,
	supersedeToolReviewApprovals,
} from "@tedix/db/queries/tool-review-approvals";

function setup() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(
		"INSERT INTO organizations(id, name, slug) VALUES ('org-1', 'First Org', 'first-org'), ('org-2', 'Second Org', 'second-org')",
	);
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

it("keeps an approved tool live during review and applies the held definition on approval", async () => {
	const { db } = setup();
	await db.insert(apps).values({
		id: "app-held",
		organizationId: "org-1",
		name: "Held App",
		slug: "held-app",
	});
	const newSchema = {
		type: "object" as const,
		properties: { query: { type: "string" } },
	};
	await db.insert(appTools).values({
		id: "held-row",
		appId: "app-held",
		toolId: "search_records",
		toolTypeId: "mcp",
		title: "Search records",
		description: "Approved instructions",
		inputSchema: { type: "object", properties: {} },
		writeCapability: "read",
		schemaSourceHash: "approved-hash",
		reviewState: "pending",
		reviewBatchId: "batch-held",
		reviewDiff: {
			source: "upstream_mcp",
			before: {
				description: "Approved instructions",
				inputSchema: { type: "object", properties: {} },
				outputSchema: null,
				schemaSourceHash: "approved-hash",
			},
			after: {
				description: "Changed instructions",
				inputSchema: newSchema,
				outputSchema: null,
				schemaSourceHash: "changed-hash",
			},
		},
		reviewPending: {
			toolTypeId: "mcp",
			config: { transport: "mcp", mcpToolName: "search_records" },
			inputSchema: newSchema,
			outputSchema: null,
			title: "Search records",
			description: "Changed instructions",
			icons: null,
			executionTaskSupport: null,
			annotations: { readOnlyHint: true },
			writeCapability: "read",
			meta: null,
			schemaDialect: "json-schema-2020-12",
			schemaSource: "mcp",
			schemaSourceRef: "catalog:search_records",
			schemaSourceHash: "changed-hash",
			schemaSyncedAt: "2026-11-12T00:00:00.000Z",
		},
		enabled: true,
	});
	const [card] = await reconcileToolReviewApproval(db, {
		organizationId: "org-1",
		appId: "app-held",
		appName: "Held App",
		tediId: "approval-anchor",
		createdAt: new Date().toISOString(),
		expiresAt: "2099-01-01T00:00:00.000Z",
	});
	const visibleTools = async () =>
		(await getAppByIdWithToolsForOrganization(db, "app-held", "org-1"))?.tools;
	expect(await visibleTools()).toMatchObject([
		{ description: "Approved instructions" },
	]);

	await resolveToolCatalogApprovalRequest(db, card!.id, {
		status: "approved",
		resolvedBy: "owner",
	});
	expect(await visibleTools()).toMatchObject([
		{ description: "Changed instructions", inputSchema: newSchema },
	]);
});

async function setupToolReview() {
	const { db } = setup();
	await db
		.insert(apps)
		.values({ id: "app", organizationId: "org-1", name: "App", slug: "app" });
	await db.insert(appTools).values(
		["a", "b"].map((key) => ({
			id: key,
			appId: "app",
			toolId: `read_${key}`,
			toolTypeId: "mcp",
			title: key,
			enabled: true,
			schemaSourceHash: `hash-${key}`,
			reviewState: "pending" as const,
			reviewBatchId: `batch-${key}`,
			reviewDiff: {
				source: "upstream_mcp" as const,
				before: null,
				after: {
					description: null,
					inputSchema: { type: "object" as const, properties: {} },
					outputSchema: null,
					schemaSourceHash: `hash-${key}`,
				},
			},
		})),
	);
	const input = {
		organizationId: "org-1",
		appId: "app",
		appName: "App",
		tediId: "anchor",
		createdAt: new Date().toISOString(),
		expiresAt: "2099-01-01T00:00:00.000Z",
	};
	return { db, input };
}

it("re-batches all pending tools and supersedes older cards without losing history", async () => {
	const { db, input } = await setupToolReview();
	const visibleTools = async () =>
		(
			await getAppByIdWithToolsForOrganization(
				db,
				input.appId,
				input.organizationId,
			)
		)?.tools
			.map((tool) => tool.toolId)
			.sort();
	const [old] = await reconcileToolReviewApproval(db, input);
	const [current] = await reconcileToolReviewApproval(db, input);
	expect(await visibleTools()).toEqual([]);
	expect(current!.payload).toMatchObject({
		expectedCount: 2,
		changes: [
			expect.objectContaining({ rowId: "a", schemaSourceHash: "hash-a" }),
			expect.objectContaining({ rowId: "b", schemaSourceHash: "hash-b" }),
		],
	});
	expect(
		(
			await listApprovalRequests(db, {
				orgId: input.organizationId,
				status: "pending",
			})
		).data.map((row) => row.id),
	).toEqual([current!.id]);
	expect(
		await getPendingToolReviewApprovalId(db, {
			organizationId: input.organizationId,
			appId: "app",
		}),
	).toBe(current!.id);
	expect(await getApprovalRequestById(db, old!.id)).toMatchObject({
		status: "cancelled",
		payload: { supersededBy: current!.id, expectedCount: 2 },
	});
	expect(
		await resolveToolCatalogApprovalRequest(db, old!.id, {
			status: "approved",
			resolvedBy: "owner",
		}),
	).toBeUndefined();
	expect(
		await resolveToolCatalogApprovalRequest(db, current!.id, {
			status: "approved",
			resolvedBy: "owner",
		}),
	).toMatchObject({ status: "approved" });
	expect(await visibleTools()).toEqual(["read_a", "read_b"]);
});

it("refuses a count mismatch, then replaces it with an approvable snapshot", async () => {
	const { db, input } = await setupToolReview();
	const [old] = await reconcileToolReviewApproval(db, input);
	await db
		.update(appTools)
		.set({ reviewState: "live" })
		.where(eq(appTools.id, "b"));
	expect(
		await resolveToolCatalogApprovalRequest(db, old!.id, {
			status: "approved",
			resolvedBy: "owner",
		}),
	).toBeUndefined();
	const [current] = await reconcileToolReviewApproval(db, input);
	expect(current?.payload).toMatchObject({ changes: [{ rowId: "a" }] });
	expect(
		await resolveToolCatalogApprovalRequest(db, current!.id, {
			status: "approved",
			resolvedBy: "owner",
		}),
	).toMatchObject({ status: "approved" });
});

it("refuses changed hashes with the same count and leaves other tenants untouched", async () => {
	const { db, input } = await setupToolReview();
	const [old] = await reconcileToolReviewApproval(db, input);
	await db
		.update(appTools)
		.set({ schemaSourceHash: "changed" })
		.where(eq(appTools.id, "a"));
	expect(
		await resolveToolCatalogApprovalRequest(db, old!.id, {
			status: "approved",
			resolvedBy: "owner",
		}),
	).toBeUndefined();
	expect(
		await reconcileToolReviewApproval(db, {
			...input,
			organizationId: "other",
		}),
	).toEqual([]);
	expect((await getApprovalRequestById(db, old!.id))!.status).toBe("pending");
	await supersedeToolReviewApprovals(db, {
		organizationId: "other",
		appId: "app",
	});
	expect((await getApprovalRequestById(db, old!.id))!.status).toBe("pending");
	await db.update(appTools).set({ reviewState: "live" });
	expect(await reconcileToolReviewApproval(db, input)).toEqual([]);
	expect((await getApprovalRequestById(db, old!.id))!.status).toBe("cancelled");
});

async function seedApproval(
	db: ReturnType<typeof setup>["db"],
	overrides: {
		id: string;
		tediId: string;
		orgId: string;
		createdAt?: string;
		expiresAt?: string;
	},
) {
	return createApprovalRequest(db, {
		id: overrides.id,
		tediId: overrides.tediId,
		orgId: overrides.orgId,
		actionType: "deploy",
		description: `Approve ${overrides.id}`,
		payload: { kind: "test" },
		createdAt: overrides.createdAt ?? "2026-08-06T10:00:00.000Z",
		expiresAt: overrides.expiresAt ?? "2099-08-07T10:00:00.000Z",
	});
}

describe("payment budget override request identity", () => {
	it("creates one review for a rejected event and refuses a cross-tenant reuse", async () => {
		const { db } = setup();
		const request = {
			id: "fce24d03-8791-55b3-81c4-83530b52f135",
			orgId: "org-1",
			tediId: "tedi-1",
			actionType: "payment_budget_override",
			description: "Raise this tool budget",
			payload: {
				kind: "payment_budget_override",
				rejectedEventId: "payment-event-1",
			},
			createdAt: "2026-09-28T10:00:00.000Z",
			expiresAt: "2026-10-05T10:00:00.000Z",
		};
		const first = await ensurePaymentBudgetOverrideRequest(db, request);
		const retry = await ensurePaymentBudgetOverrideRequest(db, {
			...request,
			description: "A changed explanation cannot create another review",
		});
		expect(first.created).toBe(true);
		expect(retry.created).toBe(false);
		expect(retry.request.id).toBe(first.request.id);
		await expect(
			ensurePaymentBudgetOverrideRequest(db, {
				...request,
				orgId: "org-2",
			}),
		).rejects.toThrow("identity conflict");
	});
});

describe("listApprovalRequests org scoping", () => {
	it("counts and reports past-due requests as expired before they are cleared", async () => {
		const { db } = setup();
		const orgId = "org-1";
		await seedApproval(db, {
			id: "past-due",
			orgId,
			tediId: "tedi-1",
			expiresAt: "2020-01-02T00:00:00.000Z",
		});
		await seedApproval(db, { id: "waiting", orgId, tediId: "tedi-1" });
		expect(
			await listApprovalRequests(db, { orgId, status: "pending" }),
		).toMatchObject({
			data: [{ id: "waiting", status: "pending" }],
			total: 1,
		});
		expect(
			await listApprovalRequests(db, { orgId, id: "past-due" }),
		).toMatchObject({
			data: [{ id: "past-due", status: "expired" }],
			total: 1,
		});
		const expired = { data: [{ id: "past-due", status: "expired" }], total: 1 };
		expect(
			await listApprovalRequests(db, { orgId, status: "expired" }),
		).toMatchObject(expired);
		expect(
			await listApprovalRequests(db, { orgId, clearableExpiredOnly: true }),
		).toMatchObject(expired);
		await expireStaleApprovals(db, { organizationId: orgId });
		expect(
			await listApprovalRequests(db, { orgId, clearableExpiredOnly: true }),
		).toEqual({ data: [], total: 0 });
		expect(
			await listApprovalRequests(db, { orgId, status: "expired" }),
		).toMatchObject(expired);
	});

	it("lists pending approvals in the organization, optionally filtered by tedi", async () => {
		const { db } = setup();
		await seedApproval(db, { id: "a-cto", orgId: "org-1", tediId: "tedi-cto" });
		await seedApproval(db, {
			id: "a-cmo",
			orgId: "org-1",
			tediId: "tedi-cmo",
			createdAt: "2026-08-06T11:00:00.000Z",
		});
		// Same status, different org — must never cross the tenant boundary.
		await seedApproval(db, {
			id: "a-other-org",
			orgId: "org-2",
			tediId: "tedi-other",
		});

		const options = { orgId: "org-1", status: "pending" as const };
		const { data, total } = await listApprovalRequests(db, options);
		expect(total).toBe(2);
		expect(data.map((row) => row.id).sort()).toEqual(["a-cmo", "a-cto"]);
		expect(
			await listApprovalRequests(db, { ...options, tediId: "tedi-cmo" }),
		).toMatchObject({ data: [{ id: "a-cmo" }], total: 1 });
	});

	it("bounds the page: newest first, limit respected, total still counts the org", async () => {
		const { db } = setup();
		for (let index = 0; index < 8; index += 1) {
			await seedApproval(db, {
				id: `c-${index}`,
				orgId: "org-1",
				tediId: `tedi-${index % 3}`,
				createdAt: `2026-08-06T0${index}:00:00.000Z`,
			});
		}

		const { data, total } = await listApprovalRequests(db, {
			orgId: "org-1",
			status: "pending",
			limit: 6,
			offset: 0,
		});

		expect(total).toBe(8);
		expect(data).toHaveLength(6);
		expect(data[0]?.id).toBe("c-7");
	});
});

describe("approval with approver edits", () => {
	it("writes the edited payload only with an approval of a pending request", async () => {
		const { db } = setup();
		await seedApproval(db, { id: "edit", orgId: "org-1", tediId: "tedi-1" });
		await seedApproval(db, { id: "deny", orgId: "org-1", tediId: "tedi-1" });
		const edited = { kind: "test", args: { title: "Changed" } };

		const rejected = await resolveApprovalRequest(db, "deny", {
			status: "rejected",
			resolvedBy: "user-1",
			payload: edited,
		});
		expect(rejected?.status).toBe("rejected");
		expect(rejected?.payload).toEqual({ kind: "test" });
		expect(
			await resolveApprovalRequest(db, "edit", {
				status: "approved",
				resolvedBy: "user-1",
				payload: edited,
			}),
		).toMatchObject({ status: "approved", payload: edited });
		expect(
			await resolveApprovalRequest(db, "edit", {
				status: "approved",
				resolvedBy: "user-2",
				payload: { kind: "test", args: { title: "Late" } },
			}),
		).toBeUndefined();
	});
});

it("requires the named approver and records all matching votes atomically", async () => {
	const { db, sqlite } = setup();
	for (const id of ["reviewer", "other"]) {
		sqlite
			.prepare("INSERT INTO users(id,email) VALUES (?,?)")
			.run(id, `${id}@example.test`);
		sqlite
			.prepare(
				"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES (?,'org-1',?,?,?,'active')",
			)
			.run(id, id, id, `${id}@example.test`);
	}
	for (const authorityKey of ["review", "release"]) {
		await createOsApprovalRule(db, {
			id: `named-${authorityKey}`,
			organizationId: "org-1",
			subject: "runtime",
			actionKind: "deploy",
			decision: "require_approval",
			authorityKey,
			approverType: "user",
			approverId: "reviewer",
			createdByKind: "user",
			createdById: "reviewer",
		});
	}
	await seedApproval(db, { id: "named", orgId: "org-1", tediId: "tedi-1" });
	const approve = (id: string) =>
		resolveApprovalRequest(db, "named", {
			status: "approved",
			resolvedBy: `user:${id}`,
			policyDecider: { type: "user", id },
		});
	expect(await approve("other")).toBeUndefined();
	sqlite.exec(`
		CREATE TRIGGER fail_second_vote BEFORE INSERT ON runtime_approval_policy_decisions
		WHEN EXISTS (SELECT 1 FROM runtime_approval_policy_decisions)
		BEGIN
			SELECT RAISE(ABORT, 'second vote failed');
		END;
	`);
	await expect(approve("reviewer")).rejects.toThrow();
	expect(
		sqlite.prepare("SELECT id FROM runtime_approval_policy_decisions").all(),
	).toEqual([]);
	sqlite.exec("DROP TRIGGER fail_second_vote");
	expect(await approve("reviewer")).toMatchObject({ status: "approved" });
});
it("keeps one flow-draft promotion request per skill when the evidence grows", async () => {
	const { db } = setup();
	const input = {
		id: "approval-draft-1",
		tediId: "tedi-1",
		orgId: "org-1",
		skillId: "skill-1",
		skillRevision: 1,
		completedRunIds: ["run-1", "run-2", "run-3"],
		reason: null,
		description: "Keep the flow draft",
		createdAt: "2026-09-03T00:00:00.000Z",
		expiresAt: "2099-09-10T00:00:00.000Z",
		workflowId: "workflow-draft-1",
	};
	expect(
		(await ensureSkillDraftPromotionApprovalRequest(db, input)).created,
	).toBe(true);
	const repeat = await ensureSkillDraftPromotionApprovalRequest(db, {
		...input,
		completedRunIds: ["run-4", ...input.completedRunIds],
	});
	expect(repeat.created).toBe(false);
	expect(repeat.request.payload.completedRunIds).toEqual(input.completedRunIds);
	const pending = await listApprovalRequests(db, {
		orgId: "org-1",
		actionType: "skill_draft_promotion",
		status: "pending",
	});
	expect(pending.total).toBe(1);
	await expect(
		ensureSkillDraftPromotionApprovalRequest(db, {
			...input,
			skillId: "skill-2",
		}),
	).rejects.toThrow("different content");
});

describe("provisional outcome isolation", () => {
	it("CAS-promotes once and rolls back only a promoted record within its org", async () => {
		const { db } = setup();
		await createProvisionalOutcome(db, {
			id: "proposal-1",
			tediId: "tedi-1",
			orgId: "org-1",
			kind: "draft",
			title: "Draft",
			payload: {},
			createdAt: "2026-09-03T00:00:00.000Z",
		});
		const promoted = await promoteProvisionalOutcome(db, {
			id: "proposal-1",
			orgId: "org-1",
			actorId: "human-1",
			at: "2026-09-03T01:00:00.000Z",
			approvalRequestId: "approval-1",
		});
		expect(promoted).toMatchObject({
			state: "promoted",
			promotionApprovalRequestId: "approval-1",
			promotedBy: "human-1",
		});
		expect(
			await promoteProvisionalOutcome(db, {
				id: "proposal-1",
				orgId: "org-1",
				actorId: "human-2",
				at: "2026-09-03T02:00:00.000Z",
				approvalRequestId: "approval-2",
			}),
		).toBeUndefined();
		expect(
			await rollbackProvisionalOutcome(db, {
				id: "proposal-1",
				orgId: "org-2",
				actorId: "foreign",
				at: "2026-09-03T02:00:00.000Z",
				reason: "no",
			}),
		).toBeUndefined();
		const rolledBack = await rollbackProvisionalOutcome(db, {
			id: "proposal-1",
			orgId: "org-1",
			actorId: "human-1",
			at: "2026-09-03T02:00:00.000Z",
			reason: "regression",
		});
		expect(rolledBack).toMatchObject({
			state: "rolled_back",
			rollbackReason: "regression",
			rolledBackBy: "human-1",
		});
	});
});

describe("createApprovalRequestWithAudit", () => {
	const approval = {
		id: "approval-1",
		tediId: "tedi-1",
		orgId: "org-1",
		actionType: "home.tool_write",
		description: "Create a document",
		payload: { kind: "home_tool_write" },
		createdAt: "2026-10-16T10:00:00.000Z",
		expiresAt: "2099-10-17T10:00:00.000Z",
	};
	const audit = {
		organizationId: "org-1",
		actorId: "kernel",
		actorType: "kernel" as const,
		action: "approval.requested",
		resourceType: "approval_request",
		resourceId: "approval-1",
	};

	it("lands the pending approval and its audit row together", async () => {
		const { db } = setup();
		const created = await createApprovalRequestWithAudit(db, approval, audit);
		expect(created).toMatchObject({ id: "approval-1", status: "pending" });
		const rows = await db.all<{ action: string; resource_id: string }>(
			sql`SELECT action, resource_id FROM audit_events`,
		);
		expect(rows).toEqual([
			{ action: "approval.requested", resource_id: "approval-1" },
		]);
	});
});

describe("automatic scratch approval", () => {
	it("is inserted resolved and never enters the human pending list", async () => {
		const { db } = setup();
		const row = await createApprovalRequest(db, {
			id: "scratch",
			orgId: "fictional-org",
			tediId: "fictional-owner",
			actionType: "work_item.cleanup",
			description: "Cancel scratch Work",
			payload: { workItemId: "scratch-work" },
			createdAt: "2026-10-17T00:00:00Z",
			expiresAt: "2099-10-18T00:00:00Z",
			automaticApproval: {
				tediId: "fictional-owner",
				reason: "Disposable agent Work; no active Attempt",
			},
		});
		expect(row.status).toBe("approved");
		expect(row.resolvedBy).toBe("fictional-owner");
		expect(
			(
				await listApprovalRequests(db, {
					orgId: "fictional-org",
					status: "pending",
				})
			).total,
		).toBe(0);
	});
});

describe("exact owner tool approval consumption", () => {
	it("re-arms a consumed run for one more gateway run of the narrowed call, owned by that run only", async () => {
		const { db } = setup();
		const now = "2026-01-01T01:00:00.000Z";
		await createApprovalRequest(db, {
			id: "purge-1",
			orgId: "org-1",
			tediId: "tedi-1",
			actionType: "mcp.tool_call",
			description: "Purge archived items",
			payload: {
				kind: "mcp_tool_call",
				fingerprint: "exact-input",
				args: { kinds: ["workspaces"], dryRun: false },
			},
			createdAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2099-01-02T00:00:00.000Z",
		});
		await resolveApprovalRequest(db, "purge-1", {
			status: "approved",
			resolvedBy: "owner-1",
		});
		const claim = { id: "purge-1", organizationId: "org-1", now };
		expect(await claimOwnerToolApprovalExecution(db, claim)).toBe(true);
		const next = {
			...claim,
			startedAt: now,
			now: "2026-01-01T01:00:10.000Z",
			args: {
				kinds: ["workspaces"],
				dryRun: false,
				resumeAfter: { workspaces: "ws-9" },
			},
			execution: {
				status: "queued" as const,
				startedAt: now,
				nextAttemptAt: "2026-01-01T01:00:10.000Z",
			},
			continuation: { runs: 1 },
		};
		// Not before the gateway consumed this run.
		expect(await continueOwnerToolApprovalExecution(db, next)).toBe(false);
		const consume = { ...claim, fingerprint: "exact-input" };
		expect(await consumeOwnerToolApproval(db, consume)).toBe(true);
		expect(
			await continueOwnerToolApprovalExecution(db, {
				...next,
				startedAt: "2026-01-01T00:59:00.000Z",
			}),
		).toBe(false);
		expect(await continueOwnerToolApprovalExecution(db, next)).toBe(true);
		// Only once: the run is queued now, no longer the running claim.
		expect(await continueOwnerToolApprovalExecution(db, next)).toBe(false);
		const row = await getApprovalRequestById(db, "purge-1");
		expect(row?.payload).toMatchObject({
			args: next.args,
			execution: { status: "queued" },
			continuation: { runs: 1 },
		});
		expect(row?.payload).not.toHaveProperty("consumedAt");
		expect(
			await listDueOwnerToolApprovals(db, "2026-01-01T01:00:20.000Z"),
		).toHaveLength(1);
		expect(await consumeOwnerToolApproval(db, consume)).toBe(true);
		expect(await consumeOwnerToolApproval(db, consume)).toBe(false);
	});

	it("queues an approved purge for the queue and re-queues only stale deleting purge runs", async () => {
		const { db } = setup();
		const now = "2026-01-01T01:00:00.000Z";
		const create = async (id: string, endpoint: string, dryRun: boolean) => {
			await createApprovalRequest(db, {
				id,
				orgId: "org-1",
				tediId: "tedi-1",
				actionType: "mcp.tool_call",
				description: "Purge archived items",
				payload: {
					kind: "mcp_tool_call",
					fingerprint: "exact-input",
					target: { transport: "rpc", endpoint },
					args: { kinds: ["workspaces"], dryRun },
				},
				createdAt: "2026-01-01T00:00:00.000Z",
				expiresAt: "2099-01-02T00:00:00.000Z",
			});
			await resolveApprovalRequest(db, id, {
				status: "approved",
				resolvedBy: "owner-1",
			});
		};
		const purge = "osWorkspaces/workspaces/purgeArchived";
		await create("purge-1", purge, false);
		await create("other-1", "clients/delete", false);
		await create("dry-1", purge, true);
		const queue = { id: "purge-1", organizationId: "org-1", now };
		expect(await queueOwnerToolApprovalExecution(db, queue)).toBe(true);
		expect(await queueOwnerToolApprovalExecution(db, queue)).toBe(false);
		expect(await listDueOwnerToolApprovals(db, now)).toHaveLength(1);
		await recordOwnerToolApprovalExecution(db, {
			...queue,
			execution: { status: "running", startedAt: now },
		});
		for (const id of ["other-1", "dry-1"]) {
			expect(await claimOwnerToolApprovalExecution(db, { ...queue, id })).toBe(
				true,
			);
		}
		for (const id of ["purge-1", "other-1", "dry-1"]) {
			expect(
				await consumeOwnerToolApproval(db, {
					...queue,
					id,
					fingerprint: "exact-input",
				}),
			).toBe(true);
		}
		const requeue = {
			now: "2026-01-01T02:00:00.000Z",
			endpoints: [purge],
		};
		expect(
			await requeueStaleContinuableOwnerToolApprovals(db, {
				...requeue,
				staleBefore: "2026-01-01T00:59:00.000Z",
			}),
		).toBe(0);
		expect(
			await requeueStaleContinuableOwnerToolApprovals(db, {
				...requeue,
				staleBefore: "2026-01-01T01:50:00.000Z",
			}),
		).toBe(1);
		const row = await getApprovalRequestById(db, "purge-1");
		expect(row?.payload).toMatchObject({ execution: { status: "queued" } });
		expect(row?.payload).not.toHaveProperty("consumedAt");
		expect(
			(await getApprovalRequestById(db, "other-1"))?.payload,
		).toHaveProperty("consumedAt");
		// A run the busy database failed is re-queued too, a bounded number of times.
		const failed = {
			id: "purge-1",
			organizationId: "org-1",
			execution: {
				status: "failed" as const,
				startedAt: requeue.now,
				error: "SERVICE_UNAVAILABLE: Database temporarily unavailable",
			},
		};
		const again = {
			...requeue,
			staleBefore: "2026-01-01T01:50:00.000Z",
			maxTransientRetries: 1,
		};
		expect(await recordOwnerToolApprovalExecution(db, failed)).not.toBeNull();
		expect(await requeueStaleContinuableOwnerToolApprovals(db, again)).toBe(1);
		expect(await recordOwnerToolApprovalExecution(db, failed)).not.toBeNull();
		expect(await requeueStaleContinuableOwnerToolApprovals(db, again)).toBe(0);
	});

	it("claims once and preserves tenant, fingerprint, expiry and pending fences", async () => {
		const { db } = setup();
		await createApprovalRequest(db, {
			id: "gateway-1",
			orgId: "org-1",
			tediId: "tedi-1",
			actionType: "mcp.tool_call",
			description: "Send approved content",
			payload: { fingerprint: "exact-input" },
			createdAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2099-01-02T00:00:00.000Z",
		});
		const input = {
			id: "gateway-1",
			organizationId: "org-1",
			fingerprint: "exact-input",
			now: "2026-01-01T01:00:00.000Z",
		};
		expect(await consumeOwnerToolApproval(db, input)).toBe(false);
		await resolveApprovalRequest(db, input.id, {
			status: "approved",
			resolvedBy: "owner-1",
		});
		expect(
			await consumeOwnerToolApproval(db, {
				...input,
				organizationId: "other-org",
			}),
		).toBe(false);
		expect(
			await consumeOwnerToolApproval(db, {
				...input,
				fingerprint: "changed-input",
			}),
		).toBe(false);
		expect(
			await consumeOwnerToolApproval(db, {
				...input,
				now: "2099-01-03T00:00:00.000Z",
			}),
		).toBe(false);
		expect(await consumeOwnerToolApproval(db, input)).toBe(true);
		expect(await consumeOwnerToolApproval(db, input)).toBe(false);
	});
	it("refuses to claim pending, rejected or expired calls", async () => {
		const { db } = setup();
		for (const status of ["pending", "rejected", "approved"] as const) {
			await createApprovalRequest(db, {
				id: status,
				orgId: "org-1",
				tediId: "tedi-1",
				actionType: "mcp.tool_call",
				description: "Delete a client",
				payload: { kind: "mcp_tool_call", fingerprint: "exact-input" },
				createdAt: "2026-01-01T00:00:00.000Z",
				expiresAt: "2099-01-02T00:00:00.000Z",
			});
			if (status !== "pending") {
				expect(
					await resolveApprovalRequest(db, status, {
						status,
						resolvedBy: "owner-1",
					}),
				).toMatchObject({ status });
			}
			expect(
				await claimOwnerToolApprovalExecution(db, {
					id: status,
					organizationId: "org-1",
					now:
						status === "approved"
							? "2099-01-02T00:00:00.000Z"
							: "2026-01-01T01:00:00.000Z",
				}),
			).toBe(false);
		}
	});

	it("allows only one credential retry after consumption", async () => {
		const { db } = setup();
		const now = "2026-01-01T01:00:00.000Z";
		const claim = { id: "cms-auth", organizationId: "org-1", now };
		const consume = { ...claim, fingerprint: "exact-input" };
		const failure = {
			status: "failed" as const,
			startedAt: now,
		};
		await createApprovalRequest(db, {
			id: claim.id,
			orgId: claim.organizationId,
			tediId: "tedi-1",
			actionType: "mcp.tool_call",
			description: "Update content",
			payload: { kind: "mcp_tool_call", fingerprint: consume.fingerprint },
			createdAt: now,
			expiresAt: "2099-01-02T00:00:00.000Z",
		});
		await resolveApprovalRequest(db, claim.id, {
			status: "approved",
			resolvedBy: "owner-1",
		});
		expect(await claimOwnerToolApprovalExecution(db, claim)).toBe(true);
		expect(await consumeOwnerToolApproval(db, consume)).toBe(true);
		expect(
			await recordOwnerToolApprovalExecution(db, {
				...claim,
				execution: failure,
				credentialFailureBeforeDispatch: true,
			}),
		).toMatchObject({ retryable: true });
		const retryAt = "2026-01-01T01:00:02.000Z";
		expect(
			await reclaimOwnerToolApprovalExecution(db, {
				...claim,
				now: retryAt,
				retriedBy: "owner-1",
				attempt: 2,
				staleBefore: now,
			}),
		).toBe(true);
		expect(
			await consumeOwnerToolApproval(db, { ...consume, now: retryAt }),
		).toBe(true);
		expect(
			await recordOwnerToolApprovalExecution(db, {
				...claim,
				execution: { ...failure, startedAt: retryAt, attempt: 2 },
				credentialFailureBeforeDispatch: true,
			}),
		).toMatchObject({ retryable: false });
		expect(
			(await getApprovalRequestById(db, claim.id))?.payload.consumedAt,
		).toBe(retryAt);
	});
});

describe("Home write approval call consumption", () => {
	it("runs each approved call once, falling back only from user to tenant, until it expires", async () => {
		const { db } = setup();
		await createApprovalRequest(db, {
			id: "home-1",
			orgId: "org-1",
			tediId: "tedi-1",
			actionType: "home.tool_write",
			description: "Create a sheet",
			payload: { kind: "home_tool_write" },
			createdAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2099-01-02T00:00:00.000Z",
		});
		const input = {
			id: "home-1",
			organizationId: "org-1",
			now: "2026-01-01T01:00:00.000Z",
		};
		const user = `user_${"a".repeat(64)}`;
		const tenant = `tenant_${"a".repeat(64)}`;
		const consume = (slot: string, overrides?: Partial<typeof input>) =>
			consumeHomeToolApprovalCall(db, { ...input, ...overrides, slot });
		expect(await consume(user)).toBe(false);
		await resolveApprovalRequest(db, input.id, {
			status: "approved",
			resolvedBy: "owner-1",
		});
		expect(await consume(user, { organizationId: "other-org" })).toBe(false);
		expect(await consume(user)).toBe(true);
		expect(await consume(user)).toBe(false);
		expect(await consume(tenant)).toBe(true);
		expect(await consume(tenant)).toBe(false);
		expect(await consume(`user_${"b".repeat(64)}`)).toBe(true);
		// A tenant run spends the user slot: no second run in the other order.
		expect(await consume(`tenant_${"c".repeat(64)}`)).toBe(true);
		expect(await consume(`user_${"c".repeat(64)}`)).toBe(false);
		expect(
			await consume(`user_${"d".repeat(64)}`, {
				now: "2099-01-02T00:00:00.000Z",
			}),
		).toBe(false);
		await expect(consume("user_invalid")).rejects.toThrow(
			"Invalid Home approval call slot",
		);
	});
});

describe("pending owner tool approval lookup", () => {
	it("finds only the open request for the same organization and call", async () => {
		const { db } = setup();
		await createApprovalRequest(db, {
			id: "gateway-open",
			orgId: "org-1",
			tediId: "tedi-1",
			actionType: "mcp.tool_call",
			description: "Run skill: Example research",
			payload: { fingerprint: "exact-input" },
			createdAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2026-01-02T00:00:00.000Z",
		});
		const input = {
			organizationId: "org-1",
			fingerprint: "exact-input",
			now: "2026-01-01T01:00:00.000Z",
		};
		expect(await findPendingOwnerToolApproval(db, input)).toEqual({
			id: "gateway-open",
		});
		for (const miss of [
			{ organizationId: "other-org" },
			{ fingerprint: "changed-input" },
			{ now: "2026-01-03T00:00:00.000Z" },
		])
			expect(
				await findPendingOwnerToolApproval(db, { ...input, ...miss }),
			).toBeUndefined();
		await resolveApprovalRequest(db, "gateway-open", {
			status: "rejected",
			resolvedBy: "owner-1",
		});
		expect(await findPendingOwnerToolApproval(db, input)).toBeUndefined();
	});
});

it("claims queued calls only when due, recovers a cut-off run, and rejects an old completion", async () => {
	const { db } = setup();
	const now = "2026-10-31T12:00:00.000Z";
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(now));
	onTestFinished(() => {
		vi.useRealTimers();
	});
	await createApprovalRequest(db, {
		id: "queued-1",
		orgId: "org-1",
		tediId: "anchor",
		actionType: "mcp.tool_call",
		description: "Delete a skill",
		payload: {
			kind: "mcp_tool_call",
			fingerprint: "fp",
			execution: {
				status: "queued",
				startedAt: now,
				nextAttemptAt: "2026-10-31T12:01:00.000Z",
			},
		},
		createdAt: now,
		expiresAt: "2099-11-01T12:00:00.000Z",
	});
	await resolveApprovalRequest(db, "queued-1", {
		status: "approved",
		resolvedBy: "owner",
	});
	const claim = {
		id: "queued-1",
		organizationId: "org-1",
		now,
		retriedBy: "approval-queue",
		attempt: 2,
		staleBefore: "2026-10-31T11:50:00.000Z",
	};
	expect(await listDueOwnerToolApprovals(db, now)).toHaveLength(0);
	expect(await reclaimOwnerToolApprovalExecution(db, claim)).toBe(false);
	const due = "2026-10-31T12:02:00.000Z";
	expect(await listDueOwnerToolApprovals(db, due)).toHaveLength(1);
	expect(
		await reclaimOwnerToolApprovalExecution(db, {
			...claim,
			organizationId: "org-2",
			now: due,
		}),
	).toBe(false);
	expect(
		await reclaimOwnerToolApprovalExecution(db, { ...claim, now: due }),
	).toBe(true);
	expect(
		await reclaimOwnerToolApprovalExecution(db, { ...claim, now: due }),
	).toBe(false);
	expect(await listDueOwnerToolApprovals(db, due)).toHaveLength(0);
	expect(
		await recordOwnerToolApprovalExecution(db, {
			id: "queued-1",
			organizationId: "org-1",
			execution: { status: "failed", startedAt: now },
		}),
	).toBeNull();
	expect(
		await listDueOwnerToolApprovals(db, "2026-10-31T12:13:00.000Z"),
	).toHaveLength(1);
	expect(
		await reclaimOwnerToolApprovalExecution(db, {
			...claim,
			now: "2099-11-02T12:00:00.000Z",
			staleBefore: "2099-11-02T11:50:00.000Z",
		}),
	).toBe(false);
	const attention = await listApprovalRequests(db, {
		orgId: "org-1",
		executionAttentionOnly: true,
	});
	expect(attention.total).toBe(1);
	// A passed window leaves Needs review; History still has the row.
	await db.run(
		sql`update tedi_approval_requests set expires_at = '2000-01-01T00:00:00.000Z' where org_id = 'org-1'`,
	);
	expect(
		(
			await listApprovalRequests(db, {
				orgId: "org-1",
				executionAttentionOnly: true,
			})
		).total,
	).toBe(0);
	expect(
		(
			await listApprovalRequests(db, {
				orgId: "org-2",
				executionAttentionOnly: true,
			})
		).total,
	).toBe(0);
});
