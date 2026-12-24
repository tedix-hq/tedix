import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, test, vi } from "vite-plus/test";
import { createTenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	createDbQueryClient,
	type DbQueryClient,
} from "@tedix/db/query-client";
import { connectionInstances } from "@tedix/db/schema/connection-instances";
import { connectionProviders } from "@tedix/db/schema/connection-providers";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
	osWorkspaceShareLinks,
} from "@tedix/db/schema/os-collaborators";
import {
	osWorkspaceProjects,
	osWorkspaceResources,
	osWorkspaces,
} from "@tedix/db/schema/os-workspaces";
import {
	skillEntries,
	skillRunArtifacts,
	skillRuns,
	skillSchedules,
} from "@tedix/db/schema/cognitive";
import { projects } from "@tedix/db/schema/projects";
import { tedis } from "@tedix/db/schema/tedis";
import { workspaceOutputIndex } from "@tedix/db/schema/workspace-feed";
import {
	workAttemptMessages,
	workAttemptSteps,
} from "@tedix/db/schema/work-attempt-activity";
import { workAttempts } from "@tedix/db/schema/work-attempts";
import { workItemComments, workItems } from "@tedix/db/schema/work-items";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { storeOutputBody } from "../src/data-port-outputs";
import { TenantDataPort } from "../src/data-port-tenant";
import { beginOrganizationStorageDeletion } from "@tedix/db/queries/deletion-inventory/storage-fence";
import { testEnv, workspace } from "./storage-fence-setup";
import { linkedApps } from "./linked-account-leaves";

vi.mock("@tedix/db/queries/app-reference-maintenance", async (original) => ({
	...(await original()),
	...(await import("./linked-account-leaves")).referenceLeaf,
}));
vi.mock("@tedix/db/queries/app-records", async (original) => ({
	...(await original()),
	...(await import("./linked-account-leaves")).recordLeaf,
}));
vi.mock("@tedix/db/queries/tools/discovery", async (original) => ({
	...(await original()),
	...(await import("./linked-account-leaves")).discoveryLeaf,
}));

const scope = {
	organizationId: "org_port_fixture",
	workspaceId: "workspace_port_fixture",
};
const unused = () => {
	throw new Error("Unexpected storage access");
};
const core = new Proxy({} as DbQueryClient, { get: unused });
const bucket = { get: unused, put: unused };
const unavailableTenant = new Proxy({} as TenantStoreDb, { get: unused });

function ddl(table: SQLiteTable): string {
	const columns = Object.values(getTableColumns(table)).map((column) => {
		const parts = [`"${column.name}"`, column.getSQLType()];
		if (column.primary) parts.push("PRIMARY KEY");
		return parts.join(" ");
	});
	return `CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${columns.join(", ")})`;
}

function port(
	tenant: TenantStoreDb,
	activated: boolean,
	overrides: Partial<ConstructorParameters<typeof TenantDataPort>[0]> = {},
	Port: typeof TenantDataPort = TenantDataPort,
) {
	return new Port({
		...scope,
		tenant,
		core,
		bucket,
		workspaceFiles: bucket,
		actorKind: "user",
		validateAppSource: unused,
		assertWorkspaceAuthority: async () => {
			if (!activated) throw new Error("Workspace activation is required");
		},
		commitOutput: unused,
		commitResource: unused,
		notifyOutputRevision: unused,
		...overrides,
	});
}

function seedTenantWorkspaces(
	sql: SqlStorage,
	...workspaces: (typeof scope)[]
) {
	for (const { organizationId, workspaceId } of workspaces)
		sql.exec(
			"INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id) VALUES (?, ?, ?, 'user', 'fixture')",
			workspaceId,
			organizationId,
			workspaceId,
		);
}

