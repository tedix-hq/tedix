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
import { readMarks } from "@tedix/db/schema/read-marks";

const config = vi.hoisted(() => ({
	env: {} as { DB?: D1Database; WORKSPACE_RUNTIME?: WorkspaceOutputRuntime },
	background: [] as Promise<unknown>[],
}));
vi.mock("cloudflare:workers", () => ({
	env: config.env,
	waitUntil: (work: Promise<unknown>) => config.background.push(work),
}));
import * as reads from "./workspace-output-storage-reads";
import * as storage from "./workspace-output-storage-writes";

const databases: DatabaseSync[] = [];
afterEach(async () => {
	await Promise.all(config.background.splice(0));
	for (const db of databases.splice(0)) db.close();
	delete config.env.DB;
	delete config.env.WORKSPACE_RUNTIME;
});
const scope = { organizationId: "org-1", workspaceId: "workspace-1" };
const viewer = { userIds: ["user-1"] };

async function fixture() {
	const coreSql = new DatabaseSync(":memory:");
	const objectSql = new DatabaseSync(":memory:");
	databases.push(coreSql, objectSql);
	for (const sql of databases) {
		sql.exec(
			"PRAGMA foreign_keys=OFF; CREATE TABLE organizations(id TEXT PRIMARY KEY); INSERT INTO organizations VALUES ('org-1');",
		);
		sql.exec(
			schemaDdl(
				osWorkspaces,
				osOutputs,
				osOutputRevisions,
				osWorkspaceResources,
			),
		);
	}
	coreSql.exec(
		schemaDdl(
			workspaceFeedLedger,
			workspaceFeedCursors,
			workspaceActivity,
			workspaceOutputIndex,
			osCollaborationProposals,
			organizationStorageDeletions,
			organizationStorageWrites,
			readMarks,
		),
	);
	const coreD1 = createD1Facade(coreSql);
	config.env.DB = coreD1;
	const core = createDbQueryClient(coreD1);
	const tenant = createTenantStoreDb(createDurableSqliteFixture(objectSql));
	const workspace = {
		id: scope.workspaceId,
		organizationId: scope.organizationId,
		name: "Private scratch",
		visibility: "private" as const,
		ownerUserId: "user-1",
		createdByKind: "user" as const,
		createdById: "user-1",
	};
	await core.insert(osWorkspaces).values(workspace);
	tenant.insert(osWorkspaces).values(workspace).run();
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
	const params = { organizationId: scope.organizationId, outputId: output.id };
	return { core, coreSql, tenant, output, revision, params };
}

