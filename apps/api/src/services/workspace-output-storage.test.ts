import { eq } from "drizzle-orm";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { publishOutputProjection } from "@tedix/db/queries/workspace-feed/output-publication";
import { retireWorkspaceOutputIndex } from "@tedix/db/queries/workspace-feed/read";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createDurableSqliteFixture } from "@tedix/db/test/durable-sqlite-fixture";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { createTenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	executeOutputQuery,
	type WorkspaceOutputRuntime,
	type OutputOperation,
	type OutputQuery,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import {
	createOsCollaborationProposal,
	getOsCollaborationProposal,
} from "@tedix/db/queries/os-workspaces/collaboration";
import { mergeOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration-catch-up";
import * as d1Outputs from "../../test/shared-output-fixture";
import {
	osWorkspaces,
	osWorkspaceResources,
} from "@tedix/db/schema/os-workspaces";
import { osCollaborationProposals } from "@tedix/db/schema/os-collaboration-proposals";
import {
	osOutputs,
	osOutputRevisions,
} from "@tedix/db/tenant-store/outputs-schema";
import {
	workspaceFeedLedger,
	workspaceFeedCursors,
	workspaceActivity,
	workspaceOutputIndex,
} from "@tedix/db/schema/workspace-feed";
import {
	organizationStorageDeletions,
	organizationStorageWrites,
} from "@tedix/db/schema/deletion-inventory";

const config = vi.hoisted(() => ({
	env: {} as { DB?: D1Database; WORKSPACE_RUNTIME?: WorkspaceOutputRuntime },
	background: [] as Promise<unknown>[],
}));
vi.mock("cloudflare:workers", () => ({
	env: config.env,
	waitUntil: (work: Promise<unknown>) => config.background.push(work),
}));
import * as storage from "./workspace-output-storage";

const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
	delete config.env.DB;
	delete config.env.WORKSPACE_RUNTIME;
});
const scope = { organizationId: "org-1", workspaceId: "workspace-1" };
const viewer = { userIds: ["user-1"] };

async function fixture(moved = true) {
	const coreSql = new DatabaseSync(":memory:");
	const objectSql = new DatabaseSync(":memory:");
	databases.push(coreSql, objectSql);
	for (const sql of databases) {
		sql.exec(
			"PRAGMA foreign_keys=OFF; CREATE TABLE organizations(id TEXT PRIMARY KEY); INSERT INTO organizations VALUES ('org-1');",
		);
		sql.exec(schemaDdl(osWorkspaces, osOutputs, osOutputRevisions));
	}
	coreSql.exec(
		schemaDdl(
			workspaceFeedLedger,
			workspaceFeedCursors,
			workspaceActivity,
			workspaceOutputIndex,
			osCollaborationProposals,
			osWorkspaceResources,
			organizationStorageDeletions,
			organizationStorageWrites,
		),
	);
	const coreD1 = createD1Facade(coreSql);
	config.env.DB = coreD1;
	const core = createDbQueryClient(coreD1);
	const tenant = createTenantStoreDb(createDurableSqliteFixture(objectSql));
	await core.insert(osWorkspaces).values({
		id: scope.workspaceId,
		organizationId: scope.organizationId,
		name: "Private scratch",
		visibility: "private",
		ownerUserId: "user-1",
		createdByKind: "user",
		createdById: "user-1",
	});
	if (moved)
		tenant
			.insert(osWorkspaces)
			.values((await core.select().from(osWorkspaces))[0]!)
			.run();
	config.env.WORKSPACE_RUNTIME = {
		transferOutput: async () => ({ ok: false, reason: "not_found" }),
		outputQuery: async <K extends OutputOperation>(
			bound: typeof scope,
			query: OutputQuery<K>,
		) => {
			return executeOutputQuery(tenant, bound, query);
		},
		refreshOutputProjection: async (bound, outputId) => {
			const output = await executeOutputQuery(tenant, bound, {
				op: "get",
				outputId,
			});
			if (!output?.currentRevisionId) {
				await retireWorkspaceOutputIndex(core, {
					organizationId: bound.organizationId,
					outputId,
				});
				return;
			}
			const revision = await executeOutputQuery(tenant, bound, {
				op: "revision",
				revisionId: output.currentRevisionId,
			});
			if (revision) await publishOutputProjection(core, output, revision);
		},
	};
	const output = {
		id: "output-1",
		...scope,
		title: "Scratch output",
		kind: "document" as const,
		status: "active" as const,
		currentRevisionId: "revision-1",
		createdByKind: "user" as const,
		createdById: "user-1",
		createdAt: "2026-11-08T12:00:00.000Z",
		updatedAt: "2026-11-08T12:00:00.000Z",
	};
	const revision = {
		id: "revision-1",
		organizationId: scope.organizationId,
		outputId: output.id,
		revision: 1,
		content: "",
		bodyR2Key: "fixture-body",
		contentSha256: "a".repeat(64),
		contentBytes: 10,
		accessEnvelope: '{"version":1,"sources":[]}',
		createdByKind: "user" as const,
		createdById: "user-1",
		createdAt: output.createdAt,
	};
	return { core, coreSql, objectSql, tenant, output, revision };
}