async function liveRunFixture() {
	const { DB } = testEnv;
	const organizationId = scope.organizationId;
	const workspaceId = crypto.randomUUID();
	const conversationId = "run-chat";
	const userId = "run-owner";
	const sourceSessionKey = `workspace:${workspaceId}:${conversationId}`;
	const now = new Date();
	const timestamp = now.toISOString();
	const expiresAt = new Date(now.getTime() + 60_000).toISOString();
	await DB.batch([
		...[
			organizationMembers,
			osWorkspaces,
			osWorkspaceCollaborators,
			osWorkspaceAccessEdges,
			osWorkspaceShareLinks,
			workItems,
			workAttempts,
			workAttemptSteps,
			workAttemptMessages,
		].map((table) => DB.prepare(ddl(table))),
		DB.prepare(
			"INSERT INTO os_workspaces (id, organization_id, status, visibility, owner_user_id) VALUES (?, ?, 'active', 'private', ?)",
		).bind(workspaceId, organizationId, userId),
	]);
	const data = port(unavailableTenant, true, {
		workspaceId,
		core: createDbQueryClient(DB),
		actingUserId: userId,
		conversationId,
		agentTurnId: "run-chat-turn",
	});
	async function seedRun(harness: "devin" | "codex") {
		const workItemId = crypto.randomUUID();
		const attemptId = crypto.randomUUID();
		await DB.batch([
			DB.prepare(
				"INSERT INTO work_items (id, org_id, disposition, executor_type, executor_id, accountable_owner_type, accountable_owner_id, source_session_key) VALUES (?, ?, 'accepted', 'external_agent', ?, 'user', ?, ?)",
			).bind(workItemId, organizationId, harness, userId, sourceSessionKey),
			DB.prepare(
				"INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id, runtime_state, attempt_number, started_at, heartbeat_at, expires_at, metadata) VALUES (?, ?, ?, 'external_agent', ?, 'running', 1, ?, ?, ?, ?)",
			).bind(
				attemptId,
				workItemId,
				organizationId,
				harness,
				timestamp,
				timestamp,
				expiresAt,
				JSON.stringify({ agentHarness: harness }),
			),
		]);
		return { workItemId, attemptId };
	}
	return { data, seedRun, userId, now };
}

