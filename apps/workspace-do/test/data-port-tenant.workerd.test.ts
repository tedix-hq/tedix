import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vite-plus/test";
import { tenantStoreStub } from "@tedix/db/tenant-store/router";
import { createTenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	createDbQueryClient,
	type DbQueryClient,
} from "@tedix/db/query-client";
import { apps } from "@tedix/db/schema/apps";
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
import { appTools } from "@tedix/db/schema/tools";
import { workspaceOutputIndex } from "@tedix/db/schema/workspace-feed";
import {
	workAttemptMessages,
	workAttempts,
	workAttemptSteps,
	workItemComments,
	workItems,
} from "@tedix/db/schema/work-items";
import { withD1Ledger } from "@tedix/db/slow-query";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { storeOutputBody } from "../src/data-port-outputs";
import { TenantDataPort } from "../src/data-port-tenant";
import type { WorkspaceEnv } from "../src/env";
import { beginOrganizationStorageDeletion } from "@tedix/db/queries/deletion-inventory";

const scope = {
	organizationId: "org_port_fixture",
	workspaceId: "workspace_port_fixture",
};
const unused = () => {
	throw new Error("Unexpected storage access");
};
const core = new Proxy({} as DbQueryClient, { get: unused });
const bucket = { get: unused, put: unused };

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
) {
	return new TenantDataPort({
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

describe("workspace agent data storage", () => {
	test("shows a linked factory's failed epoch ahead of the successful restart", async () => {
		const { DB } = env as unknown as WorkspaceEnv;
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
		const data = port(new Proxy({} as TenantStoreDb, { get: unused }), true, {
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
		const data = port(new Proxy({} as TenantStoreDb, { get: unused }), false);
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
		const bindings = env as unknown as WorkspaceEnv;
		const ws = tenantStoreStub(bindings.WORKSPACE, bindings, scope);
		await runInDurableObject(ws, async (_instance, state) => {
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

	test("migrates old row objects to chunks under the workspace revision digest fence", async () => {
		const bindings = env as unknown as WorkspaceEnv;
		const ws = tenantStoreStub(bindings.WORKSPACE, bindings, scope);
		await runInDurableObject(ws, async (_instance, state) => {
			const raw = JSON.stringify({ cells: { "column:0": 1 }, overflow: [] });
			const digest = await sha256Hex(raw);
			const rowKey = `os-sheet-blocks/v1/${scope.organizationId}/${digest}.gz`;
			await bindings.R2_BUCKET.put(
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
				bindings.R2_BUCKET,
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
				bucket: bindings.R2_BUCKET,
				commitOutput: async (_id, write) => write(),
			});
			const expected = {
				revision: 1,
				content: { kind: "sheet", columns: ["A"], rows: [[1]] },
			};
			expect(await data.getOutput("v1-sheet")).toMatchObject(expected);
			const updated = state.storage.sql
				.exec<{ content_sha256: string }>(
					"SELECT content_sha256 FROM os_output_revisions WHERE id='v1-revision'",
				)
				.one();
			expect(updated.content_sha256).not.toBe(stored.contentSha256);
			await bindings.R2_BUCKET.delete(rowKey);
			expect(await data.getOutput("v1-sheet")).toMatchObject(expected);
		});
	});

	test("resource summaries use only active rows in the object's organization and workspace", async () => {
		const bindings = env as unknown as WorkspaceEnv;
		const ws = tenantStoreStub(bindings.WORKSPACE, bindings, scope);
		await runInDurableObject(ws, async (_instance, state) => {
			for (const [org, workspace] of [
				[scope.organizationId, scope.workspaceId],
				["other_org", "other_org_workspace"],
				[scope.organizationId, "other_workspace"],
			] as const)
				state.storage.sql.exec(
					"INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id) VALUES (?, ?, ?, 'user', 'fixture')",
					workspace,
					org,
					workspace,
				);
			for (const [id, org, workspace, name, status] of [
				["z", scope.organizationId, scope.workspaceId, "Same", "active"],
				["a", scope.organizationId, scope.workspaceId, "Same", "active"],
				["first", scope.organizationId, scope.workspaceId, "First", "active"],
				[
					"removed",
					scope.organizationId,
					scope.workspaceId,
					"Removed",
					"removed",
				],
				[
					"foreign-org",
					"other_org",
					"other_org_workspace",
					"Foreign",
					"active",
				],
				[
					"foreign-workspace",
					scope.organizationId,
					"other_workspace",
					"Foreign",
					"active",
				],
			] as const)
				state.storage.sql.exec(
					"INSERT INTO os_workspace_resources (id, organization_id, workspace_id, provider_id, connection_scope, resource_type, provider_resource_id, name, status, created_by_kind, created_by_id) VALUES (?, ?, ?, 'fixture', 'tenant', 'file', ?, ?, ?, 'user', 'fixture')",
					id,
					org,
					workspace,
					id,
					name,
					status,
				);
			const data = port(createTenantStoreDb(state.storage), true);
			// These need no account, so the shared database is never read.
			const native = {
				kind: "file",
				status: "active",
				slot: null,
				providerId: "fixture",
				service: "fixture",
				connectionScope: "organization",
				connectionInstanceId: null,
				providerAccess: null,
				connectedForYou: null,
			};
			expect(await data.listResources()).toEqual([
				{ id: "first", name: "First", providerResourceId: "first", ...native },
				{ id: "a", name: "Same", providerResourceId: "a", ...native },
				{ id: "z", name: "Same", providerResourceId: "z", ...native },
			]);
		});
	});

	test("a source says how it is connected and whether the acting person has its account, and names no owner", async () => {
		const bindings = env as unknown as WorkspaceEnv;
		const sources = {
			organizationId: "org_port_sources",
			workspaceId: "workspace_port_sources",
		};
		for (const table of [connectionInstances, connectionProviders])
			await bindings.DB.prepare(ddl(table)).run();
		await bindings.DB.prepare(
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
			await bindings.DB.prepare(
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
		const ws = tenantStoreStub(bindings.WORKSPACE, bindings, sources);
		await runInDurableObject(ws, async (_instance, state) => {
			state.storage.sql.exec(
				"INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id) VALUES (?, ?, 'Sources', 'user', 'fixture')",
				sources.workspaceId,
				sources.organizationId,
			);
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
			const list = (actingUserId: string | null) =>
				new TenantDataPort({
					...sources,
					tenant: createTenantStoreDb(state.storage),
					core: createDbQueryClient(bindings.DB),
					bucket,
					workspaceFiles: bucket,
					actorKind: actingUserId ? "user" : "external_agent",
					actingUserId,
					validateAppSource: unused,
					assertWorkspaceAuthority: async () => {},
					commitOutput: unused,
					commitResource: unused,
					notifyOutputRevision: unused,
				}).listResources();
			const forAna = await list("ana");
			expect(forAna[0]).toEqual({
				id: "1-own",
				name: "1-own",
				kind: "folder",
				status: "active",
				slot: "notes",
				providerId: "drive",
				providerResourceId: "1-own",
				service: "Example Drive",
				connectionScope: "personal",
				connectionInstanceId: "ana-drive",
				providerAccess: { canRead: true, canWrite: false },
				connectedForYou: true,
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
			expect(
				forAna.map((row) => [row.id, row.connectionScope, row.service]),
			).toEqual([
				["1-own", "personal", "Example Drive"],
				["2-own-unconnected", "personal", "Example Drive"],
				["3-colleague-drive", "personal", "Example Drive"],
				["4-colleague-mail", "personal", "mail"],
				["5-shared", "organization", "Example Drive"],
				["6-shared-unconnected", "organization", "mail"],
				["7-file", "organization", "tedix"],
			]);
			// With no person acting, only the organization's accounts count.
			expect(connected(await list(null))).toEqual({
				"1-own": false,
				"2-own-unconnected": false,
				"3-colleague-drive": false,
				"4-colleague-mail": false,
				"5-shared": true,
				"6-shared-unconnected": false,
				"7-file": null,
			});
			const shown = JSON.stringify([forAna, await list("ben")]);
			expect(shown).not.toContain("personalOwnerUserId");
			expect(shown).not.toContain('"ana"');
			expect(shown).not.toContain('"ben"');
			expect(shown).not.toContain("grant");
			expect(shown).not.toContain("subject");
		});
	});

	test("describes tools across candidate apps with bounded concurrent lookups", async () => {
		const bindings = env as unknown as WorkspaceEnv;
		const core = createDbQueryClient(bindings.DB);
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
		await bindings.DB.batch([
			bindings.DB.prepare(ddl(apps)),
			bindings.DB.prepare(ddl(appTools)),
			bindings.DB.prepare(
				"CREATE TABLE app_tool_csp_domains (id TEXT, app_tool_id TEXT, domain_type TEXT, domain_url TEXT, active INTEGER, created_at TEXT)",
			),
		]);
		const inputSchema = {
			type: "object" as const,
			properties: { folder: { type: "string" } },
		};
		const paths = [["folder"]];
		for (const [appId, toolId, operation, account] of candidates) {
			await core.batch([
				core.insert(apps).values({
					id: appId,
					name: appId,
					slug: appId,
					organizationId: scope.organizationId,
					metadata: {
						mcpConfig: {
							connectionProviderId: providerId,
							connectionInstanceId: account,
							connectionScope: "user",
						},
					},
				}),
				core.insert(appTools).values({
					id: `tool-${appId}`,
					appId,
					toolId,
					title: toolId,
					toolTypeId: "rpc",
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
				}),
			]);
		}
		const ws = tenantStoreStub(bindings.WORKSPACE, bindings, scope);
		await runInDurableObject(ws, async (_instance, state) => {
			state.storage.sql.exec(
				"INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id) VALUES (?, ?, 'Sources', 'user', 'fixture')",
				scope.workspaceId,
				scope.organizationId,
			);
			state.storage.sql.exec(
				"INSERT INTO os_workspace_resources (id, organization_id, workspace_id, provider_id, connection_scope, connection_instance_id, provider_access, required_scopes, resource_type, provider_resource_id, name, status, created_by_kind, created_by_id) VALUES ('source', ?, ?, ?, 'user', ?, '{\"canRead\":true,\"canWrite\":true}', '[\"folder\"]', 'folder', 'folder-1', 'Source', 'active', 'user', 'fixture')",
				scope.organizationId,
				scope.workspaceId,
				providerId,
				connectionInstanceId,
			);
			const data = port(createTenantStoreDb(state.storage), true, { core });
			let peakInFlight = 0;
			const description = await withD1Ledger(
				"describe-account",
				() => data.describeAccount("source"),
				{
					analytics: {
						worker: "fixture",
						sink: {
							writeDataPoint({ doubles }) {
								// The ledger emits peak concurrency after its four query totals.
								peakInFlight = doubles[4] ?? 0;
							},
						},
					},
				},
			);
			expect(peakInFlight).toBe(4);
			const tool = (name: string) => ({
				name,
				inputSchema,
				resourcePaths: paths,
			});
			expect(description).toEqual({
				providerResourceId: "folder-1",
				tools: [tool("read_first"), tool("read_second")],
				writeTools: [tool("write_first"), tool("write_second")],
			});
		});
	});

	test("an agent turn's saves stay the person's and record the turn", async () => {
		const bindings = env as unknown as WorkspaceEnv;
		const ws = tenantStoreStub(bindings.WORKSPACE, bindings, scope);
		await runInDurableObject(ws, async (_instance, state) => {
			state.storage.sql.exec(
				"INSERT OR IGNORE INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id) VALUES (?, ?, 'Fixture', 'user', 'fixture')",
				scope.workspaceId,
				scope.organizationId,
			);
			const tenant = createTenantStoreDb(state.storage);
			const data = (agentTurnId?: string) =>
				new TenantDataPort({
					...scope,
					tenant,
					core,
					bucket: bindings.R2_BUCKET,
					workspaceFiles: bindings.SKILL_ARTIFACTS,
					actorKind: "user",
					agentTurnId,
					validateAppSource: unused,
					assertWorkspaceAuthority: async () => {},
					commitOutput: (_outputId, write) => write(),
					commitResource: (write) => write(),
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

	test("refuses follow-ups for live runs whose runner never collects them, while supported follow-ups and stops still work", async () => {
		const bindings = env as unknown as WorkspaceEnv;
		const org = "org_run_steer_caps";
		const workspaceId = "ws_run_steer_caps";
		const conversationId = "conv_run_steer_caps";
		const userId = "owner_run_steer_caps";
		const sourceSessionKey = `workspace:${workspaceId}:${conversationId}`;
		const now = new Date().toISOString();
		const expiresAt = new Date(Date.now() + 60_000).toISOString();
		const devinWorkId = crypto.randomUUID();
		const devinAttemptId = crypto.randomUUID();
		const codexWorkId = crypto.randomUUID();
		const codexAttemptId = crypto.randomUUID();

		await bindings.DB.batch([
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
			].map((table) => bindings.DB.prepare(ddl(table))),
			bindings.DB.prepare(
				"INSERT OR REPLACE INTO organization_members (id, organization_id, user_id, descope_user_id, email, role, status, created_at, updated_at) VALUES ('m_steer', ?, ?, ?, 'owner@example.test', 'owner', 'active', ?, ?)",
			).bind(org, userId, userId, now, now),
			bindings.DB.prepare(
				"INSERT OR REPLACE INTO os_workspaces (id, organization_id, name, status, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at) VALUES (?, ?, 'Steer test', 'active', 'private', ?, 'user', ?, ?, ?)",
			).bind(workspaceId, org, userId, userId, now, now),
			bindings.DB.prepare(
				"INSERT INTO work_items (id, org_id, title, disposition, work_kind, executor_type, executor_id, accountable_owner_type, accountable_owner_id, source_session_key, created_at) VALUES (?, ?, 'Devin run', 'accepted', 'coding', 'external_agent', 'devin', 'user', ?, ?, ?)",
			).bind(devinWorkId, org, userId, sourceSessionKey, now),
			bindings.DB.prepare(
				"INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id, runtime_state, attempt_number, started_at, heartbeat_at, expires_at, metadata) VALUES (?, ?, ?, 'external_agent', 'devin', 'running', 1, ?, ?, ?, '{\"agentHarness\":\"devin\"}')",
			).bind(devinAttemptId, devinWorkId, org, now, now, expiresAt),
			bindings.DB.prepare(
				"INSERT INTO work_items (id, org_id, title, disposition, work_kind, executor_type, executor_id, accountable_owner_type, accountable_owner_id, source_session_key, created_at) VALUES (?, ?, 'Codex run', 'accepted', 'coding', 'external_agent', 'codex', 'user', ?, ?, ?)",
			).bind(codexWorkId, org, userId, sourceSessionKey, now),
			bindings.DB.prepare(
				"INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id, runtime_state, attempt_number, started_at, heartbeat_at, expires_at, metadata) VALUES (?, ?, ?, 'external_agent', 'codex', 'running', 1, ?, ?, ?, '{\"agentHarness\":\"codex\"}')",
			).bind(codexAttemptId, codexWorkId, org, now, now, expiresAt),
		]);

		const data = new TenantDataPort({
			organizationId: org,
			workspaceId,
			tenant: new Proxy({} as TenantStoreDb, { get: unused }),
			core: createDbQueryClient(bindings.DB),
			bucket,
			workspaceFiles: bucket,
			actorKind: "user",
			actingUserId: userId,
			conversationId,
			agentTurnId: "turn_steer_caps",
			validateAppSource: unused,
			assertWorkspaceAuthority: async () => {},
			commitOutput: unused,
			commitResource: unused,
			notifyOutputRevision: unused,
		});

		await expect(
			data.sendRunMessage({
				workItemId: devinWorkId,
				message: "Please also update docs",
			}),
		).rejects.toThrow("Devin runs do not accept follow-ups.");
		expect(
			(
				await bindings.DB.prepare(
					"SELECT kind, body FROM work_attempt_messages WHERE attempt_id = ?",
				)
					.bind(devinAttemptId)
					.all()
			).results,
		).toEqual([]);

		await expect(
			data.stopRun({ workItemId: devinWorkId }),
		).resolves.toMatchObject({
			kind: "agent_run_stop",
			workItemId: devinWorkId,
		});
		expect(
			(
				await bindings.DB.prepare(
					"SELECT kind, body FROM work_attempt_messages WHERE attempt_id = ?",
				)
					.bind(devinAttemptId)
					.all()
			).results,
		).toEqual([{ kind: "stop", body: "" }]);

		await expect(
			data.sendRunMessage({
				workItemId: codexWorkId,
				message: "Please also update docs",
			}),
		).resolves.toMatchObject({
			kind: "agent_run_message",
			workItemId: codexWorkId,
			delivery: "to_running_agent",
			note: "Saved for the run. The agent gets it after its current step.",
		});
		expect(
			(
				await bindings.DB.prepare(
					"SELECT kind, body FROM work_attempt_messages WHERE attempt_id = ?",
				)
					.bind(codexAttemptId)
					.all()
			).results,
		).toEqual([{ kind: "follow_up", body: "Please also update docs" }]);
	});

	test("limits step and message text returned by readRun", async () => {
		const { DB } = env as unknown as WorkspaceEnv;
		const workItemId = crypto.randomUUID();
		const attemptId = crypto.randomUUID();
		const userId = "run-reader";
		const conversationId = "run-preview";
		const now = new Date();
		const at = now.getTime();
		const prefix = "a".repeat(2_000);
		const step = prefix + "b".repeat(100 * 1024 - prefix.length);
		const message = prefix.slice(1) + "😀" + "more";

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
			).bind(scope.workspaceId, scope.organizationId, userId),
			DB.prepare(
				"INSERT INTO work_items (id, org_id, executor_type, source_session_key) VALUES (?, ?, 'external_agent', ?)",
			).bind(
				workItemId,
				scope.organizationId,
				`workspace:${scope.workspaceId}:${conversationId}`,
			),
			DB.prepare(
				"INSERT INTO work_attempts (id, work_item_id, org_id, runtime_state, attempt_number, expires_at) VALUES (?, ?, ?, 'running', 1, ?)",
			).bind(
				attemptId,
				workItemId,
				scope.organizationId,
				new Date(at + 60_000).toISOString(),
			),
			DB.prepare(
				"INSERT INTO work_attempt_steps (id, org_id, work_item_id, attempt_id, seq, at, kind, text) VALUES ('large-step', ?, ?, ?, 1, ?, 'progress', ?)",
			).bind(scope.organizationId, workItemId, attemptId, at, step),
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

		const data = port(new Proxy({} as TenantStoreDb, { get: unused }), true, {
			core: createDbQueryClient(DB),
			actingUserId: userId,
			conversationId,
			agentTurnId: "run-preview-turn",
		});
		const run = await data.readRun({ workItemId });
		expect(run.steps.map(({ text }) => text)).toEqual([
			`<<<external_agent_run>>>\n${prefix}\n<<<end_external_agent_run>>>`,
		]);
		expect(run.messages.map(({ body }) => body)).toEqual([
			`<<<external_agent_run>>>\n${prefix.slice(1)}\n<<<end_external_agent_run>>>`,
		]);
	});
});
