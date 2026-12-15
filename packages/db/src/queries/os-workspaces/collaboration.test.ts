import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { workspaceOutputIndex } from "../../schema/workspace-feed";
import { schemaDdl } from "../../test/schema-ddl";
import { createD1Facade } from "../../test/d1-facade";
import { countOsAppDraftsFromElsewhere } from "./collaboration-app-edit";
import {
	createOsCollaborationProposal,
	getOsCollaborationProposal,
	listOsCollaborationProposals,
	updateOsCollaborationProposalPreview,
	takeOverOsAppDraft,
} from "./collaboration";
import { decideOsCollaborationProposal } from "./collaboration-decision";
import { mergeOsCollaborationProposal as mergeProposal } from "./collaboration-catch-up";
import { splitGadgetProposalContent } from "./collaboration-merge";

import { createDurableSqliteFixture } from "../../test/durable-sqlite-fixture";
import { createTenantStoreDb } from "../durable-sqlite/tenant-store";
import { mergeOsOutputProposal } from "../durable-sqlite/os-outputs";

const objectClients = new WeakMap<
	Parameters<typeof mergeProposal>[0],
	ReturnType<typeof createTenantStoreDb>
>();
async function mergeOsCollaborationProposal(
	db: Parameters<typeof mergeProposal>[0],
	params: Parameters<typeof mergeProposal>[1],
) {
	const proposal = await getOsCollaborationProposal(db, params);
	const content = proposal?.content ?? "";
	return mergeProposal(
		db,
		{
			...params,
			outputBody: params.outputBody ?? {
				content,
				contentSha256: createHash("sha256").update(content).digest("hex"),
				contentBytes: Buffer.byteLength(content),
				bodyR2Key: "fixture-body",
			},
		},
		(input) =>
			Promise.resolve(
				mergeOsOutputProposal(
					objectClients.get(db)!,
					{
						organizationId: input.proposal.organizationId,
						workspaceId: input.proposal.workspaceId,
					},
					input,
				),
			),
	);
}

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
		PRAGMA foreign_keys = ON;
		CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL);
		CREATE TABLE os_workspaces (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			description TEXT,
			status TEXT NOT NULL DEFAULT 'active',
			source_blueprint_id TEXT,
			source_blueprint_revision_id TEXT,
			created_by_kind TEXT NOT NULL,
			created_by_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE os_gadgets (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			workspace_id TEXT NOT NULL REFERENCES os_workspaces(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			description TEXT,
			status TEXT NOT NULL DEFAULT 'active',
			current_revision_id TEXT,
			has_runtime_triggers INTEGER NOT NULL DEFAULT 0,
			has_work_navigation INTEGER NOT NULL DEFAULT 0,
			trigger_enabled TEXT NOT NULL DEFAULT '{}',
			created_by_kind TEXT NOT NULL,
			created_by_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE os_gadget_revisions (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			gadget_id TEXT NOT NULL REFERENCES os_gadgets(id) ON DELETE CASCADE,
			revision INTEGER NOT NULL,
			manifest TEXT NOT NULL,
			source_artifact_ref TEXT,
			created_by_kind TEXT NOT NULL,
			created_by_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			UNIQUE (gadget_id, revision)
		);
		CREATE TABLE os_gadget_code (
			revision_id TEXT PRIMARY KEY NOT NULL REFERENCES os_gadget_revisions(id) ON DELETE CASCADE,
			organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			gadget_id TEXT NOT NULL REFERENCES os_gadgets(id) ON DELETE CASCADE,
			files TEXT NOT NULL,
			code_length INTEGER NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			files_sha256 TEXT
		);
		CREATE TABLE os_gadget_code_blobs (
			organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			sha256 TEXT NOT NULL,
			files TEXT NOT NULL,
			code_length INTEGER NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			PRIMARY KEY (organization_id, sha256)
		);
		CREATE TABLE os_outputs (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			workspace_id TEXT,
			kind TEXT NOT NULL,
			title TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			current_revision_id TEXT,
			pinned_at TEXT,
			folder_path TEXT,
			created_by_kind TEXT NOT NULL,
			created_by_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE os_output_revisions (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			output_id TEXT NOT NULL REFERENCES os_outputs(id) ON DELETE CASCADE,
			revision INTEGER NOT NULL,
			content TEXT NOT NULL,
			note TEXT,
			created_by_kind TEXT NOT NULL,
			created_by_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			skill_run_id TEXT,
			skill_id TEXT,
			agent_turn_id TEXT,
			access_envelope TEXT,
			content_sha256 TEXT,
			content_bytes INTEGER,
			body_r2_key TEXT,
			UNIQUE (output_id, revision)
		);
		CREATE TABLE os_gadget_executions (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL,
			run_id TEXT,
			resource_access_envelope TEXT
		);
		CREATE TABLE os_collaboration_proposals (
			id TEXT PRIMARY KEY NOT NULL,
			organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
			workspace_id TEXT NOT NULL REFERENCES os_workspaces(id) ON DELETE CASCADE,
			document_type TEXT NOT NULL,
			document_id TEXT NOT NULL,
			base_revision_id TEXT NOT NULL,
			base_revision INTEGER NOT NULL,
			status TEXT NOT NULL DEFAULT 'open',
			source_kind TEXT NOT NULL,
			source_id TEXT NOT NULL,
			source_attestation_version INTEGER,
			content TEXT NOT NULL,
			sequence INTEGER NOT NULL DEFAULT 0,
			created_by_kind TEXT NOT NULL,
			created_by_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			decision_rationale TEXT,
			decision_evidence_refs TEXT NOT NULL DEFAULT '[]',
			decided_by_kind TEXT,
			decided_by_id TEXT,
			decided_at TEXT,
			merge_rationale TEXT,
			merge_evidence_refs TEXT NOT NULL DEFAULT '[]',
			merged_by_kind TEXT,
			merged_by_id TEXT,
			merged_at TEXT,
			result_revision_id TEXT,
			result_revision INTEGER
		);
		INSERT INTO organizations (id) VALUES ('org-1'), ('org-2');
		INSERT INTO os_workspaces VALUES (
			'ws-1', 'org-1', 'Ops room', NULL, 'active', NULL, NULL,
			'user', 'u-1', '2026-08-17T10:00:00.000Z', '2026-08-17T10:00:00.000Z'
		);
		INSERT INTO os_outputs (id, organization_id, workspace_id, kind, title, status, current_revision_id, created_by_kind, created_by_id, created_at, updated_at) VALUES (
			'out-1', 'org-1', 'ws-1', 'document', 'Brief', 'active', 'out-rev-1',
			'user', 'u-1', '2026-08-17T10:00:00.000Z', '2026-08-17T10:00:00.000Z'
		);
		INSERT INTO os_output_revisions (id, organization_id, output_id, revision, content, note, created_by_kind, created_by_id, created_at, skill_run_id, skill_id, access_envelope) VALUES (
			'out-rev-1', 'org-1', 'out-1', 1,
			'{"kind":"document","blocks":[]}', NULL,
			'user', 'u-1', '2026-08-17T10:00:00.000Z',
			NULL, NULL, '{"version":1,"sources":[]}'
		);
		INSERT INTO os_gadgets (id, organization_id, workspace_id, name, description, status, current_revision_id, created_by_kind, created_by_id, created_at, updated_at) VALUES (
			'gadget-1', 'org-1', 'ws-1', 'Report', NULL, 'active', 'gadget-rev-1',
			'user', 'u-1', '2026-08-17T10:00:00.000Z', '2026-08-17T10:00:00.000Z'
		);
		INSERT INTO os_gadget_revisions VALUES (
			'gadget-rev-1', 'org-1', 'gadget-1', 1,
			'{"entry":"main.tsx","capabilities":[]}', NULL,
			'user', 'u-1', '2026-08-17T10:00:00.000Z'
		);
	`);
	sqlite.exec(schemaDdl(workspaceOutputIndex));
	sqlite.exec(`
		INSERT INTO workspace_output_index (id, organization_id, workspace_id, output_id, revision, revision_id, is_current, output_kind, title, status, output_created_by_kind, output_created_by_id, output_created_at, revision_created_by_kind, revision_created_by_id, revision_created_at, updated_at, access_envelope)
		VALUES ('out-1:1', 'org-1', 'ws-1', 'out-1', 1, 'out-rev-1', 1, 'document', 'Brief', 'active', 'user', 'u-1', '2026-08-17', 'user', 'u-1', '2026-08-17', '2026-08-17', '{"version":1,"sources":[]}');
	`);
	const db = createDbQueryClient(createD1Facade(sqlite));
	objectClients.set(
		db,
		createTenantStoreDb(createDurableSqliteFixture(sqlite)),
	);
	return { sqlite, db };
}

const createdAt = "2026-08-17T10:05:00.000Z";

async function seedProposal(
	db: ReturnType<typeof fixture>["db"],
	overrides: Record<string, unknown> = {},
) {
	return createOsCollaborationProposal(db, {
		id: "proposal-1",
		organizationId: "org-1",
		workspaceId: "ws-1",
		documentType: "output",
		documentId: "out-1",
		baseRevisionId: "out-rev-1",
		baseRevision: 1,
		status: "open",
		sourceKind: "agent_session",
		sourceId: "codex:session-1",
		sourceAttestationVersion: 1,
		content:
			'{"kind":"document","blocks":[{"type":"paragraph","text":"draft"}]}',
		sequence: 0,
		createdByKind: "external_agent",
		createdById: "ada-coding-agents",
		createdAt,
		updatedAt: createdAt,
		...overrides,
	});
}

const decision = {
	organizationId: "org-1",
	proposalId: "proposal-1",
	expectedSequence: 1,
	rationale: "Reviewed against the live human draft",
	evidenceRefs: '["canvas://review/1"]',
	decidedByKind: "user" as const,
	decidedById: "u-1",
};

describe("OS collaboration proposals", () => {
	it("counts only pending app drafts in scope outside this chat, including an editor with the same source ID", async () => {
		const { db, sqlite } = fixture();
		sqlite.exec(`INSERT INTO os_workspaces
			SELECT 'ws-2', organization_id, name, description, status,
				source_blueprint_id, source_blueprint_revision_id, created_by_kind,
				created_by_id, created_at, updated_at FROM os_workspaces WHERE id = 'ws-1'`);
		for (const [id, overrides] of [
			["own", { sourceKind: "chat", sourceId: "chat-1" }],
			["other", { sourceKind: "chat", sourceId: "chat-2" }],
			[
				"editor",
				{ sourceKind: "user", sourceId: "chat-1", status: "accepted" },
			],
			["rejected", { status: "rejected" }],
			["merged", { status: "merged" }],
			["output", { documentType: "output" }],
			["other-app", { documentId: "gadget-2" }],
			["other-org", { organizationId: "org-2" }],
			["other-workspace", { workspaceId: "ws-2" }],
		] as const) {
			await seedProposal(db, {
				id,
				documentType: "gadget",
				documentId: "gadget-1",
				...overrides,
			});
		}
		const scope = {
			organizationId: "org-1",
			workspaceId: "ws-1",
			gadgetId: "gadget-1",
		};
		expect(
			await countOsAppDraftsFromElsewhere(db, {
				...scope,
				conversationId: "chat-1",
			}),
		).toBe(2);
		expect(await countOsAppDraftsFromElsewhere(db, scope)).toBe(3);
	});

	it.each([
		"DELETE FROM workspace_output_index",
		"UPDATE workspace_output_index SET organization_id = 'org-2'",
		"UPDATE workspace_output_index SET workspace_id = 'other-workspace'",
		"UPDATE workspace_output_index SET output_id = 'other-output'",
		"UPDATE workspace_output_index SET revision = 2",
		"UPDATE workspace_output_index SET revision_id = 'other-revision'",
	])(
		"refuses an absent or mismatched indexed base without falling back: %s",
		async (change) => {
			const { db, sqlite } = fixture();
			await seedProposal(db, { status: "accepted" });
			sqlite.exec(change);
			expect(
				await mergeOsCollaborationProposal(db, {
					organizationId: "org-1",
					proposalId: "proposal-1",
					expectedSequence: 0,
					revisionId: "out-rev-2",
					rationale: "Reviewed",
					evidenceRefs: "[]",
					mergedByKind: "user",
					mergedById: "u-1",
				}),
			).toEqual({ ok: false, reason: "revision_conflict" });
			expect(
				sqlite.prepare("SELECT count(*) AS n FROM os_output_revisions").get(),
			).toEqual({ n: 1 });
			expect(
				(
					await getOsCollaborationProposal(db, {
						organizationId: "org-1",
						proposalId: "proposal-1",
					})
				)?.status,
			).toBe("accepted");
		},
	);

	it("streams sequence-CAS previews, freezes them on acceptance, and scopes reads", async () => {
		const { db } = fixture();
		await seedProposal(db);
		const preview = await updateOsCollaborationProposalPreview(db, {
			organizationId: "org-1",
			proposalId: "proposal-1",
			expectedSequence: 0,
			content:
				'{"kind":"document","blocks":[{"type":"paragraph","text":"preview 1"}]}',
			sourceKind: "agent_session",
			sourceId: "codex:session-1",
		});
		expect(preview).toMatchObject({ sequence: 1, status: "open" });
		expect(
			await updateOsCollaborationProposalPreview(db, {
				organizationId: "org-1",
				proposalId: "proposal-1",
				expectedSequence: 0,
				content: "{}",
				sourceKind: "agent_session",
				sourceId: "codex:session-1",
			}),
		).toBeUndefined();

		const accepted = await decideOsCollaborationProposal(db, {
			...decision,
			decision: "accepted",
		});
		expect(accepted).toMatchObject({ status: "accepted", sequence: 1 });
		expect(
			await updateOsCollaborationProposalPreview(db, {
				organizationId: "org-1",
				proposalId: "proposal-1",
				expectedSequence: 1,
				content: "{}",
				sourceKind: "agent_session",
				sourceId: "codex:session-1",
			}),
		).toBeUndefined();
		expect(await listOsCollaborationProposals(db, "org-1")).toHaveLength(1);
		expect(await listOsCollaborationProposals(db, "org-2")).toHaveLength(0);
		expect(
			await getOsCollaborationProposal(db, {
				organizationId: "org-2",
				proposalId: "proposal-1",
			}),
		).toBeUndefined();
	});

	it("keeps rejected previews non-canonical", async () => {
		const { db, sqlite } = fixture();
		await seedProposal(db);
		const rejected = await decideOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 0,
			decision: "rejected",
		});
		expect(rejected).toMatchObject({ status: "rejected" });
		expect(
			await mergeOsCollaborationProposal(db, {
				organizationId: "org-1",
				proposalId: "proposal-1",
				expectedSequence: 0,
				revisionId: "out-rev-2",
				rationale: "must not merge",
				evidenceRefs: "[]",
				mergedByKind: "user",
				mergedById: "u-1",
			}),
		).toEqual({ ok: false, reason: "proposal_conflict" });
		expect(
			sqlite
				.prepare("SELECT current_revision_id FROM os_outputs WHERE id = ?")
				.get("out-1"),
		).toEqual({ current_revision_id: "out-rev-1" });
		expect(
			sqlite.prepare("SELECT count(*) AS count FROM os_output_revisions").get(),
		).toEqual({ count: 1 });
	});

	it("commits an accepted output revision before recording the proposal receipt", async () => {
		const { db, sqlite } = fixture();
		const proposal = await seedProposal(db);
		await decideOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 0,
			decision: "accepted",
		});
		const merged = await mergeOsCollaborationProposal(db, {
			organizationId: "org-1",
			proposalId: "proposal-1",
			expectedSequence: 0,
			revisionId: "out-rev-2",
			rationale: "Human approved final preview",
			outputBody: {
				content: proposal.content,
				contentSha256: "a".repeat(64),
				contentBytes: new TextEncoder().encode(proposal.content).byteLength,
				bodyR2Key: `os-output-revisions/v1/org-1/${"a".repeat(64)}.gz`,
			},
			evidenceRefs: '["canvas://review/2"]',
			mergedByKind: "user",
			mergedById: "u-1",
		});
		expect(merged).toMatchObject({
			ok: true,
			proposal: { status: "merged", resultRevision: 2 },
			revision: {
				id: "proposal-1",
				revision: 2,
				contentSha256: "a".repeat(64),
				contentBytes: new TextEncoder().encode(proposal.content).byteLength,
				bodyR2Key: `os-output-revisions/v1/org-1/${"a".repeat(64)}.gz`,
			},
		});
		expect(
			sqlite
				.prepare("SELECT current_revision_id FROM os_outputs WHERE id = ?")
				.get("out-1"),
		).toEqual({ current_revision_id: "proposal-1" });
		expect(
			sqlite.prepare("SELECT count(*) AS count FROM os_output_revisions").get(),
		).toEqual({ count: 2 });
		// The merged revision credits the agent session that authored the bytes,
		// not the operator who approved them — the operator is already created_by.
		// This proposal's source is an agent_session, not a run, so no producing
		// run is claimed.
		expect(
			sqlite
				.prepare(
					"SELECT skill_run_id, skill_id, created_by_id FROM os_output_revisions WHERE id = ?",
				)
				.get("proposal-1"),
		).toEqual({ skill_run_id: null, skill_id: null, created_by_id: "u-1" });
	});

	it("credits the producing run when the merged proposal came from one", async () => {
		const { sqlite, db } = fixture();
		await seedProposal(db, {
			sourceKind: "run",
			sourceId: "9f1e2d3c-4b5a-4697-8899-aabbccddeeff",
		});
		await decideOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 0,
			decision: "accepted",
		});
		const merged = await mergeOsCollaborationProposal(db, {
			organizationId: "org-1",
			proposalId: "proposal-1",
			expectedSequence: 0,
			revisionId: "out-rev-2",
			rationale: "Human approved the agent run's output",
			evidenceRefs: '["canvas://review/2"]',
			mergedByKind: "user",
			mergedById: "u-1",
		});
		expect(merged.ok).toBe(true);
		expect(
			sqlite
				.prepare(
					"SELECT skill_run_id, created_by_id FROM os_output_revisions WHERE id = ?",
				)
				.get("proposal-1"),
		).toEqual({
			skill_run_id: "9f1e2d3c-4b5a-4697-8899-aabbccddeeff",
			created_by_id: "u-1",
		});
	});

	it.each([
		{
			label: "legacy run",
			sourceKind: "run" as const,
			sourceId: "9f1e2d3c-4b5a-4697-8899-aabbccddeeff",
			sourceAttestationVersion: null,
		},
		{
			label: "attested agent session",
			sourceKind: "agent_session" as const,
			sourceId: "codex:session-1",
			sourceAttestationVersion: 1,
		},
	])(
		"makes $label lineage unshareable without a producer envelope",
		async (source) => {
			const { sqlite, db } = fixture();
			const runId = "9f1e2d3c-4b5a-4697-8899-aabbccddeeff";
			const baseEnvelope = JSON.stringify({
				version: 1,
				sources: [
					{
						workspaceResourceId: "11111111-1111-4111-8111-111111111111",
						workspaceId: "22222222-2222-4222-8222-222222222222",
						providerId: "google-drive",
						resourceType: "document",
						providerResourceId: "doc-base",
						connectionScope: "tenant",
						requiredScopes: ["documents.read"],
						operations: ["read"],
					},
				],
			});
			sqlite
				.prepare(
					"UPDATE workspace_output_index SET access_envelope = ? WHERE revision_id = ?",
				)
				.run(baseEnvelope, "out-rev-1");
			sqlite
				.prepare("INSERT INTO os_gadget_executions VALUES (?, ?, ?, ?)")
				.run("exec-legacy", "org-1", runId, '{"version":1,"sources":[]}');
			await seedProposal(db, source);
			await decideOsCollaborationProposal(db, {
				...decision,
				expectedSequence: 0,
				decision: "accepted",
			});
			const merged = await mergeOsCollaborationProposal(db, {
				organizationId: "org-1",
				proposalId: "proposal-1",
				expectedSequence: 0,
				revisionId: "out-rev-2",
				rationale: "Legacy content reviewed without producer attestation",
				evidenceRefs: "[]",
				mergedByKind: "user",
				mergedById: "u-1",
			});
			expect(merged).toMatchObject({
				ok: true,
				revision: { skillRunId: null, accessEnvelope: null },
			});
		},
	);

	it("merges base and producing-run access lineage", async () => {
		const { sqlite, db } = fixture();
		const baseSource = {
			workspaceResourceId: "11111111-1111-4111-8111-111111111111",
			workspaceId: "22222222-2222-4222-8222-222222222222",
			providerId: "google-drive",
			resourceType: "document",
			providerResourceId: "doc-1",
			connectionScope: "tenant",
			requiredScopes: ["documents.read"],
			operations: ["read"],
		};
		const producerSource = {
			...baseSource,
			workspaceResourceId: "33333333-3333-4333-8333-333333333333",
			providerResourceId: "doc-2",
		};
		sqlite
			.prepare(
				"UPDATE workspace_output_index SET access_envelope = ? WHERE revision_id = ?",
			)
			.run(JSON.stringify({ version: 1, sources: [baseSource] }), "out-rev-1");
		sqlite
			.prepare("INSERT INTO os_gadget_executions VALUES (?, ?, ?, ?)")
			.run(
				"exec-1",
				"org-1",
				"9f1e2d3c-4b5a-4697-8899-aabbccddeeff",
				JSON.stringify({ version: 1, sources: [producerSource] }),
			);
		await seedProposal(db, {
			sourceKind: "run",
			sourceId: "9f1e2d3c-4b5a-4697-8899-aabbccddeeff",
		});
		await decideOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 0,
			decision: "accepted",
		});
		const merged = await mergeOsCollaborationProposal(db, {
			organizationId: "org-1",
			proposalId: "proposal-1",
			expectedSequence: 0,
			revisionId: "out-rev-2",
			rationale: "Reviewed",
			evidenceRefs: "[]",
			mergedByKind: "user",
			mergedById: "u-1",
		});
		expect(merged.ok).toBe(true);
		const row = sqlite
			.prepare("SELECT access_envelope FROM os_output_revisions WHERE id = ?")
			.get("proposal-1") as { access_envelope: string };
		expect(JSON.parse(row.access_envelope)).toEqual({
			version: 1,
			sources: [baseSource, producerSource],
		});
	});

	it("fails closed for duplicate same-org run receipts and ignores foreign-org rows", async () => {
		const { sqlite, db } = fixture();
		const runId = "9f1e2d3c-4b5a-4697-8899-aabbccddeeff";
		const envelope = '{"version":1,"sources":[]}';
		sqlite
			.prepare("INSERT INTO os_gadget_executions VALUES (?, ?, ?, ?)")
			.run("foreign", "org-2", runId, "malformed-foreign-envelope");
		sqlite
			.prepare("INSERT INTO os_gadget_executions VALUES (?, ?, ?, ?)")
			.run("same-1", "org-1", runId, envelope);
		await seedProposal(db, { sourceKind: "run", sourceId: runId });
		await decideOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 0,
			decision: "accepted",
		});
		const first = await mergeOsCollaborationProposal(db, {
			organizationId: "org-1",
			proposalId: "proposal-1",
			expectedSequence: 0,
			revisionId: "out-rev-2",
			rationale: "Foreign receipt must not participate",
			evidenceRefs: "[]",
			mergedByKind: "user",
			mergedById: "u-1",
		});
		expect(first).toMatchObject({
			ok: true,
			revision: { accessEnvelope: envelope },
		});

		const secondFixture = fixture();
		secondFixture.sqlite
			.prepare(
				"INSERT INTO os_gadget_executions VALUES (?, ?, ?, ?), (?, ?, ?, ?)",
			)
			.run(
				"duplicate-1",
				"org-1",
				runId,
				envelope,
				"duplicate-2",
				"org-1",
				runId,
				envelope,
			);
		await seedProposal(secondFixture.db, {
			sourceKind: "run",
			sourceId: runId,
		});
		await decideOsCollaborationProposal(secondFixture.db, {
			...decision,
			expectedSequence: 0,
			decision: "accepted",
		});
		const ambiguous = await mergeOsCollaborationProposal(secondFixture.db, {
			organizationId: "org-1",
			proposalId: "proposal-1",
			expectedSequence: 0,
			revisionId: "out-rev-2",
			rationale: "Ambiguous producer",
			evidenceRefs: "[]",
			mergedByKind: "user",
			mergedById: "u-1",
		});
		expect(ambiguous).toMatchObject({
			ok: true,
			revision: { accessEnvelope: null },
		});
	});

	it("refuses a stale object base without writing a revision or receipt", async () => {
		const { db, sqlite } = fixture();
		await seedProposal(db);
		await decideOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 0,
			decision: "accepted",
		});
		sqlite.exec(`
			INSERT INTO os_output_revisions (id, organization_id, output_id, revision, content, note, created_by_kind, created_by_id, created_at, skill_run_id, skill_id, access_envelope) VALUES (
				'out-racing-rev', 'org-1', 'out-1', 2,
				'{"kind":"document","blocks":[]}', 'human race',
				'user', 'u-2', '2026-08-17T10:10:00.000Z',
				NULL, NULL, '{"version":1,"sources":[]}'
			);
			UPDATE os_outputs SET current_revision_id = 'out-racing-rev' WHERE id = 'out-1';
		`);
		const merged = await mergeOsCollaborationProposal(db, {
			organizationId: "org-1",
			proposalId: "proposal-1",
			expectedSequence: 0,
			revisionId: "out-rev-2",
			rationale: "stale attempt",
			evidenceRefs: "[]",
			mergedByKind: "user",
			mergedById: "u-1",
		});
		expect(merged).toEqual({ ok: false, reason: "revision_conflict" });
		expect(
			sqlite
				.prepare("SELECT status FROM os_collaboration_proposals WHERE id = ?")
				.get("proposal-1"),
		).toEqual({ status: "accepted" });
		expect(
			sqlite.prepare("SELECT id FROM os_output_revisions ORDER BY id").all(),
		).toEqual([{ id: "out-racing-rev" }, { id: "out-rev-1" }]);
	});

	it("uses the same fenced merge path for gadget manifests", async () => {
		const { db, sqlite } = fixture();
		await seedProposal(db, {
			documentType: "gadget",
			documentId: "gadget-1",
			baseRevisionId: "gadget-rev-1",
			content: '{"entry":"proposal.tsx","capabilities":[]}',
		});
		await decideOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 0,
			decision: "accepted",
		});
		const merged = await mergeOsCollaborationProposal(db, {
			organizationId: "org-1",
			proposalId: "proposal-1",
			expectedSequence: 0,
			revisionId: "gadget-rev-2",
			rationale: "Manifest reviewed",
			evidenceRefs: "[]",
			mergedByKind: "user",
			mergedById: "u-1",
		});
		expect(merged).toMatchObject({
			ok: true,
			revision: { id: "gadget-rev-2", revision: 2 },
		});
		expect(
			sqlite
				.prepare("SELECT current_revision_id FROM os_gadgets WHERE id = ?")
				.get("gadget-1"),
		).toEqual({ current_revision_id: "gadget-rev-2" });
		expect(
			sqlite
				.prepare("SELECT manifest FROM os_gadget_revisions WHERE id = ?")
				.get("gadget-rev-2"),
		).toEqual({ manifest: '{"entry":"proposal.tsx","capabilities":[]}' });
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM os_gadget_code").get(),
		).toEqual({ n: 0 });
	});

	it("merges a runtime app draft into a revision and a separate code row", async () => {
		const { db, sqlite } = fixture();
		const manifest = {
			entry: "tedix:runtime/v1",
			capabilities: [],
			config: { triggers: [] },
		};
		const files = {
			"server.js": "export class App {}",
			"client.js": "render()",
		};
		await seedProposal(db, {
			documentType: "gadget",
			documentId: "gadget-1",
			baseRevisionId: "gadget-rev-1",
			content: JSON.stringify({ manifest, files }),
		});
		await decideOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 0,
			decision: "accepted",
		});
		const merged = await mergeOsCollaborationProposal(db, {
			organizationId: "org-1",
			proposalId: "proposal-1",
			expectedSequence: 0,
			revisionId: "gadget-rev-2",
			rationale: "Draft reviewed",
			evidenceRefs: "[]",
			mergedByKind: "user",
			mergedById: "u-1",
		});
		expect(merged).toMatchObject({
			ok: true,
			revision: { id: "gadget-rev-2", revision: 2 },
		});
		expect(
			sqlite
				.prepare("SELECT manifest FROM os_gadget_revisions WHERE id = ?")
				.get("gadget-rev-2"),
		).toEqual({ manifest: JSON.stringify(manifest) });
		expect(
			sqlite
				.prepare(
					"SELECT has_runtime_triggers FROM os_gadgets WHERE id = 'gadget-1'",
				)
				.get(),
		).toEqual({ has_runtime_triggers: 1 });
		expect(
			sqlite
				.prepare(
					"SELECT c.gadget_id, c.files AS inline_files, b.files, c.code_length FROM os_gadget_code c JOIN os_gadget_code_blobs b ON b.organization_id = c.organization_id AND b.sha256 = c.files_sha256 WHERE c.revision_id = ?",
				)
				.get("gadget-rev-2"),
		).toEqual({
			gadget_id: "gadget-1",
			inline_files: "",
			files: JSON.stringify(files),
			code_length: 27,
		});
	});

	it("keeps a blueprint pin server-set and moves it only forward", async () => {
		const { db, sqlite } = fixture();
		const [older, pinned] = [crypto.randomUUID(), crypto.randomUUID()];
		sqlite.exec(`
			ALTER TABLE os_gadgets ADD COLUMN source_blueprint_revision_id TEXT;
			CREATE TABLE os_blueprint_revisions (
				id TEXT PRIMARY KEY NOT NULL, organization_id TEXT NOT NULL,
				blueprint_id TEXT NOT NULL, revision INTEGER NOT NULL,
				published_at TEXT
			);
			INSERT INTO os_blueprint_revisions VALUES
				('${older}', 'org-1', 'bp-1', 1, '2026-11-01'),
				('${pinned}', 'org-1', 'bp-1', 2, '2026-11-02');
			UPDATE os_workspaces SET source_blueprint_id = 'bp-1',
				source_blueprint_revision_id = '${older}';
			UPDATE os_gadgets SET source_blueprint_revision_id = '${pinned}';
		`);
		const manifest = { entry: "tedix:runtime/v1", capabilities: [] };
		const files = { "server.js": "export class App {}", "client.js": "" };
		await seedProposal(db, {
			documentType: "gadget",
			documentId: "gadget-1",
			baseRevisionId: "gadget-rev-1",
			content: JSON.stringify({ manifest, files }),
		});
		// An ordinary draft edit cannot add a pin.
		const edited = await updateOsCollaborationProposalPreview(db, {
			organizationId: "org-1",
			proposalId: "proposal-1",
			expectedSequence: 0,
			sourceKind: "agent_session",
			sourceId: "codex:session-1",
			content: JSON.stringify({
				manifest,
				files,
				sourceBlueprintRevisionId: older,
			}),
		});
		expect(JSON.parse(edited!.content)).toEqual({ manifest, files });
		// A draft prepared from an older release applies but keeps the newer pin.
		sqlite
			.prepare("UPDATE os_collaboration_proposals SET content = ?")
			.run(
				JSON.stringify({ manifest, files, sourceBlueprintRevisionId: older }),
			);
		await decideOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 1,
			decision: "accepted",
		});
		expect(
			await mergeOsCollaborationProposal(db, {
				organizationId: "org-1",
				proposalId: "proposal-1",
				expectedSequence: 1,
				revisionId: "gadget-rev-2",
				rationale: "Old release reviewed",
				evidenceRefs: "[]",
				mergedByKind: "user",
				mergedById: "u-1",
			}),
		).toMatchObject({ ok: true });
		expect(
			sqlite
				.prepare(
					"SELECT current_revision_id, source_blueprint_revision_id AS pin FROM os_gadgets",
				)
				.get(),
		).toEqual({ current_revision_id: "gadget-rev-2", pin: pinned });
	});

	it("splits a draft from a bare manifest without trusting either", () => {
		expect(splitGadgetProposalContent('{"entry":"main.tsx"}')).toEqual({
			manifest: '{"entry":"main.tsx"}',
			code: null,
		});
		expect(splitGadgetProposalContent("not json")).toEqual({
			manifest: "not json",
			code: null,
		});
		expect(
			splitGadgetProposalContent('{"manifest":{"entry":"x"},"files":"nope"}'),
		).toEqual({
			manifest: '{"manifest":{"entry":"x"},"files":"nope"}',
			code: null,
		});
		expect(
			splitGadgetProposalContent(
				'{"manifest":{"entry":"x"},"files":{"server.js":"ab","client.js":"c"}}',
			),
		).toEqual({
			manifest: '{"entry":"x"}',
			code: { files: '{"server.js":"ab","client.js":"c"}', codeLength: 3 },
		});
	});
});

const appManifest = {
	entry: "tedix:runtime/v1",
	capabilities: [],
	config: { version: 1, settings: {} },
};
const appFiles = {
	"server.js": "server-v1",
	"client.js": "client-v1",
	"old.txt": "old",
};

function recordAppRevision(
	sqlite: DatabaseSync,
	revision: number,
	files: Record<string, string>,
	manifest = appManifest,
) {
	const id = `gadget-rev-${revision}`;
	if (revision === 1) {
		sqlite
			.prepare("UPDATE os_gadget_revisions SET manifest = ? WHERE id = ?")
			.run(JSON.stringify(manifest), id);
	} else {
		sqlite
			.prepare(
				"INSERT INTO os_gadget_revisions VALUES (?, 'org-1', 'gadget-1', ?, ?, NULL, 'user', 'u-1', '2026-11-16')",
			)
			.run(id, revision, JSON.stringify(manifest));
	}
	const text = JSON.stringify(files);
	sqlite
		.prepare(
			"INSERT INTO os_gadget_code_blobs VALUES ('org-1', ?, ?, ?, '2026-11-16')",
		)
		.run(id, text, text.length);
	sqlite
		.prepare(
			"INSERT INTO os_gadget_code VALUES (?, 'org-1', 'gadget-1', '', ?, '2026-11-16', ?)",
		)
		.run(id, text.length, id);
	sqlite
		.prepare(
			"UPDATE os_gadgets SET current_revision_id = ? WHERE id = 'gadget-1'",
		)
		.run(id);
}

describe("app proposal stale base", () => {
	it.each(["changed", "added", "deleted", "reverted"])(
		"refuses overlapping %s files without accepting or writing a revision",
		async (change) => {
			const { db, sqlite } = fixture();
			recordAppRevision(sqlite, 1, appFiles);
			const files: Record<string, string> = { ...appFiles };
			const newer: Record<string, string> = { ...appFiles };
			if (change === "changed" || change === "reverted") {
				files["client.js"] = "draft";
				newer["client.js"] = "mainline";
			}
			if (change === "added") {
				files["new.txt"] = "draft";
				newer["new.txt"] = "mainline";
			}
			if (change === "deleted") {
				delete files["old.txt"];
				newer["old.txt"] = "mainline";
			}
			recordAppRevision(sqlite, 2, newer);
			if (change === "reverted") recordAppRevision(sqlite, 3, appFiles);
			await seedProposal(db, {
				documentType: "gadget",
				documentId: "gadget-1",
				baseRevisionId: "gadget-rev-1",
				content: JSON.stringify({ manifest: appManifest, files }),
			});
			expect(
				await decideOsCollaborationProposal(db, {
					...decision,
					expectedSequence: 0,
					decision: "accepted",
				}),
			).toEqual({ reason: "stale_base" });
			expect(await getOsCollaborationProposal(db, decision)).toMatchObject({
				status: "open",
				sequence: 0,
				baseRevisionId: "gadget-rev-1",
				content: JSON.stringify({ manifest: appManifest, files }),
			});
			expect(
				sqlite.prepare("SELECT count(*) AS n FROM os_gadget_revisions").get(),
			).toEqual({ n: change === "reverted" ? 3 : 2 });
		},
	);

	it("rebases disjoint edits, additions and deletions and preserves newer manifest and code on merge", async () => {
		const { db, sqlite } = fixture();
		recordAppRevision(sqlite, 1, appFiles);
		const newerManifest = {
			...appManifest,
			config: { version: 1, settings: { title: "Mainline" } },
		};
		recordAppRevision(
			sqlite,
			2,
			{ ...appFiles, "server.js": "server-v2", "main.txt": "main" },
			newerManifest,
		);
		const files = {
			"server.js": "server-v1",
			"client.js": "draft",
			"new.txt": "new",
		};
		await seedProposal(db, {
			documentType: "gadget",
			documentId: "gadget-1",
			baseRevisionId: "gadget-rev-1",
			content: JSON.stringify({ manifest: appManifest, files }),
		});
		const accepted = await decideOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 0,
			decision: "accepted",
		});
		expect(accepted).toMatchObject({
			status: "accepted",
			baseRevisionId: "gadget-rev-2",
			baseRevision: 2,
		});
		const expectedFiles = {
			"server.js": "server-v2",
			"client.js": "draft",
			"main.txt": "main",
			"new.txt": "new",
		};
		if (!accepted || "reason" in accepted)
			throw new Error("Expected acceptance");
		expect(JSON.parse(accepted.content)).toEqual({
			manifest: newerManifest,
			files: expectedFiles,
		});
		const merged = await mergeOsCollaborationProposal(db, {
			...decision,
			expectedSequence: 0,
			revisionId: "gadget-rev-3",
			mergedByKind: "user",
			mergedById: "u-1",
		});
		expect(merged).toMatchObject({ ok: true, revision: { revision: 3 } });
		if (!merged.ok) throw new Error("Expected merge");
		expect(
			JSON.parse((merged.revision as { manifest: string }).manifest),
		).toEqual(newerManifest);
		const code = sqlite
			.prepare(
				"SELECT b.files FROM os_gadget_code c JOIN os_gadget_code_blobs b ON b.organization_id = c.organization_id AND b.sha256 = c.files_sha256 WHERE c.revision_id = 'gadget-rev-3'",
			)
			.get() as { files: string };
		expect(JSON.parse(code.files)).toEqual(expectedFiles);
	});

	it("moves an approved change into one chat only at its sequence and never from that chat", async () => {
		const { db } = fixture();
		await seedProposal(db, {
			documentType: "gadget",
			documentId: "gadget-1",
			baseRevisionId: "gadget-rev-1",
			status: "accepted",
		});
		const takeOver = (expectedSequence: number) =>
			takeOverOsAppDraft(db, {
				organizationId: "org-1",
				proposalId: "proposal-1",
				expectedSequence,
				conversationId: "chat-1",
				baseRevisionId: "gadget-rev-2",
				baseRevision: 2,
				content: "{}",
			});
		expect(await takeOver(1)).toBeUndefined();
		expect(await takeOver(0)).toMatchObject({
			status: "open",
			sequence: 1,
			sourceKind: "chat",
			sourceId: "chat-1",
			baseRevisionId: "gadget-rev-2",
			decidedAt: null,
			createdById: "ada-coding-agents",
		});
		expect(await takeOver(1)).toBeUndefined();
	});

	it("rebases an approved draft again when the app moved before it was published", async () => {
		const { db, sqlite } = fixture();
		recordAppRevision(sqlite, 1, appFiles);
		const files = { ...appFiles, "client.js": "draft" };
		await seedProposal(db, {
			documentType: "gadget",
			documentId: "gadget-1",
			baseRevisionId: "gadget-rev-1",
			content: JSON.stringify({ manifest: appManifest, files }),
		});
		const accept = () =>
			decideOsCollaborationProposal(db, {
				...decision,
				expectedSequence: 0,
				decision: "accepted",
			});
		const merge = (revisionId: string) =>
			mergeOsCollaborationProposal(db, {
				...decision,
				expectedSequence: 0,
				revisionId,
				mergedByKind: "user",
				mergedById: "u-1",
			});
		expect(await accept()).toMatchObject({ status: "accepted" });
		recordAppRevision(sqlite, 2, { ...appFiles, "server.js": "server-v2" });
		expect(await merge("gadget-rev-x")).toMatchObject({ ok: false });

		expect(await accept()).toMatchObject({
			status: "accepted",
			baseRevisionId: "gadget-rev-2",
		});
		const merged = await merge("gadget-rev-3");
		expect(merged).toMatchObject({ ok: true, revision: { revision: 3 } });

		// An approved draft that overlaps the newer version stays as it was.
		recordAppRevision(sqlite, 4, { ...appFiles, "client.js": "mainline" });
		await seedProposal(db, {
			id: "proposal-2",
			documentType: "gadget",
			documentId: "gadget-1",
			baseRevisionId: "gadget-rev-3",
			baseRevision: 3,
			status: "accepted",
			content: JSON.stringify({ manifest: appManifest, files }),
		});
		expect(
			await decideOsCollaborationProposal(db, {
				...decision,
				proposalId: "proposal-2",
				expectedSequence: 0,
				decision: "accepted",
			}),
		).toEqual({ reason: "stale_base" });
		expect(
			await getOsCollaborationProposal(db, {
				...decision,
				proposalId: "proposal-2",
			}),
		).toMatchObject({ status: "accepted", baseRevisionId: "gadget-rev-3" });
	});

	it("fences a mainline advance between reading and accepting a disjoint rebase", async () => {
		const { db, sqlite } = fixture();
		recordAppRevision(sqlite, 1, appFiles);
		recordAppRevision(sqlite, 2, { ...appFiles, "server.js": "server-v2" });
		await seedProposal(db, {
			documentType: "gadget",
			documentId: "gadget-1",
			baseRevisionId: "gadget-rev-1",
			content: JSON.stringify({
				manifest: appManifest,
				files: { ...appFiles, "client.js": "draft" },
			}),
		});
		const update = db.update.bind(db);
		const race = vi.spyOn(db, "update").mockImplementationOnce((...args) => {
			recordAppRevision(sqlite, 3, {
				...appFiles,
				"server.js": "server-v2",
				"client.js": "racing",
			});
			return update(...args);
		});
		expect(
			await decideOsCollaborationProposal(db, {
				...decision,
				expectedSequence: 0,
				decision: "accepted",
			}),
		).toEqual({ reason: "stale_base" });
		race.mockRestore();
		expect(await getOsCollaborationProposal(db, decision)).toMatchObject({
			status: "open",
			baseRevisionId: "gadget-rev-1",
		});
	});
});