describe("workspace output storage authority", () => {
	it("reads the current file directly in its workspace and refuses stale or foreign files", async () => {
		const { core, coreSql, tenant, output, revision } = await fixture();
		await executeOutputQuery(tenant, scope, { op: "create", output, revision });
		// App slots already identify the workspace; feed publication need not have finished.
		coreSql.exec("DROP TABLE workspace_output_index");
		const params = { ...scope, outputId: output.id };
		expect(
			await storage.getOsOutputWithCurrentRevision(core, params),
		).toMatchObject({
			output: { id: output.id },
			revision: { id: revision.id },
		});
		expect(
			await storage.getOsOutputWithCurrentRevision(core, {
				...params,
				organizationId: "other-org",
			}),
		).toBeUndefined();
		expect(
			await storage.getOsOutputWithCurrentRevision(core, {
				...params,
				workspaceId: "other-workspace",
			}),
		).toBeUndefined();
		await tenant
			.update(osOutputs)
			.set({ currentRevisionId: "missing" })
			.where(eq(osOutputs.id, output.id));
		expect(
			await storage.getOsOutputWithCurrentRevision(core, params),
		).toBeUndefined();
		await tenant
			.update(osOutputs)
			.set({ currentRevisionId: revision.id, status: "archived" })
			.where(eq(osOutputs.id, output.id));
		expect(
			await storage.getOsOutputWithCurrentRevision(core, params),
		).toBeUndefined();
	});

	it("rejects missing runtime for object reads instead of returning shared content", async () => {
		const { core, output, revision } = await fixture(false);
		await d1Outputs.createOsOutput(core, scope, output, revision);
		delete config.env.WORKSPACE_RUNTIME;
		const params = {
			organizationId: scope.organizationId,
			outputId: output.id,
		};
		const reads = [
			() => storage.getOsOutput(core, params),
			() =>
				storage.getOsOutputRevision(core, {
					organizationId: scope.organizationId,
					revisionId: revision.id,
				}),
			() =>
				storage.getOsOutputRevisionByNumber(core, { ...params, revision: 1 }),
			() => storage.listOsOutputRevisions(core, params),
			() => storage.listOsOutputs(core, scope, viewer),
			() =>
				storage.getActiveSheetByTitle(core, { ...scope, title: output.title }),
		];
		for (const read of reads)
			await expect(read()).rejects.toThrow(
				"Workspace output runtime is unavailable",
			);
	});

	it.each(["missing-runtime", "missing-location"])(
		"refuses writes with %s without changing shared rows",
		async (state) => {
			const { core, tenant, output, revision } = await fixture(false);
			const created = await d1Outputs.createOsOutput(
				core,
				scope,
				output,
				revision,
			);
			if (state === "missing-runtime") delete config.env.WORKSPACE_RUNTIME;
			const params = {
				organizationId: scope.organizationId,
				outputId: output.id,
			};
			const writes: Array<() => Promise<unknown>> = [
				() =>
					storage.createOsOutputRevision(core, {
						...revision,
						id: "revision-2",
						expectedRevision: 1,
					}),
				() => storage.updateOsOutput(core, params, { title: "Changed" }),
				() => storage.deleteOsOutput(core, params),
			];
			if (state === "missing-runtime")
				writes.push(() =>
					storage.createOsOutput(core, scope, output, revision),
				);
			for (const write of writes)
				await expect(write()).rejects.toThrow(
					state === "missing-runtime"
						? "Workspace output runtime is unavailable"
						: "Workspace output location is missing",
				);
			expect(await d1Outputs.getOsOutput(core, params)).toEqual(created.output);
			expect(await core.select().from(osOutputRevisions)).toHaveLength(1);
			expect(await executeOutputQuery(tenant, scope, { op: "list" })).toEqual(
				[],
			);
		},
	);

	it("creates in the object, resolves from its index, and preserves CAS on browser edits", async () => {
		const { core, tenant, output, revision } = await fixture();
		await storage.createOsOutput(core, scope, output, revision);
		expect(
			await d1Outputs.getOsOutput(core, {
				organizationId: scope.organizationId,
				outputId: output.id,
			}),
		).toBeUndefined();
		expect(
			(
				await storage.getOsOutput(core, {
					organizationId: scope.organizationId,
					outputId: output.id,
				})
			)?.id,
		).toBe(output.id);
		expect(
			(await storage.listOsOutputs(core, scope, viewer)).map((row) => row.id),
		).toEqual([output.id]);
		expect(
			(
				await storage.updateOsOutput(
					core,
					{ organizationId: scope.organizationId, outputId: output.id },
					{ title: "Object edit" },
				)
			)?.title,
		).toBe("Object edit");
		const next = {
			...revision,
			id: "revision-2",
			contentSha256: "b".repeat(64),
			expectedRevision: 1,
		};
		expect((await storage.createOsOutputRevision(core, next)).ok).toBe(true);
		const refresh = vi.spyOn(
			config.env.WORKSPACE_RUNTIME!,
			"refreshOutputProjection",
		);
		expect(
			await storage.createOsOutputRevision(core, {
				...next,
				id: "revision-unchanged",
				expectedRevision: 2,
			}),
		).toMatchObject({ ok: true, revision: { id: next.id } });
		expect(refresh).not.toHaveBeenCalled();
		refresh.mockRestore();
		expect(
			await storage.createOsOutputRevision(core, {
				...next,
				id: "revision-stale",
				contentSha256: "c".repeat(64),
			}),
		).toEqual({ ok: false, reason: "revision_conflict" });
		expect(
			(
				await executeOutputQuery(tenant, scope, {
					op: "get",
					outputId: output.id,
				})
			)?.currentRevisionId,
		).toBe("revision-2");
		expect(
			(
				await storage.getOsOutputRevision(core, {
					organizationId: scope.organizationId,
					revisionId: "revision-2",
				})
			)?.accessEnvelope,
		).toBe(revision.accessEnvelope);
		expect(
			(
				await storage.listOsOutputRevisions(core, {
					organizationId: scope.organizationId,
					outputId: output.id,
				})
			).map((row) => row.revision),
		).toEqual([2, 1]);
	});

	it("does not list private object rows for a viewer without workspace access", async () => {
		const { core, tenant, output, revision } = await fixture();
		await executeOutputQuery(tenant, scope, { op: "create", output, revision });
		expect(
			await storage.listOsOutputs(core, scope, { userIds: ["other-user"] }),
		).toEqual([]);
	});

	it("deletes only the owning object despite a stale shared copy", async () => {
		const { core, tenant, output, revision } = await fixture();
		await d1Outputs.createOsOutput(core, scope, output, revision);
		await executeOutputQuery(tenant, scope, { op: "create", output, revision });
		const storedRevision = await executeOutputQuery(tenant, scope, {
			op: "revision",
			revisionId: revision.id,
		});
		await publishOutputProjection(core, output, storedRevision!);
		expect(
			await storage.deleteOsOutput(core, {
				organizationId: scope.organizationId,
				outputId: output.id,
			}),
		).toBe(true);
		expect(
			await storage.getOsOutput(core, {
				organizationId: scope.organizationId,
				outputId: output.id,
			}),
		).toBeUndefined();
		expect(
			await executeOutputQuery(tenant, scope, {
				op: "get",
				outputId: output.id,
			}),
		).toBeUndefined();
		expect(
			(
				await d1Outputs.getOsOutput(core, {
					organizationId: scope.organizationId,
					outputId: output.id,
				})
			)?.id,
		).toBe(output.id);
		expect(
			(await core.select().from(workspaceOutputIndex)).filter(
				(row) => row.isCurrent,
			),
		).toEqual([]);
	});

	it("rejects RPC row access through a different workspace scope", async () => {
		const { tenant, output, revision } = await fixture();
		await executeOutputQuery(tenant, scope, { op: "create", output, revision });
		await expect(
			executeOutputQuery(
				tenant,
				{ ...scope, workspaceId: "other-workspace" },
				{ op: "get", outputId: output.id },
			),
		).rejects.toThrow("outside this workspace");
		await expect(
			executeOutputQuery(tenant, scope, {
				op: "update",
				outputId: output.id,
				patch: { workspaceId: "other-workspace" },
			}),
		).rejects.toThrow("explicit transfer");
	});
});

