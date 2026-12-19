import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { createDbClient } from "../client";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { apps } from "../schema/apps";
import { appTools, type ToolReviewPendingDefinition } from "../schema/tools";
import { auditDeliveryOutbox, auditEvents } from "../schema/audit-events";
import { decisionEdges } from "../schema/decision-graph";
import {
	tediApprovalRequests,
	type NewTediApprovalRequest,
} from "../schema/approvals";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	type CreateApprovalRequestParams,
	createApprovalRequest,
	createApprovalRequestWithAudit,
} from "./approvals/create";
import {
	resolveApprovalRequest,
	resolveKernelPolicyApproval,
} from "./approvals/resolve";
import { expireStaleApprovals } from "./approvals/expire";
import { withAuditDelivery } from "./audit-delivery-context";
import {
	findHomeMachineWriteGrant,
	getApprovalRequestsByIds,
	getApprovalRequestById,
	listApprovalRequests,
} from "@tedix/db/queries/approval-reads";
import {
	consumeOwnerToolApproval,
	consumeHomeToolApprovalCall,
} from "@tedix/db/queries/owner-tool-approvals/consumption";
import {
	claimOwnerToolApprovalExecution,
	queueOwnerToolApprovalExecution,
	recordOwnerToolApprovalExecution,
	reclaimOwnerToolApprovalExecution,
	continueOwnerToolApprovalExecution,
	dismissOwnerToolApprovalExecution,
} from "@tedix/db/queries/owner-tool-approvals/execution";
import {
	findPendingAgentToolApproval,
	findPendingOwnerToolApproval,
} from "@tedix/db/queries/owner-tool-approvals/lookup";
import { rebindPendingAgentToolApproval } from "@tedix/db/queries/owner-tool-approvals/pending";
import {
	failConsumedStaleOwnerToolRuns,
	requeueStaleContinuableOwnerToolApprovals,
	listDueOwnerToolApprovals,
} from "@tedix/db/queries/owner-tool-approvals/sweeps";
import {
	createProvisionalOutcome,
	listProvisionalOutcomes,
	promoteProvisionalOutcome,
	rollbackProvisionalOutcome,
	ensureProvisionalPromotionApprovalRequest,
} from "@tedix/db/queries/provisional-outcomes";
import {
	reconcileToolReviewApproval,
	resolveToolCatalogApprovalRequest,
} from "@tedix/db/queries/tool-review-approvals";

const now = "2026-11-27T12:00:00.000Z";
const old = "2026-11-27T10:00:00.000Z";
const later = "2026-11-27T12:10:00.000Z";
const future = "2099-11-28T12:00:00.000Z";
type Request = NewTediApprovalRequest & CreateApprovalRequestParams;

