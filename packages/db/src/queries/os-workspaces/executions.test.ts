import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { batchNonEmpty } from "../../utils/batch";
import { osGadgetExecutions } from "../../schema/os-gadget-executions";
import type { NewOsGadgetExecutionRow } from "../../schema/os-gadget-executions";
import { osWorkspaceEvents } from "../../schema/os-collaborators";
import { createD1Facade } from "../../test/d1-facade";
import { tableDdl } from "../../test/schema-ddl";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	cutOverOsGadgetExecutionOutput,
	listOsGadgetExecutionBodiesToOffload,
	offloadOsGadgetExecutionBody,
} from "./execution-bodies";
import {
	listOsAppClientErrorRevisions,
	recordOsAppClientErrorReceipt,
} from "./execution-client-errors";
import {
	claimApprovedOsGadgetExecution,
	failClaimedOsGadgetExecution,
	recordOsGadgetDispatch,
	settleAwaitingApprovalOsGadgetExecution,
	settleOsGadgetExecutionFromRun,
} from "./execution-dispatch";
import {
	createOsGadgetExecution,
	getOsGadgetExecution,
	getOsGadgetExecutionByRunId,
	listOsGadgetExecutions,
	settleOsAppCallExecution,
} from "./executions";

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

const workspaceColumns =
	"os_workspaces (id, organization_id, status, visibility, name, created_by_kind, created_by_id)";

async function fixture(store: "d1" | "postgres") {
	if (store === "postgres") {
		const { db, engine, close } = await createMigratedPostgres();
		closers.push(close);
		await engine.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1'),('org-2','Other','org-2')",
		);
		return { db, exec: async (sql: string) => void (await engine.exec(sql)) };
	}
	const sqlite = new DatabaseSync(":memory:");
	closers.push(() => sqlite.close());
	sqlite.exec(`CREATE TABLE organizations(id TEXT PRIMARY KEY);
	INSERT INTO organizations VALUES ('org-1'),('org-2');
	CREATE TABLE os_workspaces(id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, status TEXT NOT NULL, visibility TEXT NOT NULL, name TEXT NOT NULL, created_by_kind TEXT NOT NULL, created_by_id TEXT NOT NULL)`);
	for (const ddl of tableDdl(osGadgetExecutions)) sqlite.exec(ddl);
	// tableDdl omits SQL defaults; the hint write relies on created_at's.
	sqlite.exec(
		"CREATE TABLE os_workspace_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, organization_id TEXT, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
	);
	return {
		db: createDbQueryClient(createD1Facade(sqlite, { maxBoundParams: 100 })),
		exec: async (sql: string) => sqlite.exec(sql),
	};
}

function executionParams(
	id: string,
	overrides: Partial<Parameters<typeof createOsGadgetExecution>[1]> = {},
) {
	return {
		id,
		organizationId: "org-1",
		workspaceId: "ws-1",
		gadgetId: "gd-1",
		revisionId: "rev-1",
		revision: 1,
		status: "running" as const,
		grantedCapabilities: '["email:read"]',
		policyDecision: '{"allowed":true,"reasons":[]}',
		input: '{"query":"inbox"}',
		createdByKind: "external_agent" as const,
		createdById: "agent-1",
		createdAt: "2026-08-13T16:00:00.000Z",
		...overrides,
	};
}

const create = (
	db: DbQueryClient,
	id: string,
	overrides: Parameters<typeof executionParams>[1] = {},
) => createOsGadgetExecution(db, executionParams(id, overrides));

const listIds = async (
	db: DbQueryClient,
	options?: Parameters<typeof listOsGadgetExecutions>[2],
	organizationId = "org-1",
) =>
	(
		await listOsGadgetExecutions(
			db,
			{ organizationId, gadgetId: "gd-1" },
			options,
		)
	).map((row) => row.id);

const claim = (
	db: DbQueryClient,
	executionId: string,
	billingReservationId: string | null = null,
) =>
	claimApprovedOsGadgetExecution(db, {
		organizationId: "org-1",
		executionId,
		runId: executionId,
		billingReservationId,
		policyDecision: '{"allowed":true,"reasons":[]}',
		resourceAccessEnvelope: '{"version":1,"sources":[]}',
	});