describe("workspace agent data storage", () => {
	test("shows a linked factory's failed epoch ahead of the successful restart", async () => {
		const { DB } = testEnv;
		const now = new Date();
		const earlier = new Date(now.getTime() - 86_400_000).toISOString();
		const originalStart = now.toISOString().slice(0, 10) + "T00:00:00.000Z";
		const message = "Request timed out after 15000ms";
		const failureKey = "track-restarted/bodies/step-failure";
		const failure = JSON.stringify({ executionEpoch: 0, error: { message } });
		await env.R2_BUCKET.put(failureKey, failure);
		await DB.batch([
			...[
				osWorkspaces,
				osWorkspaceProjects,
				osWorkspaceResources,
				skillEntries,
				skillRunArtifacts,
				skillRuns,
				skillSchedules,
				projects,
				tedis,
				workspaceOutputIndex,
				workItems,
				workItemComments,
			].map((table) => DB.prepare(ddl(table))),
			DB.prepare(
				"INSERT INTO os_workspaces (id, organization_id, name) VALUES (?, ?, 'Factory reports')",
			).bind(scope.workspaceId, scope.organizationId),
			DB.prepare(
				"INSERT INTO skill_entries (id, organization_id, title, slug, lifecycle_state) VALUES ('tracker', ?, 'Track replies', 'track', 'active'), ('unrelated', ?, 'Other factory', 'other', 'active')",
			).bind(scope.organizationId, scope.organizationId),
			DB.prepare(
				"INSERT INTO skill_schedules (id, organization_id, skill_id, cron, enabled, next_fire_at) VALUES ('track-schedule', ?, 'tracker', '0 7 * * *', 1, ?), ('other-schedule', ?, 'unrelated', '0 7 * * *', 1, ?)",
			).bind(
				scope.organizationId,
				now.toISOString(),
				scope.organizationId,
				now.toISOString(),
			),
			DB.prepare(
				"INSERT INTO skill_runs (id, organization_id, skill_id, execution_epoch, status, error, started_at, completed_at, created_by) VALUES ('track-restarted', ?, 'tracker', 1, 'completed', NULL, ?, ?, 'schedule'), ('track-done', ?, 'tracker', 0, 'completed', NULL, ?, ?, 'schedule')",
			).bind(
				scope.organizationId,
				now.toISOString(),
				now.toISOString(),
				scope.organizationId,
				earlier,
				earlier,
			),
			DB.prepare(
				"INSERT INTO workspace_output_index (revision_id, organization_id, workspace_id, skill_id, skill_run_id, revision_created_at) VALUES ('track-revision', ?, ?, 'tracker', 'track-done', ?)",
			).bind(scope.organizationId, scope.workspaceId, earlier),
			DB.prepare(
				"INSERT INTO skill_run_artifacts (id, run_id, path, outcome, content_inline, content_r2_key, size_bytes, created_at) VALUES ('started', 'track-restarted', 'epochs/0/started.json', 'success', '{}', NULL, 2, ?), ('failed', 'track-restarted', 'epochs/0/failed.json', 'success', ?, NULL, 100, ?), ('step', 'track-restarted', 'epochs/0/steps/x:write-current-ledger/1/attempts/1.json', 'failure', NULL, ?, ?, ?), ('later-recovered', 'track-restarted', 'outputs/x:different-step.error.json', 'failure', ?, NULL, 100, ?)",
			).bind(
				originalStart,
				JSON.stringify({
					terminalFingerprint: await sha256Hex(
						"error:Workflow execution failed",
					),
				}),
				now.toISOString(),
				failureKey,
				failure.length,
				new Date(now.getTime() - 2000).toISOString(),
				JSON.stringify({ executionEpoch: 1, error: { message } }),
				now.toISOString(),
			),
		]);
		const data = port(unavailableTenant, true, {
			actorKind: "tedi",
			core: createDbQueryClient(DB),
			workspaceFiles: env.R2_BUCKET,
		});
		expect((await data.factoryHealth({})).factories).toEqual([
			expect.objectContaining({
				slug: "track",
				runs: [
					expect.objectContaining({
						runId: "track-restarted",
						executionEpoch: 0,
						status: "failed",
						firedAt: originalStart,
						error: expect.stringContaining("Request timed out after 15000ms"),
						failedStep: expect.stringContaining("write-current-ledger"),
					}),
					expect.objectContaining({
						runId: "track-restarted",
						executionEpoch: 1,
						status: "completed",
						failedStep: null,
					}),
					expect.objectContaining({
						runId: "track-done",
						status: "completed",
						failedStep: null,
					}),
				],
			}),
		]);

		await DB.prepare(
			"INSERT INTO skill_run_artifacts (id, run_id, path, outcome, content_inline, size_bytes, attempt, created_at) VALUES ('retry', 'track-restarted', 'epochs/0/steps/x:write-current-ledger/1/attempts/2.json', 'success', '{}', 2, 2, ?)",
		)
			.bind(new Date(now.getTime() - 1000).toISOString())
			.run();
		const retryHealth = await data.factoryHealth({});
		expect(retryHealth.factories[0]?.runs[0]).toMatchObject({
			runId: "track-restarted",
			executionEpoch: 0,
			status: "failed",
			error: null,
			failedStep: null,
		});
	});

	test("rejects revision and sheet-block R2 writes after the organization purge fence", async () => {
		const organizationId = "org_output_fence_fixture";
		// A pre-fence write would let this isolate reuse its fence check for ten minutes.
		await beginOrganizationStorageDeletion(
			createDbQueryClient(env.DB),
			organizationId,
		);
		await expect(
			storeOutputBody(
				env.R2_BUCKET,
				organizationId,
				JSON.stringify({ kind: "sheet", columns: ["A"], rows: [["late"]] }),
			),
		).rejects.toThrow("purged");
	});
	test("unactivated output and resource operations refuse before touching either database or R2", async () => {
		const data = port(unavailableTenant, false);
		const content = { kind: "document" as const, blocks: [] };
		for (const operation of [
			() => data.listOutputs(),
			() => data.getOutput("staged-output"),
			() =>
				data.createOutput({ title: "Refused", content, actorId: "fixture" }),
			() =>
				data.reviseOutput({
					outputId: "staged-output",
					content,
					actorId: "fixture",
					expectedRevision: 1,
				}),
			() => data.listResources(),
		])
			await expect(operation()).rejects.toThrow(
				"Workspace activation is required",
			);
	});

	test("reading a legacy sheet does not upload blocks or commit a conversion", async () => {
		await runInDurableObject(workspace(scope), async (_instance, state) => {
			const content = { kind: "sheet", columns: ["A"], rows: [[1]] };
			state.storage.sql.exec(
				"INSERT INTO os_outputs (id, organization_id, workspace_id, kind, title, current_revision_id, created_by_kind, created_by_id) VALUES ('legacy-sheet', ?, ?, 'sheet', 'Legacy', 'legacy-revision', 'user', 'fixture')",
				scope.organizationId,
				scope.workspaceId,
			);
			state.storage.sql.exec(
				"INSERT INTO os_output_revisions (id, organization_id, output_id, revision, content, access_envelope, created_by_kind, created_by_id) VALUES ('legacy-revision', ?, 'legacy-sheet', 1, ?, ?, 'user', 'fixture')",
				scope.organizationId,
				JSON.stringify(content),
				JSON.stringify({ version: 1, sources: [] }),
			);
			const data = port(createTenantStoreDb(state.storage), true);
			expect(await data.getOutput("legacy-sheet")).toMatchObject({
				revision: 1,
				content,
			});
		});
	});

	test("a migrated sheet still reads after its old row object is deleted", async () => {
		const { R2_BUCKET } = testEnv;
		await runInDurableObject(workspace(scope), async (_instance, state) => {
			const raw = JSON.stringify({ cells: { "column:0": 1 }, overflow: [] });
			const digest = await sha256Hex(raw);
			const rowKey = `os-sheet-blocks/v1/${scope.organizationId}/${digest}.gz`;
			await R2_BUCKET.put(
				rowKey,
				await new Response(
					new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip")),
				).arrayBuffer(),
			);
			const legacy = {
				sheetBlocks: 1,
				content: { kind: "sheet", columns: ["A"], rows: [] },
				tables: [
					{
						id: "flat",
						columns: ["column:0"],
						rows: [
							{
								id: "row:0",
								digest,
								bytes: new TextEncoder().encode(raw).byteLength,
								contentBytes: 3,
							},
						],
					},
				],
			};
			const stored = await storeOutputBody(
				R2_BUCKET,
				scope.organizationId,
				JSON.stringify(legacy),
			);
			state.storage.sql.exec(
				"INSERT INTO os_outputs (id,organization_id,workspace_id,kind,title,current_revision_id,created_by_kind,created_by_id) VALUES ('v1-sheet',?,?,'sheet','V1','v1-revision','user','fixture')",
				scope.organizationId,
				scope.workspaceId,
			);
			state.storage.sql.exec(
				"INSERT INTO os_output_revisions (id,organization_id,output_id,revision,content,access_envelope,created_by_kind,created_by_id,content_sha256,content_bytes,body_r2_key) VALUES ('v1-revision',?,'v1-sheet',1,'',?,'user','fixture',?,?,?)",
				scope.organizationId,
				JSON.stringify({ version: 1, sources: [] }),
				stored.contentSha256,
				stored.contentBytes,
				stored.bodyR2Key,
			);
			const data = port(createTenantStoreDb(state.storage), true, {
				bucket: R2_BUCKET,
				commitOutput: async (_id, write) => write(),
			});
			const expected = {
				revision: 1,
				content: { kind: "sheet", columns: ["A"], rows: [[1]] },
			};
			expect(await data.getOutput("v1-sheet")).toMatchObject(expected);
			// Once migrated, persisted reads no longer depend on the old row object.
			await R2_BUCKET.delete(rowKey);
			expect(await data.getOutput("v1-sheet")).toMatchObject(expected);
		});
	});

	test("resource summaries use only active rows in the object's organization and workspace", async () => {
		await runInDurableObject(workspace(scope), async (_instance, state) => {
			const { organizationId, workspaceId } = scope;
			const otherWorkspace = { organizationId, workspaceId: "other_workspace" };
			seedTenantWorkspaces(state.storage.sql, scope, otherWorkspace);
			for (const [id, org, ws, status] of [
				["local", organizationId, workspaceId, "active"],
				["removed", organizationId, workspaceId, "removed"],
				["foreign-org", "other_org", workspaceId, "active"],
				[
					"foreign-workspace",
					organizationId,
					otherWorkspace.workspaceId,
					"active",
				],
			])
				state.storage.sql.exec(
					"INSERT INTO os_workspace_resources (id, organization_id, workspace_id, provider_id, connection_scope, resource_type, provider_resource_id, name, status, created_by_kind, created_by_id) VALUES (?, ?, ?, 'fixture', 'tenant', 'file', ?, ?, ?, 'user', 'fixture')",
					id,
					org,
					ws,
					id,
					id,
					status,
				);
			const data = port(createTenantStoreDb(state.storage), true);
			expect((await data.listResources()).map(({ id }) => id)).toEqual([
				"local",
			]);
		});
	});

	test("a source says how it is connected and whether the acting person has its account, and names no owner", async () => {
		const { DB } = testEnv;
		const sources = {
			organizationId: "org_port_sources",
			workspaceId: "workspace_port_sources",
		};
		for (const table of [connectionInstances, connectionProviders])
			await DB.prepare(ddl(table)).run();
		await DB.prepare(
			"INSERT OR REPLACE INTO connection_providers (id, name, description, icon, category, type, recommended_scope, supported_scopes, required_scopes) VALUES ('drive', 'Example Drive', '', '', 'storage', 'oauth', 'user', '[]', '[]')",
		).run();
		// [id, organization, owner, provider, holds a grant]
		for (const [id, organizationId, owner, providerId, granted] of [
			["ana-drive", null, "ana", "drive", true],
			["ana-second-drive", null, "ana", "drive", false],
			["ben-drive", null, "ben", "drive", true],
			["ben-mail", null, "ben", "mail", true],
			["org-drive", sources.organizationId, "ben", "drive", true],
			["org-mail", sources.organizationId, "ben", "mail", false],
			["other-org-mail", "org_port_other", "ben", "mail", true],
		] as const)
			await DB.prepare(
				"INSERT OR REPLACE INTO connection_instances (id, owner_user_id, organization_id, provider_id, label, token_ids, token_sub, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '2026-11-18', '2026-11-18')",
			)
				.bind(
					id,
					owner,
					organizationId,
					providerId,
					id,
					granted ? '["grant"]' : "[]",
					granted ? "subject" : null,
				)
				.run();
		await runInDurableObject(workspace(sources), async (_instance, state) => {
			seedTenantWorkspaces(state.storage.sql, sources);
			// [id, slot, provider, scope, owner, account, access]
			for (const [id, slot, providerId, scope, owner, account, access] of [
				[
					"1-own",
					"notes",
					"drive",
					"user",
					"ana",
					"ana-drive",
					'{"canRead":true,"canWrite":false}',
				],
				[
					"2-own-unconnected",
					null,
					"drive",
					"user",
					"ana",
					"ana-second-drive",
					null,
				],
				["3-colleague-drive", null, "drive", "user", "ben", "ben-drive", null],
				["4-colleague-mail", null, "mail", "user", "ben", "ben-mail", null],
				["5-shared", null, "drive", "tenant", null, "org-drive", null],
				[
					"6-shared-unconnected",
					null,
					"mail",
					"tenant",
					null,
					"org-mail",
					null,
				],
				["7-file", null, "tedix", "tenant", null, null, null],
			] as const)
				state.storage.sql.exec(
					"INSERT INTO os_workspace_resources (id, organization_id, workspace_id, slot, provider_id, connection_scope, personal_owner_user_id, connection_instance_id, provider_access, resource_type, provider_resource_id, name, status, created_by_kind, created_by_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'folder', ?, ?, 'active', 'user', 'fixture')",
					id,
					sources.organizationId,
					sources.workspaceId,
					slot,
					providerId,
					scope,
					owner,
					account,
					access,
					id,
					id,
				);
			const tenant = createTenantStoreDb(state.storage);
			const core = createDbQueryClient(DB);
			const list = (actingUserId: string | null) =>
				port(tenant, true, {
					...sources,
					core,
					actorKind: actingUserId ? "user" : "external_agent",
					actingUserId,
				}).listResources();
			const forAna = await list("ana");
			expect(forAna.find(({ id }) => id === "1-own")).toMatchObject({
				slot: "notes",
				service: "Example Drive",
				connectionScope: "personal",
				connectionInstanceId: "ana-drive",
				providerAccess: { canRead: true, canWrite: false },
			});
			expect(
				forAna.find(({ id }) => id === "6-shared-unconnected"),
			).toMatchObject({
				service: "mail",
				connectionScope: "organization",
			});
			const connected = (rows: typeof forAna) =>
				Object.fromEntries(rows.map((row) => [row.id, row.connectedForYou]));
			expect(connected(forAna)).toEqual({
				"1-own": true,
				// Her other account of the same service does not stand in for it.
				"2-own-unconnected": false,
				// A colleague's source reads through her own account of that service.
				"3-colleague-drive": true,
				"4-colleague-mail": false,
				"5-shared": true,
				"6-shared-unconnected": false,
				"7-file": null,
			});
			// With no person acting, only the organization's accounts count.
			expect(connected(await list(null))).toMatchObject({
				"1-own": false,
				"3-colleague-drive": false,
				"5-shared": true,
			});
			const shown = JSON.stringify([forAna, await list("ben")]);
			expect(shown).not.toContain("personalOwnerUserId");
			expect(shown).not.toContain('"ana"');
			expect(shown).not.toContain('"ben"');
			expect(shown).not.toContain("grant");
			expect(shown).not.toContain("subject");
		});
	});

	test("describes unambiguous read and write tools for the linked account only", async () => {
		const providerId = "fixture-drive";
		const connectionInstanceId = "fixture-account";
		const candidates = [
			["a", "read_first", "read", connectionInstanceId],
			["b", "write_first", "write", connectionInstanceId],
			["c", "ambiguous", "read", connectionInstanceId],
			["d", "ambiguous", "read", connectionInstanceId],
			["e", "read_second", "read", connectionInstanceId],
			["f", "write_second", "write", connectionInstanceId],
			["g", "wrong_account", "read", "other-account"],
		] as const;
		const inputSchema = {
			type: "object" as const,
			properties: { folder: { type: "string" } },
		};
		const paths = [["folder"]];
		linkedApps.splice(
			0,
			linkedApps.length,
			...candidates.map(([appId, toolId, operation, account]) => ({
				id: appId,
				organizationId: scope.organizationId,
				metadata: {
					mcpConfig: {
						connectionProviderId: providerId,
						connectionInstanceId: account,
						connectionScope: "user" as const,
					},
				},
				tools: [
					{
						toolId,
						enabled: true,
						inputSchema,
						annotations: { readOnlyHint: operation === "read" },
						config: {
							endpoint: toolId,
							transport: "external",
							auth: {
								type: "connection",
								connectionId: providerId,
								scopes: ["folder"],
							},
							connectionReadOnly: operation === "read",
							personalResourceBinding: {
								operation,
								resourceType: "folder",
								paths,
							},
						},
					},
				],
			})),
		);
		// A read binding on a tool not marked read-only stays hidden.
		const [first] = linkedApps;
		linkedApps.push({
			...first!,
			id: "h",
			tools: [
				{
					...first!.tools[0]!,
					toolId: "unmarked_read",
					annotations: { readOnlyHint: false },
				},
			],
		});
		// The worker entry loaded the port before the leaf mocks; reload it.
		vi.resetModules();
		const { TenantDataPort: MockedLeavesPort } =
			await import("../src/data-port-tenant");
		await runInDurableObject(workspace(scope), async (_instance, state) => {
			seedTenantWorkspaces(state.storage.sql, scope);
			state.storage.sql.exec(
				"INSERT INTO os_workspace_resources (id, organization_id, workspace_id, provider_id, connection_scope, connection_instance_id, provider_access, required_scopes, resource_type, provider_resource_id, name, status, created_by_kind, created_by_id) VALUES ('source', ?, ?, ?, 'user', ?, '{\"canRead\":true,\"canWrite\":true}', '[\"folder\"]', 'folder', 'folder-1', 'Source', 'active', 'user', 'fixture')",
				scope.organizationId,
				scope.workspaceId,
				providerId,
				connectionInstanceId,
			);
			const data = port(
				createTenantStoreDb(state.storage),
				true,
				{},
				MockedLeavesPort,
			);
			const tool = (name: string) => ({
				name,
				inputSchema,
				resourcePaths: paths,
			});
			expect(await data.describeAccount("source")).toEqual({
				providerResourceId: "folder-1",
				tools: [tool("read_first"), tool("read_second")],
				writeTools: [tool("write_first"), tool("write_second")],
			});
		});
	});

	test("an agent turn's saves stay the person's and record the turn", async () => {
		await runInDurableObject(workspace(scope), async (_instance, state) => {
			seedTenantWorkspaces(state.storage.sql, scope);
			const tenant = createTenantStoreDb(state.storage);
			const data = (agentTurnId?: string) =>
				port(tenant, true, {
					bucket: testEnv.R2_BUCKET,
					agentTurnId,
					commitOutput: (_outputId, write) => write(),
					notifyOutputRevision: async () => {},
				});
			const created = await data("turn-1").createOutput({
				title: "Notes",
				content: { kind: "document", blocks: [] },
				actorId: "person-1",
			});
			await data("turn-2").reviseOutput({
				outputId: created.id,
				content: {
					kind: "document",
					blocks: [{ type: "paragraph", text: "From the agent" }],
				},
				expectedRevision: 1,
				actorId: "person-1",
			});
			await data().reviseOutput({
				outputId: created.id,
				content: {
					kind: "document",
					blocks: [{ type: "paragraph", text: "Typed by the person" }],
				},
				expectedRevision: 2,
				actorId: "person-1",
			});
			expect(
				state.storage.sql
					.exec(
						"SELECT revision, created_by_kind, created_by_id, agent_turn_id FROM os_output_revisions WHERE output_id = ? ORDER BY revision",
						created.id,
					)
					.toArray(),
			).toEqual([
				{
					revision: 1,
					created_by_kind: "user",
					created_by_id: "person-1",
					agent_turn_id: "turn-1",
				},
				{
					revision: 2,
					created_by_kind: "user",
					created_by_id: "person-1",
					agent_turn_id: "turn-2",
				},
				{
					revision: 3,
					created_by_kind: "user",
					created_by_id: "person-1",
					agent_turn_id: null,
				},
			]);
		});
	});

	test("queues stops for Devin and follow-ups only for Codex", async () => {
		const { data, seedRun } = await liveRunFixture();
		const devin = await seedRun("devin");
		const codex = await seedRun("codex");
		const message = "Please also update docs";
		await expect(
			data.sendRunMessage({ workItemId: devin.workItemId, message }),
		).rejects.toThrow(/do not accept follow-ups/);
		await data.stopRun({ workItemId: devin.workItemId });
		await data.sendRunMessage({ workItemId: codex.workItemId, message });

		const { results } = await testEnv.DB.prepare(
			"SELECT attempt_id, kind, body FROM work_attempt_messages ORDER BY kind",
		).all();
		expect(results).toEqual([
			{ attempt_id: codex.attemptId, kind: "follow_up", body: message },
			{ attempt_id: devin.attemptId, kind: "stop", body: "" },
		]);
	});

	test("limits step and message text returned by readRun", async () => {
		const { DB } = testEnv;
		const { data, seedRun, userId, now } = await liveRunFixture();
		const { workItemId, attemptId } = await seedRun("codex");
		const prefix = "a".repeat(2_000);
		const step = prefix + "b".repeat(100 * 1024 - prefix.length);
		const message = prefix.slice(1) + "😀" + "more";

		await DB.batch([
			DB.prepare(
				"INSERT INTO work_attempt_steps (id, org_id, work_item_id, attempt_id, seq, at, kind, text) VALUES ('large-step', ?, ?, ?, 1, ?, 'progress', ?)",
			).bind(scope.organizationId, workItemId, attemptId, now.getTime(), step),
			DB.prepare(
				"INSERT INTO work_attempt_messages (id, org_id, work_item_id, attempt_id, kind, body, sender_type, sender_id, interrupt, created_at) VALUES ('large-message', ?, ?, ?, 'follow_up', ?, 'user', ?, 0, ?)",
			).bind(
				scope.organizationId,
				workItemId,
				attemptId,
				message,
				userId,
				now.toISOString(),
			),
		]);

		const run = await data.readRun({ workItemId });
		expect(run.steps.map(({ text }) => text)).toEqual([
			`<<<external_agent_run>>>\n${prefix}\n<<<end_external_agent_run>>>`,
		]);
		expect(run.messages.map(({ body }) => body)).toEqual([
			`<<<external_agent_run>>>\n${prefix.slice(1)}\n<<<end_external_agent_run>>>`,
		]);
	});
});