async function collaborationFixture(moved = true) {
	const f = await fixture(moved);
	await executeOutputQuery(f.tenant, scope, {
		op: "create",
		output: f.output,
		revision: f.revision,
	});
	await publishOutputProjection(f.core, f.output, {
		...f.revision,
		note: null,
		skillId: null,
		skillRunId: null,
	});
	const proposal = await createOsCollaborationProposal(f.core, {
		id: "proposal-1",
		...scope,
		documentType: "output",
		documentId: f.output.id,
		baseRevisionId: f.revision.id,
		baseRevision: 1,
		content: "proposed bytes",
		status: "accepted",
		sourceKind: "agent_session",
		sourceId: "codex:author",
		createdByKind: "user",
		createdById: "user-1",
		sequence: 0,
	});
	const params = {
		organizationId: scope.organizationId,
		proposalId: proposal.id,
		expectedSequence: 0,
		revisionId: "request-revision",
		rationale: "Reviewed",
		evidenceRefs: "[]",
		mergedByKind: "user" as const,
		mergedById: "user-1",
		outputBody: {
			content: proposal.content,
			bodyR2Key: "proposal-body",
			contentSha256: "b".repeat(64),
			contentBytes: 14,
		},
	};
	return { ...f, proposal, params };
}

describe("object-first collaboration merge", () => {
	it("recovers a crash before the receipt without writing a second revision, even after a later edit", async () => {
		const f = await collaborationFixture();
		await expect(
			mergeOsCollaborationProposal(f.core, f.params, async (input) => {
				await storage.commitCollaborationOutput(input);
				throw new Error("crash before receipt");
			}),
		).rejects.toThrow("crash before receipt");
		expect((await getOsCollaborationProposal(f.core, f.params))?.status).toBe(
			"accepted",
		);
		await executeOutputQuery(f.tenant, scope, {
			op: "revise",
			params: {
				id: "later-revision",
				organizationId: scope.organizationId,
				outputId: f.output.id,
				expectedRevision: 2,
				bodyR2Key: "later-body",
				contentSha256: "c".repeat(64),
				contentBytes: 5,
				createdByKind: "user",
				createdById: "user-2",
			},
		});
		const result = await mergeOsCollaborationProposal(
			f.core,
			{ ...f.params, revisionId: "new-request-id" },
			storage.commitCollaborationOutput,
		);
		expect(result).toMatchObject({
			ok: true,
			revision: { id: f.proposal.id, revision: 2 },
		});
		expect(
			await mergeOsCollaborationProposal(
				f.core,
				f.params,
				storage.commitCollaborationOutput,
			),
		).toMatchObject({ ok: true, revision: { id: f.proposal.id } });
		expect(
			await executeOutputQuery(f.tenant, scope, {
				op: "history",
				outputId: f.output.id,
			}),
		).toHaveLength(3);
		expect(
			(
				await executeOutputQuery(f.tenant, scope, {
					op: "get",
					outputId: f.output.id,
				})
			)?.currentRevisionId,
		).toBe("later-revision");
	});

	it("refuses a stale base without changing the revision history or shared receipt", async () => {
		const f = await collaborationFixture();
		await executeOutputQuery(f.tenant, scope, {
			op: "revise",
			params: {
				id: "racing-revision",
				organizationId: scope.organizationId,
				outputId: f.output.id,
				expectedRevision: 1,
				bodyR2Key: "racing-body",
				contentSha256: "c".repeat(64),
				contentBytes: 5,
				createdByKind: "user",
				createdById: "user-2",
			},
		});
		expect(
			await mergeOsCollaborationProposal(
				f.core,
				f.params,
				storage.commitCollaborationOutput,
			),
		).toEqual({ ok: false, reason: "revision_conflict" });
		expect(
			await executeOutputQuery(f.tenant, scope, {
				op: "history",
				outputId: f.output.id,
			}),
		).toHaveLength(2);
		expect((await getOsCollaborationProposal(f.core, f.params))?.status).toBe(
			"accepted",
		);
	});
});