for (const store of ["d1", "postgres"] as const) {
	describe(`os gadget executions: ${store}`, () => {
		it("filters traces by call before limiting and keeps tenant and gadget scope", async () => {
			const { db } = await fixture(store);
			for (const [id, overrides] of [
				["trace", {}],
				["foreign", { organizationId: "org-2" }],
				["sibling", { gadgetId: "gd-2" }],
				["other-call", { output: '{"callId":"other"}' }],
				["app-result", { createdById: "agent-1" }],
			] as const)
				await create(db, id, {
					output: '{"callId":"call-1","events":[]}',
					createdByKind: "service",
					createdById: "workspace-app-host",
					...overrides,
				});
			expect(await listIds(db, { callId: "call-1", limit: 1 })).toEqual([
				"trace",
			]);
			expect(await listIds(db, { includeTraces: false })).toEqual([
				"app-result",
			]);
			for (const [id, events, createdAt] of [
				["earlier", [{ sequence: 1 }], undefined],
				["later", [{ sequence: 2 }], undefined],
				["live", [{ live: true, sequence: 999 }], "2026-08-13T16:02:00.000Z"],
				["missing-sequence", [], "2026-08-13T16:02:00.000Z"],
			] as const)
				await create(db, id, {
					createdById: "workspace-app-host",
					output: JSON.stringify({ callId: "call-2", events }),
					...(createdAt ? { createdAt } : {}),
				});
			expect(await listIds(db, { callId: "call-2", limit: 1 })).toEqual([
				"later",
			]);
		});

		it("settles direct app calls once without crossing tenants or skill runs", async () => {
			const { db } = await fixture(store);
			await create(db, "app");
			await create(db, "skill", { runId: "run-1" });
			const settle = (
				organizationId: string,
				executionId: string,
				status: "completed" | "failed" = "completed",
			) =>
				settleOsAppCallExecution(db, {
					organizationId,
					executionId,
					status,
					output: '{"saved":true}',
				});
			expect(await settle("org-2", "app")).toBeUndefined();
			expect(await settle("org-1", "skill")).toBeUndefined();
			expect(await settle("org-1", "app")).toMatchObject({
				status: "completed",
				output: '{"saved":true}',
				completedAt: expect.any(String),
			});
			expect(await settle("org-1", "app", "failed")).toBeUndefined();
		});

		it("resolves immutable derived-access context by tenant-scoped run id", async () => {
			const { db } = await fixture(store);
			const resourceAccessEnvelope = JSON.stringify({
				version: 1,
				sources: [],
			});
			const access = { runId: "run-access", resourceAccessEnvelope };
			await create(db, "ex-access", access);
			const byRun = (organizationId: string, tediId?: string) =>
				getOsGadgetExecutionByRunId(db, {
					organizationId,
					runId: "run-access",
					...(tediId ? { tediId } : {}),
				});
			expect(await byRun("org-1")).toMatchObject({
				id: "ex-access",
				resourceAccessEnvelope,
			});
			expect(await byRun("org-2")).toBeUndefined();
			await create(db, "ex-access-duplicate", access);
			expect(await byRun("org-1", "tedi-1")).toBeUndefined();
		});

		it("records receipts and lists them per gadget, newest first, org-scoped", async () => {
			const { db } = await fixture(store);
			await create(db, "ex-1");
			await create(db, "ex-2", {
				status: "denied",
				policyDecision: '{"allowed":false,"reasons":["gadget archived"]}',
				createdAt: "2026-08-13T16:01:00.000Z",
			});
			expect(await listIds(db)).toEqual(["ex-2", "ex-1"]);
			expect(await listIds(db, { status: "denied" })).toEqual(["ex-2"]);
			expect(await listIds(db, undefined, "org-2")).toEqual([]);
			expect(
				await getOsGadgetExecution(db, {
					organizationId: "org-2",
					executionId: "ex-1",
				}),
			).toBeUndefined();
		});

		it("claims a parked receipt before dispatch and records runtime lineage exactly once", async () => {
			const { db } = await fixture(store);
			await create(db, "ex-parked", {
				status: "awaiting_approval",
				tediId: "tedi-1",
				approvalRequestId: "appr-1",
			});
			expect(await claim(db, "ex-parked", "resv-9")).toMatchObject({
				status: "queued",
				runId: "ex-parked",
				workflowInstanceId: null,
				billingReservationId: "resv-9",
				approvalRequestId: "appr-1",
			});
			// The awaiting_approval CAS admits exactly one claim.
			expect(await claim(db, "ex-parked")).toBeUndefined();
			const dispatch = (
				status: "running" | "failed",
				workflowInstanceId: string,
				executionEpoch: number,
			) =>
				recordOsGadgetDispatch(db, {
					organizationId: "org-1",
					executionId: "ex-parked",
					runId: "ex-parked",
					status,
					workflowInstanceId,
					executionEpoch,
				});
			expect(await dispatch("running", "wf-9", 1)).toMatchObject({
				status: "running",
				workflowInstanceId: "wf-9",
				executionEpoch: 1,
			});
			expect(await dispatch("failed", "wf-late", 0)).toBeUndefined();
		});

		it("terminalizes rejected approvals and failed claims immutably", async () => {
			const { db } = await fixture(store);
			await create(db, "ex-rejected", {
				status: "awaiting_approval",
				approvalRequestId: "appr-rejected",
			});
			const reject = (status: "denied" | "canceled", error: string) =>
				settleAwaitingApprovalOsGadgetExecution(db, {
					organizationId: "org-1",
					executionId: "ex-rejected",
					status,
					error,
					policyDecision: JSON.stringify({ allowed: false, reasons: [error] }),
				});
			expect(await reject("denied", "approval_rejected")).toMatchObject({
				status: "denied",
				error: "approval_rejected",
				completedAt: expect.any(String),
			});
			expect(await reject("canceled", "late expiry")).toBeUndefined();

			await create(db, "ex-failed", {
				status: "awaiting_approval",
				approvalRequestId: "appr-failed",
			});
			await claim(db, "ex-failed", "resv-failed");
			const fail = (error: string) =>
				failClaimedOsGadgetExecution(db, {
					organizationId: "org-1",
					executionId: "ex-failed",
					runId: "ex-failed",
					error,
				});
			expect(await fail("runtime unavailable")).toMatchObject({
				status: "failed",
				error: "runtime unavailable",
				completedAt: expect.any(String),
			});
			expect(await fail("duplicate")).toBeUndefined();
		});

		it("settles run-linked receipts from run evidence, once, with lifecycle sync", async () => {
			const { db } = await fixture(store);
			await create(db, "ex-run", {
				status: "queued",
				runId: "run-1",
				tediId: "tedi-1",
			});
			const settle = (
				params: Omit<
					Parameters<typeof settleOsGadgetExecutionFromRun>[1],
					"organizationId" | "runId"
				>,
				runId = "run-1",
			) =>
				settleOsGadgetExecutionFromRun(db, {
					organizationId: "org-1",
					runId,
					...params,
				});
			// Lifecycle sync does not settle.
			const synced = await settle({ status: "running" });
			expect(synced).toHaveLength(1);
			expect(synced[0]).toMatchObject({ status: "running", completedAt: null });
			const evidence = {
				output: '{"result":7}',
				costs: '{"usd":0.02}',
				evidenceRefs: '["skill://runs/run-1"]',
				traceBundleId: "trace-1",
				executionEpoch: 1,
			};
			const settled = await settle({ status: "completed", ...evidence });
			expect(settled).toHaveLength(1);
			expect(settled[0]).toMatchObject({
				status: "completed",
				...evidence,
				completedAt: expect.any(String),
			});
			// Terminal receipts are immutable audit evidence.
			expect(
				await settle({ status: "failed", error: "late duplicate" }),
			).toHaveLength(0);
			// A run id that pins no receipt settles nothing.
			expect(await settle({ status: "completed" }, "run-unknown")).toHaveLength(
				0,
			);
		});

		it("settles a large receipt set with one deduplicated hint write", async () => {
			const { db, exec } = await fixture(store);
			await exec(
				`INSERT INTO ${workspaceColumns} VALUES ${Array.from(
					{ length: 120 },
					(_, index) =>
						`('workspace-${index}', 'org-1', 'active', 'org', 'Workspace ${index}', 'user', 'u-1')`,
				).join(",")}`,
			);
			await db.batch(
				batchNonEmpty(
					Array.from({ length: 150 }, (_, index) =>
						db.insert(coreTable(db, osGadgetExecutions)).values(
							executionParams(`bulk-${index}`, {
								runId: "bulk-run",
								workspaceId: `workspace-${index % 120}`,
							}),
						),
					),
				),
			);
			const insert = vi.spyOn(db, "insert");
			const settled = await settleOsGadgetExecutionFromRun(db, {
				organizationId: "org-1",
				runId: "bulk-run",
				status: "completed",
			});
			expect(settled).toHaveLength(150);
			expect(insert).toHaveBeenCalledTimes(1);
			insert.mockRestore();
			const hints = await db.select().from(coreTable(db, osWorkspaceEvents));
			expect(hints).toHaveLength(120);
			expect(new Set(hints.map((row) => row.workspaceId)).size).toBe(120);
			expect(hints.every((row) => row.organizationId === "org-1")).toBe(true);
		});
	});

	async function completedRow(
		db: DbQueryClient,
		id: string,
		output: string,
		overrides: Parameters<typeof executionParams>[1] = {},
	) {
		const completedAt = "2026-08-13T16:01:00.000Z";
		const row = await create(db, id, {
			status: "completed",
			output,
			completedAt,
			...overrides,
		});
		const scope = { organizationId: row.organizationId, executionId: row.id };
		return { snapshot: { ...row, output, completedAt }, scope };
	}

	it(`publishes before clearing and refuses stale versions: ${store}`, async () => {
		const { db } = await fixture(store);
		const payload = '{"before":true}';
		const { snapshot, scope } = await completedRow(db, "settled", payload);
		const digest = "a".repeat(64);
		const cutOver = (mode: "clear" | "publish", row = snapshot, sha = digest) =>
			cutOverOsGadgetExecutionOutput(db, row, sha, mode);
		expect(await cutOver("clear")).toBe(false);
		expect(await cutOver("publish")).toBe(true);
		expect(await getOsGadgetExecution(db, scope)).toMatchObject({
			output: payload,
			workspaceOutputSha256: digest,
		});
		expect(
			await cutOver("clear", { ...snapshot, output: '{"stale":true}' }),
		).toBe(false);
		expect(await cutOver("clear", snapshot, "b".repeat(64))).toBe(false);
		expect(await cutOver("clear")).toBe(true);
		expect(await getOsGadgetExecution(db, scope)).toMatchObject({
			output: null,
			workspaceOutputSha256: digest,
		});
	});

	it(`archives detached output only while the workspace remains detached: ${store}`, async () => {
		const { exec, db } = await fixture(store);
		await exec(
			`INSERT INTO ${workspaceColumns} VALUES ('ws-1', 'org-1', 'archived', 'private', 'Workspace', 'user', 'u-1')`,
		);
		const output = '{"private":true}';
		const { snapshot, scope } = await completedRow(db, "detached", output, {
			runtimeEnvironment: "production",
		});
		const digest = "a".repeat(64);
		const archive = (row = snapshot) =>
			cutOverOsGadgetExecutionOutput(db, row, digest, "archiveDetached");
		await exec("UPDATE os_workspaces SET status = 'active' WHERE id = 'ws-1'");
		expect(await archive()).toBe(false);
		expect(await getOsGadgetExecution(db, scope)).toMatchObject({
			output,
			workspaceOutputSha256: null,
		});
		await exec("DELETE FROM os_workspaces WHERE id = 'ws-1'");
		expect(await archive({ ...snapshot, output: '{"stale":true}' })).toBe(
			false,
		);
		expect(await archive()).toBe(true);
		expect(await getOsGadgetExecution(db, scope)).toMatchObject({
			output: null,
			workspaceOutputSha256: digest,
		});
	});

	it(`offloads unchanged old terminal bodies and preserves trace order: ${store}`, async () => {
		const { db, exec } = await fixture(store);
		const old = { status: "completed", completedAt: "2026-08-14" } as const;
		const first = await create(db, "trace-old", {
			...old,
			createdById: "workspace-app-host",
			output: JSON.stringify({
				callId: "call-1",
				events: [{ live: false, sequence: 2, payload: "large body" }],
			}),
		});
		const racing = await create(db, "changed", { ...old, output: '"before"' });
		await create(db, "active");
		await create(db, "recent", { ...old, completedAt: "2026-11-23" });
		await create(db, "denied-no-completion", { status: "denied" });
		expect(
			(await listOsGadgetExecutionBodiesToOffload(db, "2026-11-17"))
				.map((row) => row.id)
				.sort(),
		).toEqual(["changed", "denied-no-completion", "trace-old"]);
		await exec(
			`UPDATE os_gadget_executions SET output = '"after"' WHERE id = 'changed'`,
		);
		const offload = (row: typeof first, key: string, bytes: number) =>
			offloadOsGadgetExecutionBody(db, row, key, bytes, "2026-11-17");
		expect(await offload(racing, "key", 10)).toBe(false);
		expect(await offload(first, "verified-key", 100)).toBe(true);
		expect(
			await getOsGadgetExecution(db, {
				organizationId: "org-1",
				executionId: first.id,
			}),
		).toMatchObject({
			input: null,
			output: null,
			bodyR2Key: "verified-key",
			bodyBytes: 100,
		});
		const traces = await listOsGadgetExecutions(
			db,
			{ organizationId: "org-1", gadgetId: "gd-1" },
			{ callId: "call-1", limit: 1 },
		);
		expect(traces.map((row) => row.id)).toEqual(["trace-old"]);
		expect(traces[0]!.traceMetadata).not.toContain("large body");
		expect(await offload(first, "other-key", 100)).toBe(false);
	});

	it(`counts browser error receipts per revision, newest first, past 1000 receipts: ${store}`, async () => {
		const { db, exec } = await fixture(store);
		const row = (
			id: string,
			org: string,
			revision: number | null,
			actor = "workspace-app-client",
		) =>
			`('${id}', '${org}', 'ws-1', 'gd-1', ${revision === null ? "NULL, NULL" : `'rev-${revision}', ${revision}`}, 'failed', '[]', '{}', 'service', '${actor}', '2026-08-13')`;
		const values = Array.from({ length: 60 * 20 }, (_, i) =>
			row(
				`r${Math.floor(i / 20) + 1}-${i % 20}`,
				"org-1",
				Math.floor(i / 20) + 1,
			),
		);
		values.push(
			row("other-org", "org-2", 61),
			row("other-actor", "org-1", 62, "agent-1"),
			row("no-revision", "org-1", null),
		);
		await exec(
			`INSERT INTO os_gadget_executions (id, organization_id, workspace_id, gadget_id, revision_id, revision, status, granted_capabilities, policy_decision, created_by_kind, created_by_id, created_at) VALUES ${values.join(",")}`,
		);
		const scope = { organizationId: "org-1", gadgetId: "gd-1" };
		const all = await listOsAppClientErrorRevisions(db, scope);
		expect(all).toHaveLength(60);
		expect(all[0]).toEqual({ revision: 60, receipts: 20 });
		expect(all.at(-1)).toEqual({ revision: 1, receipts: 20 });
		expect(
			await listOsAppClientErrorRevisions(db, {
				...scope,
				revisionId: "rev-7",
			}),
		).toEqual([{ revision: 7, receipts: 20 }]);
	});

	it(`counts browser error receipts whose output is not an object: ${store}`, async () => {
		const { db, exec } = await fixture(store);
		const outputs = ["not json", "null", "[1]"];
		await exec(
			`INSERT INTO os_gadget_executions (id, organization_id, workspace_id, gadget_id, revision_id, revision, status, granted_capabilities, policy_decision, created_by_kind, created_by_id, output, created_at) VALUES ${outputs
				.map(
					(output, i) =>
						`('bad-${i}', 'org-1', 'ws-1', 'gd-1', 'rev-1', 1, 'failed', '[]', '{}', 'service', 'workspace-app-client', '${output}', '2026-08-13')`,
				)
				.join(",")}`,
		);
		for (const id of outputs.map((_, i) => `bad-${i}`)) {
			const row = await getOsGadgetExecution(db, {
				organizationId: "org-1",
				executionId: id,
			});
			expect(
				await recordOsAppClientErrorReceipt(
					db,
					row as unknown as NewOsGadgetExecutionRow,
					2,
					row,
				),
			).toBe("counted");
			const after = await getOsGadgetExecution(db, {
				organizationId: "org-1",
				executionId: id,
			});
			expect(JSON.parse(after?.output ?? "{}")).toMatchObject({ count: 3 });
		}
	});
}