for (const store of ["d1", "postgres"] as const) {
	describe(`approval queries ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		const request = (
			id: string,
			overrides: Partial<Request> = {},
		): Request => ({
			id,
			orgId: "org",
			tediId: "tedi",
			actionType: "custom",
			description: id,
			createdAt: old,
			expiresAt: future,
			payload: { nested: { count: 2 }, enabled: false },
			...overrides,
		});
		const toolCall = (
			id: string,
			payload: Request["payload"] = {},
			overrides: Partial<Request> = {},
		) =>
			request(id, {
				status: "approved",
				actionType: "mcp.tool_call",
				payload: { kind: "mcp_tool_call", fingerprint: id, ...payload },
				...overrides,
			});
		const requests = () => coreTable(db, tediApprovalRequests);
		const insert = async (...rows: Request[]) => {
			for (const row of rows) await db.insert(requests()).values(row);
		};
		const setPayload = (id: string, payload: Request["payload"]) =>
			db.update(requests()).set({ payload }).where(eq(requests().id, id));
		const resolutionEdges = (id: string) => {
			const edges = coreTable(db, decisionEdges);
			return db
				.select()
				.from(edges)
				.where(
					and(eq(edges.toId, id), eq(edges.source, "approval_resolution")),
				);
		};
		const requestedAudit = (resourceId: string) => ({
			organizationId: "org",
			actorId: "person",
			actorType: "user" as const,
			action: "approval.requested",
			resourceType: "approval_request",
			resourceId,
		});
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
				close = () => sqlite.close();
				sqlite.exec(
					"CREATE TRIGGER reject_audit BEFORE INSERT ON audit_events WHEN NEW.resource_id='audit-rollback' BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;",
				);
				sqlite.exec(
					"CREATE TRIGGER reject_policy_audit BEFORE INSERT ON audit_delivery_outbox WHEN NEW.resource_id='policy-audit-rollback' BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;",
				);
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
				await fixture.engine.exec(
					"CREATE FUNCTION reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.resource_id IN ('audit-rollback', 'policy-audit-rollback') THEN RAISE EXCEPTION 'fixture audit failure'; END IF; RETURN NEW; END; $$; CREATE TRIGGER reject_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_audit();",
				);
			}
			for (const orgId of ["org", "other"]) {
				await db
					.insert(coreTable(db, organizations))
					.values({ id: orgId, name: orgId, slug: orgId });
				await db.insert(coreTable(db, tedis)).values({
					id: orgId === "org" ? "tedi" : "other-tedi",
					organizationId: orgId,
					name: orgId,
					slug: orgId,
					scope: "organization",
				});
			}
			for (let index = 0; index < 121; index++)
				await insert(request(`id-${index}`));
			await insert(
				request("foreign", { orgId: "other", tediId: "other-tedi" }),
			);
		}, 30000);
		afterAll(() => close?.());

		it("looks up a bounded ID set without leaking tenants or internal columns and decodes JSON", async () => {
			const ids = Array.from({ length: 121 }, (_, index) => `id-${index}`);
			const rows = await getApprovalRequestsByIds(db, {
				orgId: "org",
				ids: [...ids, ids[0]!, "foreign", "missing"],
			});
			expect(rows.map((row) => row.id).sort()).toEqual(ids.sort());
			expect(rows[0]!.payload).toEqual(request("id").payload);
			const internal =
				"sequence workItemId executionStatus executionDismissedAt consumedAt delegatedOwnerId";
			for (const key of internal.split(" "))
				expect(rows[0]).not.toHaveProperty(key);
		});

		it("selects due queued and stale running calls, excludes spent/dismissed calls, and preserves null-first ordering", async () => {
			const queued = { status: "queued", startedAt: old, nextAttemptAt: old };
			const running = (startedAt: string) => ({
				execution: { status: "running", startedAt },
			});
			await insert(
				toolCall("due", { execution: queued }),
				toolCall("stale", running(old)),
				toolCall("recent", running(now)),
				toolCall("later", { execution: { ...queued, nextAttemptAt: future } }),
				toolCall("consumed", { consumedAt: old, execution: queued }),
				toolCall("dismissed", { execution: { ...queued, dismissedAt: old } }),
				toolCall("pending", { execution: queued }, { status: "pending" }),
				toolCall("action", { execution: queued }, { actionType: "custom" }),
				toolCall("wrong-kind", { kind: "other", execution: queued }),
			);
			const rows = await listDueOwnerToolApprovals(db, now);
			expect(rows.map((row) => row.id)).toEqual(["stale", "due"]);
			expect(rows[0]!.payload.execution).toEqual(running(old).execution);
		});

		it("resolves a machine grant once with approver edits, decision edges and JSON arguments", async () => {
			const call = { machine: "Studio", input: { command: "pwd" } };
			await createApprovalRequest(
				db,
				request("machine-grant", {
					actionType: HOME_MACHINE_WRITE_ACTION,
					payload: { call, grantKey: "test-grant" },
				}),
			);
			expect(
				await resolveApprovalRequest(db, "machine-grant", {
					status: "approved",
					resolvedBy: "user:owner",
					machineWriteScope: "grant",
					payload: { call, grantKey: "test-grant", edited: true },
				}),
			).toMatchObject({ status: "approved" });
			const reject = { status: "rejected", resolvedBy: "other" } as const;
			expect(
				await resolveApprovalRequest(db, "machine-grant", reject),
			).toBeUndefined();
			expect(await resolutionEdges("machine-grant")).toHaveLength(2);
			expect(
				await findHomeMachineWriteGrant(db, {
					orgId: "org",
					tediId: "tedi",
					ownerId: "owner",
					grantKey: "test-grant",
					now,
				}),
			).toMatchObject({
				id: "machine-grant",
				payload: {
					call,
					edited: true,
					approvalScope: "grant",
					approvalPolicyRevision: 0,
				},
			});
		});

		it("keeps delegated decisions, audit receipts and decision edges atomic and rolls back audit failures", async () => {
			await createApprovalRequestWithAudit(
				db,
				request("delegated"),
				requestedAudit("delegated"),
			);
			const params = {
				status: "approved" as const,
				resolvedBy: "agent",
				delegatedApproval: {
					ownerId: "person",
					actorType: "external_agent" as const,
					actorId: "agent",
					actorName: "Agent",
					reason: "Review completed",
				},
			};
			expect(
				await resolveApprovalRequest(db, "delegated", params),
			).toMatchObject({
				payload: { delegatedApproval: params.delegatedApproval },
			});
			expect(
				await resolveApprovalRequest(db, "delegated", params),
			).toBeUndefined();
			const audit = coreTable(db, auditEvents);
			const rows = (
				await db.select().from(audit).where(eq(audit.resourceId, "delegated"))
			).filter((row) => row.action === "approval_request.delegated_decision");
			expect(rows).toHaveLength(1);
			expect(rows[0]!.metadata).toMatchObject({
				receipt: params.delegatedApproval,
			});
			expect(rows[0]!.timestamp).toBeInstanceOf(Date);
			await expect(
				createApprovalRequestWithAudit(
					db,
					request("audit-rollback"),
					requestedAudit("audit-rollback"),
				),
			).rejects.toThrow();
			expect(
				await getApprovalRequestById(db, "audit-rollback"),
			).toBeUndefined();
			await createApprovalRequest(db, request("audit-rollback"));
			await expect(
				resolveApprovalRequest(db, "audit-rollback", params),
			).rejects.toThrow();
			expect(await getApprovalRequestById(db, "audit-rollback")).toMatchObject({
				status: "pending",
			});
			expect(await resolutionEdges("audit-rollback")).toEqual([]);
		});

		it("records a kernel policy audit only for the winning tenant-scoped resolution", async () => {
			const resolve = (id: string, organizationId = "org") => {
				const apply = () =>
					resolveKernelPolicyApproval(db, {
						id,
						organizationId,
						resolution: "Trusted tool",
						metadata: { resolverProvenance: "policy", homeRunId: "run" },
					});
				return store === "d1" ? withAuditDelivery({}, apply) : apply();
			};
			const audit =
				store === "d1" ? auditDeliveryOutbox : coreTable(db, auditEvents);
			const audits = (id: string) =>
				db.select().from(audit).where(eq(audit.resourceId, id));
			await insert(request("policy-audit-rollback"), request("policy-audit"));

			await expect(resolve("policy-audit-rollback")).rejects.toThrow();
			expect(
				await getApprovalRequestById(db, "policy-audit-rollback"),
			).toMatchObject({ status: "pending", resolvedBy: null });
			expect(await audits("policy-audit-rollback")).toEqual([]);
			expect(await resolutionEdges("policy-audit-rollback")).toEqual([]);

			expect(await resolve("policy-audit", "other")).toBeUndefined();
			expect(await getApprovalRequestById(db, "policy-audit")).toMatchObject({
				status: "pending",
			});
			expect(await audits("policy-audit")).toEqual([]);

			expect(await resolve("policy-audit")).toMatchObject({
				status: "approved",
				resolvedBy: "policy",
			});
			expect(await resolve("policy-audit")).toBeUndefined();
			expect(await audits("policy-audit")).toEqual([
				expect.objectContaining({
					organizationId: "org",
					actorId: "policy",
					action: "approval.approved",
					metadata: {
						resolverProvenance: "policy",
						homeRunId: "run",
						actionType: "custom",
						tediId: "tedi",
					},
				}),
			]);
			expect(await resolutionEdges("policy-audit")).toHaveLength(2);
		});

		it("finds an agent's open card for a tool on its Work and moves it to a later Attempt", async () => {
			const payload = {
				workItemId: "work-1",
				requestingAgent: { principalId: "agent-1" },
				appSlug: "cms",
				toolId: "publish",
				args: { page: "home" },
				requestingAttemptId: "attempt-1",
				requestingWorkVersion: 4,
			};
			await createApprovalRequest(db, toolCall("agent-call", payload));
			const find = {
				organizationId: "org",
				workItemId: "work-1",
				principalId: "agent-1",
				appSlug: "cms",
				toolId: "publish",
				now,
			};
			expect((await findPendingAgentToolApproval(db, find))?.id).toBe(
				"agent-call",
			);
			for (const miss of [
				{ principalId: "agent-2" },
				{ toolId: "delete" },
				{ workItemId: "work-2" },
				{ organizationId: "other" },
			])
				expect(
					await findPendingAgentToolApproval(db, { ...find, ...miss }),
				).toBeUndefined();
			const moved = {
				fingerprint: "agent-call-2",
				requestingAttemptId: "attempt-2",
				requestingWorkVersion: 5,
				requestingWorkScopeDigest: "scope",
			};
			const rebind = {
				...moved,
				id: "agent-call",
				organizationId: "org",
				fromFingerprint: "agent-call",
			};
			expect(await rebindPendingAgentToolApproval(db, rebind)).toBe(true);
			// A concurrent retry that read the old fingerprint changes nothing.
			expect(await rebindPendingAgentToolApproval(db, rebind)).toBe(false);
			expect((await getApprovalRequestById(db, "agent-call"))?.payload).toEqual(
				{ kind: "mcp_tool_call", ...payload, ...moved },
			);
			await resolveApprovalRequest(db, "agent-call", {
				status: "rejected",
				resolvedBy: "person",
			});
			expect(await findPendingAgentToolApproval(db, find)).toBeUndefined();
			expect(
				await rebindPendingAgentToolApproval(db, {
					...rebind,
					fromFingerprint: "agent-call-2",
				}),
			).toBe(false);
		});

		it("fences tool claims, retries, continuations and stale receipts to their owning run", async () => {
			await createApprovalRequest(db, toolCall("run"));
			const input = { id: "run", organizationId: "org", now };
			const run = <P, R>(
				query: (db: DbClient, params: P) => R,
				params: Partial<P> = {},
			) => query(db, { ...input, ...params } as P);
			expect(
				await run(findPendingOwnerToolApproval, { fingerprint: "run" }),
			).toEqual({ id: "run" });
			await resolveApprovalRequest(db, "run", {
				status: "approved",
				resolvedBy: "person",
			});
			const claim = claimOwnerToolApprovalExecution;
			expect(await run(claim, { organizationId: "other" })).toBe(false);
			expect(await run(claim)).toBe(true);
			expect(await run(claim)).toBe(false);
			const consume = consumeOwnerToolApproval;
			const record = recordOwnerToolApprovalExecution;
			const reclaim = reclaimOwnerToolApprovalExecution;
			expect(await run(consume, { fingerprint: "wrong" })).toBe(false);
			expect(await run(consume, { fingerprint: "run" })).toBe(true);
			const failed = { status: "failed", startedAt: now } as const;
			expect(
				await run(record, { execution: { ...failed, retryable: true } }),
			).toMatchObject({ retryable: false });
			// A trusted pre-dispatch credential failure is the only way to release this receipt.
			await setPayload("run", {
				...toolCall("run").payload,
				consumedAt: now,
				execution: { status: "running", startedAt: now },
			});
			expect(
				await run(record, {
					credentialFailureBeforeDispatch: true,
					execution: failed,
				}),
			).toMatchObject({ retryable: true });
			const retry = { retriedBy: "person", staleBefore: now };
			expect(await run(reclaim, { ...retry, now: later, attempt: 2 })).toBe(
				true,
			);
			expect(
				await run(record, {
					execution: { status: "executed", startedAt: now },
				}),
			).toBeNull();
			expect(await run(consume, { now: later, fingerprint: "run" })).toBe(true);
			expect(
				await run(continueOwnerToolApprovalExecution, {
					now: later,
					startedAt: later,
					args: { limit: 1 },
					continuation: { cursor: 2 },
					execution: {
						status: "queued",
						startedAt: later,
						nextAttemptAt: later,
					},
				}),
			).toBe(true);
			const dismiss = { dismissedBy: "person", staleBefore: now };
			expect(await run(dismissOwnerToolApprovalExecution, dismiss)).toBe(true);
			expect(
				await run(reclaim, { ...retry, staleBefore: later, attempt: 3 }),
			).toBe(false);
		});

		it("queues and recovers continuable runs without replaying a consumed ordinary call", async () => {
			for (const id of ["purge", "ordinary"]) {
				const target = { transport: "rpc", endpoint: "purge" };
				await insert(toolCall(id, { target, args: { dryRun: false } }));
				const queue = { id, organizationId: "org", now: old };
				expect(await queueOwnerToolApprovalExecution(db, queue)).toBe(true);
				await setPayload(id, {
					kind: "mcp_tool_call",
					consumedAt: old,
					target: { ...target, endpoint: id === "purge" ? "purge" : "other" },
					args: { dryRun: false },
					execution: { status: "running", startedAt: old },
				});
			}
			expect(
				await requeueStaleContinuableOwnerToolApprovals(db, {
					now,
					staleBefore: now,
					endpoints: ["purge"],
				}),
			).toBe(1);
			expect(await getApprovalRequestById(db, "purge")).toMatchObject({
				payload: { transientRetries: 0, execution: { status: "queued" } },
			});
			expect(
				await failConsumedStaleOwnerToolRuns(db, { now, staleBefore: now }),
			).toHaveLength(1);
			expect(await getApprovalRequestById(db, "ordinary")).toMatchObject({
				payload: {
					consumedAt: old,
					execution: { status: "failed", startedAt: old, retryable: false },
				},
			});
		});

		it("preserves Home fallback receipts and enforces personal approval visibility", async () => {
			await insert(
				request("home", { status: "approved", actionType: "home.tool_write" }),
			);
			const slot = `user_${"a".repeat(64)}`;
			const consume = (at: string, slotKey = slot) =>
				consumeHomeToolApprovalCall(db, {
					id: "home",
					organizationId: "org",
					now: at,
					slot: slotKey,
				});
			const tenantSlot = slot.replace("user_", "tenant_");
			expect(await consume(now)).toBe(true);
			expect(await consume(future, tenantSlot)).toBe(false);
			expect(await consume("2026-11-27T13:00:00.000Z", tenantSlot)).toBe(true);
			expect(
				(await getApprovalRequestById(db, "home"))?.payload.consumedCalls,
			).toMatchObject({ [slot]: now });
			await createApprovalRequest(
				db,
				request("private", { payload: { approverUserId: "person" } }),
			);
			const visible = async (viewerUserId: string) =>
				(
					await listApprovalRequests(db, {
						orgId: "org",
						viewerUserId,
						status: "pending",
						actionType: "custom",
						limit: 200,
					})
				).data.map((row) => row.id);
			expect(await visible("other")).not.toContain("private");
			expect(await visible("person")).toContain("private");
		});

		it("reuses only exact review identities and fences provisional transitions and expiry", async () => {
			await createProvisionalOutcome(db, {
				id: "draft",
				orgId: "org",
				tediId: "tedi",
				kind: "draft",
				title: "Draft",
				payload: { count: 1 },
				createdAt: old,
			});
			expect(await listProvisionalOutcomes(db, { orgId: "other" })).toEqual([]);
			const ensure = async (provisionalOutcomeHash = "hash") =>
				(
					await ensureProvisionalPromotionApprovalRequest(db, {
						id: "promotion",
						provisionalOutcomeId: "draft",
						provisionalOutcomeHash,
						orgId: "org",
						tediId: "tedi",
						description: "Promote",
						createdAt: old,
						expiresAt: future,
						workflowId: "workflow",
					})
				).created;
			expect(await ensure()).toBe(true);
			expect(await ensure()).toBe(false);
			await expect(ensure("other")).rejects.toThrow();
			const transition = {
				id: "draft",
				orgId: "org",
				actorId: "person",
				at: now,
				approvalRequestId: "promotion",
			};
			expect(
				await promoteProvisionalOutcome(db, { ...transition, orgId: "other" }),
			).toBeUndefined();
			expect(await promoteProvisionalOutcome(db, transition)).toMatchObject({
				payload: { count: 1 },
				state: "promoted",
			});
			const withdrawn = { ...transition, reason: "Withdrawn" };
			expect(await rollbackProvisionalOutcome(db, withdrawn)).toMatchObject({
				state: "rolled_back",
			});
			await insert(request("expired", { expiresAt: old }));
			const expire = (organizationId: string) =>
				expireStaleApprovals(db, { organizationId, dueIds: ["expired"] });
			expect(await expire("other")).toBe(0);
			expect(await expire("org")).toBe(1);
		});

		it("re-batches exact catalog snapshots and activates held JSON definitions only when hashes match", async () => {
			const tools = coreTable(db, appTools);
			await db
				.insert(coreTable(db, apps))
				.values({ id: "app", organizationId: "org", name: "App", slug: "app" });
			const inputSchema = {
				type: "object" as const,
				properties: { query: { type: "string" } },
			};
			const held: ToolReviewPendingDefinition = {
				toolTypeId: "mcp",
				title: "Read",
				description: "Changed",
				inputSchema,
				config: { transport: "mcp" },
				schemaSourceHash: "new",
				writeCapability: "read",
				annotations: { readOnlyHint: true },
				outputSchema: null,
				icons: null,
				executionTaskSupport: null,
				meta: null,
				schemaDialect: "json-schema-2020-12",
				schemaSource: "mcp",
				schemaSourceRef: null,
				schemaSyncedAt: now,
			};
			await db.insert(tools).values({
				...held,
				id: "tool",
				appId: "app",
				toolId: "read_records",
				description: "Old",
				inputSchema: { type: "object", properties: {} },
				config: {},
				schemaSourceHash: "old",
				writeCapability: null,
				annotations: null,
				reviewState: "pending",
				reviewDiff: {
					source: "upstream_mcp",
					before: null,
					after: {
						description: "Changed",
						inputSchema,
						outputSchema: null,
						schemaSourceHash: "new",
					},
				},
				reviewPending: held,
			});
			const hold = (reviewPending: ToolReviewPendingDefinition) =>
				db.update(tools).set({ reviewPending }).where(eq(tools.id, "tool"));
			const resolve = (id: string) =>
				resolveToolCatalogApprovalRequest(db, id, {
					status: "approved",
					resolvedBy: "person",
				});
			const reconcile = () =>
				reconcileToolReviewApproval(db, {
					organizationId: "org",
					appId: "app",
					appName: "App",
					tediId: "tedi",
					createdAt: old,
					expiresAt: future,
				});
			const [stale] = await reconcile();
			expect(stale?.payload).toMatchObject({
				expectedCount: 1,
				changes: [{ rowId: "tool", schemaSourceHash: "new" }],
			});
			await hold({ ...held, schemaSourceHash: "changed" });
			expect(await resolve(stale!.id)).toBeUndefined();
			await hold(held);
			const [current] = await reconcile();
			expect(await getApprovalRequestById(db, stale!.id)).toMatchObject({
				status: "cancelled",
				payload: { supersededBy: current!.id },
			});
			expect(await resolve(current!.id)).toMatchObject({ status: "approved" });
			expect(
				await db.select().from(tools).where(eq(tools.id, "tool")),
			).toMatchObject([{ ...held, reviewState: "live", reviewPending: null }]);
		});
	});
}