it("repairs a failed D1 receipt write without creating another object revision", async () => {
	const f = await collaborationFixture();
	f.coreSql
		.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE ON os_collaboration_proposals
		WHEN NEW.status = 'merged' BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;`);
	await expect(
		mergeOsCollaborationProposal(
			f.core,
			f.params,
			storage.commitCollaborationOutput,
		),
	).rejects.toMatchObject({
		cause: expect.objectContaining({ message: "receipt unavailable" }),
	});
	expect((await getOsCollaborationProposal(f.core, f.params))?.status).toBe(
		"accepted",
	);
	expect(
		await executeOutputQuery(f.tenant, scope, {
			op: "history",
			outputId: f.output.id,
		}),
	).toHaveLength(2);
	f.coreSql.exec("DROP TRIGGER fail_receipt");
	expect(
		await mergeOsCollaborationProposal(
			f.core,
			{ ...f.params, revisionId: "retry-id" },
			storage.commitCollaborationOutput,
		),
	).toMatchObject({
		ok: true,
		proposal: { status: "merged", resultRevisionId: f.proposal.id },
	});
	expect(
		await executeOutputQuery(f.tenant, scope, {
			op: "history",
			outputId: f.output.id,
		}),
	).toHaveLength(2);
	expect(await f.core.select().from(osOutputs)).toEqual([]);
	expect(await f.core.select().from(osOutputRevisions)).toEqual([]);
});

it("refuses different content for a previously committed proposal id", async () => {
	const f = await collaborationFixture();
	await mergeOsCollaborationProposal(
		f.core,
		f.params,
		storage.commitCollaborationOutput,
	);
	expect(
		await mergeOsCollaborationProposal(
			f.core,
			{
				...f.params,
				outputBody: { ...f.params.outputBody, contentSha256: "d".repeat(64) },
			},
			storage.commitCollaborationOutput,
		),
	).toEqual({ ok: false, reason: "revision_conflict" });
	expect(
		await executeOutputQuery(f.tenant, scope, {
			op: "history",
			outputId: f.output.id,
		}),
	).toHaveLength(2);
});