describe("workspace output storage authority", () => {
	it("reads the current file directly in its workspace and refuses stale or foreign files", async () => {
		const { core, coreSql, tenant, output, revision } = await fixture();
		await executeOutputQuery(tenant, scope, { op: "create", output, revision });
		// App slots already identify the workspace; feed publication need not have finished.
		coreSql.exec("DROP TABLE workspace_output_index");
		const params = { ...scope, outputId: output.id };
		expect(
			await reads.getOsOutputWithCurrentRevision(core, params),
		).toMatchObject({
			output: { id: output.id },
			revision: { id: revision.id },
		});
		expect(
			await reads.getOsOutputWithCurrentRevision(core, {
				...params,
				organizationId: "other-org",
			}),
		).toBeUndefined();
		expect(
			await reads.getOsOutputWithCurrentRevision(core, {
				...params,
				workspaceId: "other-workspace",
			}),
		).toBeUndefined();
		await tenant
			.update(osOutputs)
			.set({ currentRevisionId: "missing" })
			.where(eq(osOutputs.id, output.id));
		expect(
			await reads.getOsOutputWithCurrentRevision(core, params),
		).toBeUndefined();
		await tenant
			.update(osOutputs)
			.set({ currentRevisionId: revision.id, status: "archived" })
			.where(eq(osOutputs.id, output.id));
		expect(
			await reads.getOsOutputWithCurrentRevision(core, params),
		).toBeUndefined();
	});

	it("does not read a stale shared copy when the runtime is unavailable", async () => {
		const { core, output, revision, params } = await fixture();
		const legacy = await d1Outputs.createOsOutput(
			core,
			scope,
			output,
			revision,
		);
		await publishOutputProjection(core, legacy.output, legacy.revision);
		delete config.env.WORKSPACE_RUNTIME;
		await expect(reads.getOsOutput(core, params)).rejects.toThrow(
			"Workspace output runtime is unavailable",
		);
	});

	it.each(["missing-runtime", "missing-location"])(
		"refuses writes with %s without changing shared rows",
		async (state) => {
			const { core, tenant, output, revision, params } = await fixture();
			const created = await d1Outputs.createOsOutput(
				core,
				scope,
				output,
				revision,
			);
			if (state === "missing-runtime") delete config.env.WORKSPACE_RUNTIME;
			const writes = [
				() =>
					storage.createOsOutputRevision(core, {
						...revision,
						id: "revision-2",
						expectedRevision: 1,
					}),
				() => storage.updateOsOutput(core, params, { title: "Changed" }),
				() => storage.deleteOsOutput(core, params),
			];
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

	it("resolves object writes from the index and preserves CAS on browser edits", async () => {
		const { core, output, revision, params } = await fixture();
		await storage.createOsOutput(core, scope, output, revision);
		expect(await d1Outputs.getOsOutput(core, params)).toBeUndefined();
		await storage.updateOsOutput(core, params, { title: "Object edit" });
		expect(await reads.getOsOutput(core, params)).toMatchObject({
			title: "Object edit",
		});
		expect(
			await reads.listOsOutputs(core, scope, { userIds: ["other-user"] }),
		).toEqual([]);
		expect(
			(await reads.listOsOutputs(core, scope, viewer)).map((row) => row.id),
		).toEqual([output.id]);
		const next = {
			...revision,
			id: "revision-2",
			bodyR2Key: "edited-body",
			contentSha256: "b".repeat(64),
			expectedRevision: 1,
		};
		expect((await storage.createOsOutputRevision(core, next)).ok).toBe(true);
		expect(
			await storage.createOsOutputRevision(core, {
				...next,
				id: "revision-unchanged",
				expectedRevision: 2,
			}),
		).toMatchObject({ ok: true, revision: { id: next.id } });
		expect(
			await storage.createOsOutputRevision(core, {
				...next,
				id: "revision-stale",
				contentSha256: "c".repeat(64),
			}),
		).toEqual({ ok: false, reason: "revision_conflict" });
		expect(await reads.getOsOutput(core, params)).toMatchObject({
			currentRevisionId: next.id,
		});
		const history = await reads.listOsOutputRevisions(core, params);
		expect(history.map((row) => row.id)).toEqual([next.id, revision.id]);
		const saved = await reads.getOsOutputRevision(core, {
			organizationId: scope.organizationId,
			revisionId: next.id,
		});
		expect(saved).toMatchObject({
			content: "",
			bodyR2Key: next.bodyR2Key,
			contentSha256: next.contentSha256,
			accessEnvelope: revision.accessEnvelope,
		});
	});

	it("deletes only the owning object despite a stale shared copy", async () => {
		const { core, tenant, output, revision, params } = await fixture();
		const legacy = await d1Outputs.createOsOutput(
			core,
			scope,
			output,
			revision,
		);
		await storage.createOsOutput(core, scope, output, revision);
		expect(await storage.deleteOsOutput(core, params)).toBe(true);
		expect(await reads.getOsOutput(core, params)).toBeUndefined();
		expect(
			await executeOutputQuery(tenant, scope, {
				op: "get",
				outputId: output.id,
			}),
		).toBeUndefined();
		expect(await d1Outputs.getOsOutput(core, params)).toEqual(legacy.output);
		expect(
			(await core.select().from(workspaceOutputIndex)).filter(
				(row) => row.isCurrent,
			),
		).toEqual([]);
	});

	it("refreshes the projection once per ensure, including the first create", async () => {
		const { core, output, revision } = await fixture();
		const refresh = vi.spyOn(
			config.env.WORKSPACE_RUNTIME!,
			"refreshOutputProjection",
		);
		await storage.ensureOsOutput(core, scope, output, revision);
		expect(refresh).toHaveBeenCalledTimes(1);
		await storage.ensureOsOutput(core, scope, output, revision);
		expect(refresh).toHaveBeenCalledTimes(2);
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

async function collaborationFixture() {
	const f = await fixture();
	await storage.createOsOutput(f.core, scope, f.output, f.revision);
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
	const mergeParams = {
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
	return { ...f, proposal, mergeParams };
}

describe("object-first collaboration merge", () => {
	it("repairs a failed D1 receipt after a later edit and rejects a changed replay digest", async () => {
		const { core, coreSql, revision, params, proposal, mergeParams } =
			await collaborationFixture();
		const merge = (input = mergeParams) =>
			mergeOsCollaborationProposal(
				core,
				input,
				storage.commitCollaborationOutput,
			);
		coreSql.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE ON os_collaboration_proposals
			WHEN NEW.status = 'merged' BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;`);
		await expect(merge()).rejects.toMatchObject({
			cause: expect.objectContaining({ message: "receipt unavailable" }),
		});
		expect(await getOsCollaborationProposal(core, mergeParams)).toMatchObject({
			status: "accepted",
		});
		coreSql.exec("DROP TRIGGER fail_receipt");

		const later = {
			...revision,
			id: "later-revision",
			expectedRevision: 2,
			bodyR2Key: "later-body",
			contentSha256: "c".repeat(64),
		};
		expect(await storage.createOsOutputRevision(core, later)).toMatchObject({
			ok: true,
		});
		expect(
			await merge({ ...mergeParams, revisionId: "retry-id" }),
		).toMatchObject({
			ok: true,
			proposal: { status: "merged", resultRevisionId: proposal.id },
			revision: {
				id: proposal.id,
				revision: 2,
				content: "",
				bodyR2Key: mergeParams.outputBody.bodyR2Key,
				contentSha256: mergeParams.outputBody.contentSha256,
			},
		});
		expect(await merge()).toMatchObject({
			ok: true,
			revision: { id: proposal.id },
		});
		expect(
			await merge({
				...mergeParams,
				outputBody: {
					...mergeParams.outputBody,
					contentSha256: "d".repeat(64),
				},
			}),
		).toEqual({ ok: false, reason: "revision_conflict" });
		expect(await reads.getOsOutput(core, params)).toMatchObject({
			currentRevisionId: later.id,
		});
		expect(
			(await reads.listOsOutputRevisions(core, params)).map((row) => row.id),
		).toEqual([later.id, proposal.id, revision.id]);
		expect(await d1Outputs.getOsOutput(core, params)).toBeUndefined();
		expect(await core.select().from(osOutputRevisions)).toEqual([]);
	});

	it("refuses a stale base without changing the revision history or shared receipt", async () => {
		const f = await collaborationFixture();
		const racing = {
			...f.revision,
			id: "racing-revision",
			expectedRevision: 1,
			bodyR2Key: "racing-body",
			contentSha256: "c".repeat(64),
		};
		expect(await storage.createOsOutputRevision(f.core, racing)).toMatchObject({
			ok: true,
		});
		expect(
			await mergeOsCollaborationProposal(
				f.core,
				f.mergeParams,
				storage.commitCollaborationOutput,
			),
		).toEqual({ ok: false, reason: "revision_conflict" });
		expect(
			(await reads.listOsOutputRevisions(f.core, f.params)).map(
				(row) => row.id,
			),
		).toEqual([racing.id, f.revision.id]);
		expect(
			await getOsCollaborationProposal(f.core, f.mergeParams),
		).toMatchObject({
			status: "accepted",
		});
	});
});
