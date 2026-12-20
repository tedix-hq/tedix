import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { eq, sql } from "drizzle-orm";
import { apps } from "../schema/apps";
import { appTools } from "../schema/tools";
import { getAppByIdWithToolsForOrganization } from "./app-records";
import { createOsApprovalRule } from "./os-approval-rules";
import {
	consumeHomeToolApprovalCall,
	consumeOwnerToolApproval,
} from "@tedix/db/queries/owner-tool-approvals/consumption";
import {
	claimOwnerToolApprovalExecution,
	continueOwnerToolApprovalExecution,
	reclaimOwnerToolApprovalExecution,
	queueOwnerToolApprovalExecution,
	recordOwnerToolApprovalExecution,
} from "@tedix/db/queries/owner-tool-approvals/execution";
import { findPendingOwnerToolApproval } from "@tedix/db/queries/owner-tool-approvals/lookup";
import {
	listDueOwnerToolApprovals,
	requeueStaleContinuableOwnerToolApprovals,
} from "@tedix/db/queries/owner-tool-approvals/sweeps";
import {
	type CreateApprovalRequestParams,
	createApprovalRequest,
	createApprovalRequestWithAudit,
	ensurePaymentBudgetOverrideRequest,
	ensureSkillDraftPromotionApprovalRequest,
} from "./approvals/create";
import { expireStaleApprovals } from "./approvals/expire";
import { resolveApprovalRequest } from "./approvals/resolve";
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

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1','First Org','first-org'), ('org-2','Second Org','second-org');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-1','org-1','Tedi','tedi'), ('approval-anchor','org-1','Approval anchor','approval-anchor'),
			('anchor','org-1','Anchor','anchor'), ('tedi-cto','org-1','CTO','cto'), ('tedi-cmo','org-1','CMO','cmo');
	`);
	return { db, engine };
}

it("keeps an approved tool live during review and applies the held definition on approval", async () => {
	const { db } = await setup();
	await db.insert(coreTable(db, apps)).values({
		id: "app-held",
		organizationId: "org-1",
		name: "Held App",
		slug: "held-app",
	});
	const newSchema = {
		type: "object" as const,
		properties: { query: { type: "string" } },
	};
	await db.insert(coreTable(db, appTools)).values({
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
	const { db } = await setup();
	await db
		.insert(coreTable(db, apps))
		.values({ id: "app", organizationId: "org-1", name: "App", slug: "app" });
	await db.insert(coreTable(db, appTools)).values(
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
	expect(await getPendingToolReviewApprovalId(db, input)).toBe(current!.id);
	expect(await getApprovalRequestById(db, old!.id)).toMatchObject({
		status: "cancelled",
		payload: { supersededBy: current!.id },
	});
	expect(
		await resolveToolCatalogApprovalRequest(db, old!.id, {
			status: "approved",
			resolvedBy: "owner",
		}),
	).toBeUndefined();
	await resolveToolCatalogApprovalRequest(db, current!.id, {
		status: "approved",
		resolvedBy: "owner",
	});
	expect(await visibleTools()).toEqual(["read_a", "read_b"]);
});

it.each([
	["the pending count drops", "b", { reviewState: "live" }],
	[
		"a schema hash changes without changing the count",
		"a",
		{ schemaSourceHash: "changed" },
	],
] as const)(
	"rejects a stale review when %s and accepts a refreshed one",
	async (_, rowId, change) => {
		const { db, input } = await setupToolReview();
		const [old] = await reconcileToolReviewApproval(db, input);
		await db
			.update(coreTable(db, appTools))
			.set(change)
			.where(eq(coreTable(db, appTools).id, rowId));
		const approve = (id: string) =>
			resolveToolCatalogApprovalRequest(db, id, {
				status: "approved",
				resolvedBy: "owner",
			});
		expect(await approve(old!.id)).toBeUndefined();
		expect(await getApprovalRequestById(db, old!.id)).toMatchObject({
			status: "pending",
		});
		const [current] = await reconcileToolReviewApproval(db, input);
		expect(await approve(current!.id)).toMatchObject({ status: "approved" });
	},
);

it("leaves another tenant's tool review alone, even after its pending tools are gone", async () => {
	const { db, input } = await setupToolReview();
	const [card] = await reconcileToolReviewApproval(db, input);
	const foreign = { ...input, organizationId: "org-2" };
	expect(await reconcileToolReviewApproval(db, foreign)).toEqual([]);
	expect(await getPendingToolReviewApprovalId(db, foreign)).toBeNull();
	await db.update(coreTable(db, appTools)).set({ reviewState: "live" });
	await reconcileToolReviewApproval(db, foreign);
	await supersedeToolReviewApprovals(db, foreign);
	expect(await getApprovalRequestById(db, card!.id)).toMatchObject({
		status: "pending",
	});
	await reconcileToolReviewApproval(db, input);
	expect(await getApprovalRequestById(db, card!.id)).toMatchObject({
		status: "cancelled",
	});
});

function seedApproval(
	db: Awaited<ReturnType<typeof setup>>["db"],
	id: string,
	overrides: Partial<Omit<CreateApprovalRequestParams, "id">> = {},
) {
	return createApprovalRequest(db, {
		id,
		tediId: "tedi-1",
		orgId: "org-1",
		actionType: "deploy",
		description: `Approve ${id}`,
		payload: { kind: "test" },
		createdAt: "2026-08-06T10:00:00.000Z",
		expiresAt: "2099-08-07T10:00:00.000Z",
		...overrides,
	});
}

describe("payment budget override request identity", () => {
	it("creates one review for a rejected event and refuses a cross-tenant reuse", async () => {
		const { db } = await setup();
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
		expect(retry).toMatchObject({
			created: false,
			request: { description: first.request.description },
		});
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
		const { db } = await setup();
		const orgId = "org-1";
		await seedApproval(db, "past-due", {
			expiresAt: "2020-01-02T00:00:00.000Z",
		});
		await seedApproval(db, "waiting");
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

	it("paginates and counts pending approvals within the organization and optional tedi", async () => {
		const { db } = await setup();
		await seedApproval(db, "a-cto", { tediId: "tedi-cto" });
		await seedApproval(db, "a-cmo", {
			tediId: "tedi-cmo",
			createdAt: "2026-08-06T11:00:00.000Z",
		});
		await seedApproval(db, "a-other-org", {
			orgId: "org-2",
			tediId: "tedi-cmo",
			createdAt: "2026-08-06T12:00:00.000Z",
		});

		const options = { orgId: "org-1", status: "pending" as const };
		expect(
			await listApprovalRequests(db, { ...options, limit: 1 }),
		).toMatchObject({
			data: [{ id: "a-cmo" }],
			total: 2,
		});
		expect(
			await listApprovalRequests(db, { ...options, tediId: "tedi-cmo" }),
		).toMatchObject({ data: [{ id: "a-cmo" }], total: 1 });
	});
});

describe("approval with approver edits", () => {
	it("writes the edited payload only with an approval of a pending request", async () => {
		const { db } = await setup();
		await seedApproval(db, "edit");
		await seedApproval(db, "deny");
		const edited = { kind: "test", args: { title: "Changed" } };

		const rejected = await resolveApprovalRequest(db, "deny", {
			status: "rejected",
			resolvedBy: "user-1",
			payload: edited,
		});
		expect(rejected).toMatchObject({
			status: "rejected",
			payload: { kind: "test" },
		});
		expect(rejected?.payload).not.toHaveProperty("args");
		await resolveApprovalRequest(db, "edit", {
			status: "approved",
			resolvedBy: "user-1",
			payload: edited,
		});
		expect(
			await resolveApprovalRequest(db, "edit", {
				status: "approved",
				resolvedBy: "user-2",
				payload: { kind: "test", args: { title: "Late" } },
			}),
		).toBeUndefined();
		expect(await getApprovalRequestById(db, "edit")).toMatchObject({
			status: "approved",
			payload: edited,
			resolvedBy: "user-1",
		});
	});
});

it("requires the named approver and records all matching votes atomically", async () => {
	const { db, engine } = await setup();
	await engine.exec(`
		INSERT INTO users (id,email) VALUES ('reviewer','reviewer@example.test'), ('other','other@example.test');
		INSERT INTO organization_members (id,organization_id,descope_user_id,user_id,email,status) VALUES
			('reviewer','org-1','reviewer','reviewer','reviewer@example.test','active'),
			('other','org-1','other','other','other@example.test','active');
	`);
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
	await seedApproval(db, "named");
	const approve = (id: string) =>
		resolveApprovalRequest(db, "named", {
			status: "approved",
			resolvedBy: `user:${id}`,
			policyDecider: { type: "user", id },
		});
	expect(await approve("other")).toBeUndefined();
	await engine.exec(`
		CREATE FUNCTION fail_second_vote() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF EXISTS (SELECT 1 FROM runtime_approval_policy_decisions) THEN
				RAISE EXCEPTION 'second vote failed';
			END IF;
			RETURN NEW;
		END;
		$$;
		CREATE TRIGGER fail_second_vote BEFORE INSERT ON runtime_approval_policy_decisions
			FOR EACH ROW EXECUTE FUNCTION fail_second_vote();
	`);
	await expect(approve("reviewer")).rejects.toThrow("second vote failed");
	const votes = async () =>
		(await engine.query("SELECT id FROM runtime_approval_policy_decisions"))
			.rows;
	expect(await votes()).toEqual([]);
	expect(await getApprovalRequestById(db, "named")).toMatchObject({
		status: "pending",
	});
	await engine.exec(
		"DROP TRIGGER fail_second_vote ON runtime_approval_policy_decisions",
	);
	expect(await approve("reviewer")).toMatchObject({ status: "approved" });
	expect(await votes()).toHaveLength(2);
});
it("keeps one flow-draft promotion request per skill when the evidence grows", async () => {
	const { db } = await setup();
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
	expect(repeat).toMatchObject({
		created: false,
		request: { payload: { completedRunIds: input.completedRunIds } },
	});
	await expect(
		ensureSkillDraftPromotionApprovalRequest(db, {
			...input,
			skillId: "skill-2",
		}),
	).rejects.toThrow("different content");
});

describe("provisional outcome isolation", () => {
	it("CAS-promotes once and rolls back only a promoted record within its org", async () => {
		const { db } = await setup();
		const proposal = { id: "proposal-1", orgId: "org-1" };
		await createProvisionalOutcome(db, {
			...proposal,
			tediId: "tedi-1",
			kind: "draft",
			title: "Draft",
			payload: {},
			createdAt: "2026-09-03T00:00:00.000Z",
		});
		await seedApproval(db, "approval-1");
		const promoted = await promoteProvisionalOutcome(db, {
			...proposal,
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
				...proposal,
				actorId: "human-2",
				at: "2026-09-03T02:00:00.000Z",
				approvalRequestId: "approval-2",
			}),
		).toBeUndefined();
		const rollback = (orgId: string) =>
			rollbackProvisionalOutcome(db, {
				...proposal,
				orgId,
				actorId: "human-1",
				at: "2026-09-03T02:00:00.000Z",
				reason: "regression",
			});
		expect(await rollback("org-2")).toBeUndefined();
		expect(await rollback("org-1")).toMatchObject({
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
		const { db } = await setup();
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
		const { db } = await setup();
		await seedApproval(db, "scratch", {
			actionType: "work_item.cleanup",
			payload: { workItemId: "scratch-work" },
			automaticApproval: {
				tediId: "tedi-1",
				reason: "Disposable agent Work; no active Attempt",
			},
		});
		expect(await getApprovalRequestById(db, "scratch")).toMatchObject({
			status: "approved",
			resolvedBy: "tedi-1",
		});
		expect(
			await listApprovalRequests(db, { orgId: "org-1", status: "pending" }),
		).toEqual({
			data: [],
			total: 0,
		});
	});
});

const ownerToolNow = "2026-01-01T01:00:00.000Z";
const ownerToolExpiry = "2099-01-02T00:00:00.000Z";
const ownerToolFingerprint = "exact-input";

function seedOwnerToolApproval(
	db: Awaited<ReturnType<typeof setup>>["db"],
	id: string,
	payload: CreateApprovalRequestParams["payload"] = {},
) {
	return seedApproval(db, id, {
		actionType: "mcp.tool_call",
		payload: {
			kind: "mcp_tool_call",
			fingerprint: ownerToolFingerprint,
			...payload,
		},
		createdAt: "2026-01-01T00:00:00.000Z",
		expiresAt: ownerToolExpiry,
	});
}

function approveAsOwner(
	db: Awaited<ReturnType<typeof setup>>["db"],
	id: string,
) {
	return resolveApprovalRequest(db, id, {
		status: "approved",
		resolvedBy: "owner-1",
	});
}

describe("exact owner tool approval consumption", () => {
	it("re-arms a consumed run for one more gateway run of the narrowed call, owned by that run only", async () => {
		const { db } = await setup();
		const now = ownerToolNow;
		const claim = { id: "purge-1", organizationId: "org-1", now };
		await seedOwnerToolApproval(db, claim.id, {
			args: { kinds: ["workspaces"], dryRun: false },
		});
		await approveAsOwner(db, claim.id);
		expect(await claimOwnerToolApprovalExecution(db, claim)).toBe(true);
		const nextAttemptAt = "2026-01-01T01:00:10.000Z";
		const next = {
			...claim,
			startedAt: now,
			now: nextAttemptAt,
			args: {
				kinds: ["workspaces"],
				dryRun: false,
				resumeAfter: { workspaces: "ws-9" },
			},
			execution: {
				status: "queued" as const,
				startedAt: now,
				nextAttemptAt,
			},
			continuation: { runs: 1 },
		};
		// Not before the gateway consumed this run.
		expect(await continueOwnerToolApprovalExecution(db, next)).toBe(false);
		const consume = { ...claim, fingerprint: ownerToolFingerprint };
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
		const due = await listDueOwnerToolApprovals(db, nextAttemptAt);
		expect(due).toMatchObject([
			{
				id: claim.id,
				payload: {
					args: next.args,
					continuation: { runs: 1 },
				},
			},
		]);
		expect(
			await consumeOwnerToolApproval(db, { ...consume, now: nextAttemptAt }),
		).toBe(true);
	});

	it("queues an approved purge for the queue and re-queues only stale deleting purge runs", async () => {
		const { db } = await setup();
		const now = ownerToolNow;
		const purge = "osWorkspaces/workspaces/purgeArchived";
		const queue = { id: "purge-1", organizationId: "org-1", now };
		await seedOwnerToolApproval(db, queue.id, {
			target: { transport: "rpc", endpoint: purge },
			args: { kinds: ["workspaces"], dryRun: false },
		});
		await approveAsOwner(db, queue.id);
		await queueOwnerToolApprovalExecution(db, queue);
		expect(await queueOwnerToolApprovalExecution(db, queue)).toBe(false);
		expect(await listDueOwnerToolApprovals(db, now)).toMatchObject([
			{ id: queue.id },
		]);
		await recordOwnerToolApprovalExecution(db, {
			...queue,
			execution: { status: "running", startedAt: now },
		});
		for (const [id, endpoint, dryRun] of [
			["other-1", "clients/delete", false],
			["dry-1", purge, true],
		] as const) {
			await seedOwnerToolApproval(db, id, {
				target: { transport: "rpc", endpoint },
				args: { kinds: ["workspaces"], dryRun },
			});
			await approveAsOwner(db, id);
			expect(await claimOwnerToolApprovalExecution(db, { ...queue, id })).toBe(
				true,
			);
		}
		const consume = (id: string) =>
			consumeOwnerToolApproval(db, {
				...queue,
				id,
				fingerprint: ownerToolFingerprint,
			});
		for (const id of [queue.id, "other-1", "dry-1"]) {
			expect(await consume(id)).toBe(true);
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
		expect(await listDueOwnerToolApprovals(db, requeue.now)).toMatchObject([
			{ id: queue.id },
		]);
		expect(await consume("other-1")).toBe(false);
		expect(await consume("dry-1")).toBe(false);
		// A run the busy database failed is re-queued too, a bounded number of times.
		const failed = {
			...queue,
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
		await recordOwnerToolApprovalExecution(db, failed);
		expect(await requeueStaleContinuableOwnerToolApprovals(db, again)).toBe(1);
		expect(await recordOwnerToolApprovalExecution(db, failed)).not.toBeNull();
		expect(await requeueStaleContinuableOwnerToolApprovals(db, again)).toBe(0);
	});

	it("finds a pending exact call, then lets only that approved call be consumed once", async () => {
		const { db } = await setup();
		const input = {
			id: "gateway-1",
			organizationId: "org-1",
			fingerprint: ownerToolFingerprint,
			now: ownerToolNow,
		};
		const mismatches = [
			{ organizationId: "org-2" },
			{ fingerprint: "changed-input" },
			{ now: ownerToolExpiry },
		];
		await seedApproval(db, input.id, {
			actionType: "mcp.tool_call",
			payload: { fingerprint: input.fingerprint },
			createdAt: "2026-01-01T00:00:00.000Z",
			expiresAt: ownerToolExpiry,
		});
		expect(await findPendingOwnerToolApproval(db, input)).toEqual({
			id: input.id,
		});
		for (const mismatch of mismatches) {
			expect(
				await findPendingOwnerToolApproval(db, { ...input, ...mismatch }),
				JSON.stringify(mismatch),
			).toBeUndefined();
		}
		expect(await consumeOwnerToolApproval(db, input)).toBe(false);
		await approveAsOwner(db, input.id);
		expect(await findPendingOwnerToolApproval(db, input)).toBeUndefined();
		for (const mismatch of mismatches) {
			expect(
				await consumeOwnerToolApproval(db, { ...input, ...mismatch }),
				JSON.stringify(mismatch),
			).toBe(false);
		}
		expect(await consumeOwnerToolApproval(db, input)).toBe(true);
		expect(await consumeOwnerToolApproval(db, input)).toBe(false);
	});
	it("refuses to claim pending, rejected or expired calls", async () => {
		const { db } = await setup();
		for (const status of ["pending", "rejected", "approved"] as const) {
			await seedOwnerToolApproval(db, status);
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
					now: status === "approved" ? ownerToolExpiry : ownerToolNow,
				}),
				status,
			).toBe(false);
		}
	});

	it("allows only one credential retry after consumption", async () => {
		const { db } = await setup();
		const now = ownerToolNow;
		const claim = { id: "cms-auth", organizationId: "org-1", now };
		const consume = { ...claim, fingerprint: ownerToolFingerprint };
		const recordFailure = (startedAt: string, attempt?: number) =>
			recordOwnerToolApprovalExecution(db, {
				...claim,
				execution: { status: "failed", startedAt, attempt },
				credentialFailureBeforeDispatch: true,
			});
		await seedOwnerToolApproval(db, claim.id);
		await approveAsOwner(db, claim.id);
		expect(await claimOwnerToolApprovalExecution(db, claim)).toBe(true);
		expect(await consumeOwnerToolApproval(db, consume)).toBe(true);
		await recordFailure(now);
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
		expect(await recordFailure(retryAt, 2)).toMatchObject({ retryable: false });
		expect(
			await consumeOwnerToolApproval(db, { ...consume, now: retryAt }),
		).toBe(false);
	});
});

describe("Home write approval call consumption", () => {
	it("runs each approved call once, falling back only from user to tenant, until it expires", async () => {
		const { db } = await setup();
		await seedApproval(db, "home-1", {
			actionType: "home.tool_write",
			payload: { kind: "home_tool_write" },
			expiresAt: ownerToolExpiry,
		});
		const input = {
			id: "home-1",
			organizationId: "org-1",
			now: ownerToolNow,
		};
		const user = `user_${"a".repeat(64)}`;
		const tenant = `tenant_${"a".repeat(64)}`;
		const consume = (slot: string, overrides?: Partial<typeof input>) =>
			consumeHomeToolApprovalCall(db, { ...input, ...overrides, slot });
		expect(await consume(user)).toBe(false);
		await approveAsOwner(db, input.id);
		expect(await consume(user, { organizationId: "org-2" })).toBe(false);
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
				now: ownerToolExpiry,
			}),
		).toBe(false);
		await expect(consume("user_invalid")).rejects.toThrow(
			"Invalid Home approval call slot",
		);
	});
});

it("claims queued calls only when due, recovers a cut-off run, and rejects an old completion", async () => {
	const { db } = await setup();
	const now = "2026-10-31T12:00:00.000Z";
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(now));
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const claim = {
		id: "queued-1",
		organizationId: "org-1",
		now,
		retriedBy: "approval-queue",
		attempt: 2,
		staleBefore: "2026-10-31T11:50:00.000Z",
	};
	await seedOwnerToolApproval(db, claim.id, {
		execution: {
			status: "queued",
			startedAt: now,
			nextAttemptAt: "2026-10-31T12:01:00.000Z",
		},
	});
	await approveAsOwner(db, claim.id);
	expect(await listDueOwnerToolApprovals(db, now)).toHaveLength(0);
	expect(await reclaimOwnerToolApprovalExecution(db, claim)).toBe(false);
	const due = "2026-10-31T12:02:00.000Z";
	expect(await listDueOwnerToolApprovals(db, due)).toMatchObject([
		{ id: claim.id },
	]);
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
			...claim,
			execution: { status: "failed", startedAt: now },
		}),
	).toBeNull();
	expect(
		await listDueOwnerToolApprovals(db, "2026-10-31T12:13:00.000Z"),
	).toMatchObject([{ id: claim.id }]);
	expect(
		await reclaimOwnerToolApprovalExecution(db, {
			...claim,
			now: ownerToolExpiry,
			staleBefore: "2099-01-01T23:50:00.000Z",
		}),
	).toBe(false);
	const attention = (orgId: string) =>
		listApprovalRequests(db, { orgId, executionAttentionOnly: true });
	expect(await attention("org-1")).toMatchObject({
		data: [{ id: claim.id }],
		total: 1,
	});
	expect(await attention("org-2")).toEqual({ data: [], total: 0 });
	vi.setSystemTime(new Date(ownerToolExpiry));
	expect(await attention("org-1")).toEqual({ data: [], total: 0 });
});
