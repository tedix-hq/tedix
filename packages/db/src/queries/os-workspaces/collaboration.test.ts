import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	osOutputRevisions,
	osOutputs,
} from "../../tenant-store/outputs-schema";
import { schemaDdl } from "../../test/schema-ddl";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import { countOsAppDraftsFromElsewhere } from "./collaboration-app-edit";
import {
	createOsCollaborationProposal,
	getOsCollaborationProposal,
	getGadgetPublisher,
	listOsCollaborationProposals,
	updateOsCollaborationProposalPreview,
	takeOverOsAppDraft,
} from "./collaboration";
import { decideOsCollaborationProposal } from "./collaboration-decision";
import { mergeOsCollaborationProposal as mergeProposal } from "./collaboration-catch-up";

import { createDurableSqliteFixture } from "../../test/durable-sqlite-fixture";
import { createTenantStoreDb } from "../durable-sqlite/tenant-store";
import { mergeOsOutputProposal } from "../durable-sqlite/os-output-revisions";

const objectClients = new WeakMap<
	Parameters<typeof mergeProposal>[0],
	ReturnType<typeof createTenantStoreDb>
>();
async function mergeOsCollaborationProposal(
	db: Parameters<typeof mergeProposal>[0],
	params: Parameters<typeof mergeProposal>[1],
) {
	if (!params.outputBody) {
		const proposal = await getOsCollaborationProposal(db, params);
		if (proposal?.documentType === "output") {
			const { content } = proposal;
			params = {
				...params,
				outputBody: {
					content,
					contentSha256: createHash("sha256").update(content).digest("hex"),
					contentBytes: Buffer.byteLength(content),
					bodyR2Key: "fixture-body",
				},
			};
		}
	}
	return mergeProposal(db, params, async (input) =>
		mergeOsOutputProposal(
			objectClients.get(db)!,
			{
				organizationId: input.proposal.organizationId,
				workspaceId: input.proposal.workspaceId,
			},
			input,
		),
	);
}

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'First org', 'first'), ('org-2', 'Second org', 'second');
		INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-1', 'org-1', 'Ops room', 'user', 'u-1', '${createdAt}', '${createdAt}');
		INSERT INTO os_gadgets (id, organization_id, workspace_id, name, current_revision_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('gadget-1', 'org-1', 'ws-1', 'Report', 'gadget-rev-1', 'user', 'u-1', '${createdAt}', '${createdAt}');
		INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id, created_at)
		VALUES ('gadget-rev-1', 'org-1', 'gadget-1', 1, '{"entry":"main.tsx","capabilities":[]}', 'user', 'u-1', '${createdAt}');
		INSERT INTO workspace_output_index (id, organization_id, workspace_id, output_id, revision, revision_id, is_current, output_kind, title, status, output_created_by_kind, output_created_by_id, output_created_at, revision_created_by_kind, revision_created_by_id, revision_created_at, updated_at, access_envelope)
		VALUES ('out-1:1', 'org-1', 'ws-1', 'out-1', 1, 'out-rev-1', 1, 'document', 'Brief', 'active', 'user', 'u-1', '2026-08-17', 'user', 'u-1', '2026-08-17', '2026-08-17', '{"version":1,"sources":[]}');
	`);
	// The workspace object owns the document rows.
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(osOutputs, osOutputRevisions));
	sqlite.exec(`
		INSERT INTO os_outputs (id, organization_id, workspace_id, kind, title, current_revision_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('out-1', 'org-1', 'ws-1', 'document', 'Brief', 'out-rev-1', 'user', 'u-1', '${createdAt}', '${createdAt}');
		INSERT INTO os_output_revisions (id, organization_id, output_id, revision, content, created_by_kind, created_by_id, created_at, access_envelope)
		VALUES ('out-rev-1', 'org-1', 'out-1', 1, '{"kind":"document","blocks":[]}', 'user', 'u-1', '${createdAt}', '{"version":1,"sources":[]}');
	`);
	onTestFinished(() => sqlite.close());
	objectClients.set(
		db,
		createTenantStoreDb(createDurableSqliteFixture(sqlite)),
	);
	return { sqlite, db, engine };
}

const createdAt = "2026-08-17T10:05:00.000Z";
const proposalScope = { organizationId: "org-1", proposalId: "proposal-1" };
const agentSource = {
	sourceKind: "agent_session",
	sourceId: "codex:session-1",
} as const;
const runId = "9f1e2d3c-4b5a-4697-8899-aabbccddeeff";
const baseSource = {
	workspaceResourceId: "11111111-1111-4111-8111-111111111111",
	workspaceId: "22222222-2222-4222-8222-222222222222",
	providerId: "google-drive",
	resourceType: "document",
	providerResourceId: "doc-base",
	connectionScope: "tenant",
	requiredScopes: ["documents.read"],
	operations: ["read"],
};

async function setBaseLineage(engine: PostgresTestEngine) {
	await engine.query(
		"UPDATE workspace_output_index SET access_envelope = $1 WHERE revision_id = 'out-rev-1'",
		[JSON.stringify({ version: 1, sources: [baseSource] })],
	);
}

async function recordRunReceipt(
	engine: PostgresTestEngine,
	id: string,
	organizationId: string,
	envelope: string,
) {
	await engine.query(
		`INSERT INTO os_gadget_executions (
			id, organization_id, run_id, resource_access_envelope, workspace_id, gadget_id,
			status, granted_capabilities, policy_decision, created_by_kind, created_by_id, created_at
		) VALUES ($1, $2, $3, $4, 'ws-1', 'gadget-1', 'completed', '[]', '{"allowed":true}', 'user', 'u-1', $5)`,
		[id, organizationId, runId, envelope, createdAt],
	);
}

type Db = Awaited<ReturnType<typeof fixture>>["db"];

async function seedProposal(db: Db, overrides: Record<string, unknown> = {}) {
	return createOsCollaborationProposal(db, {
		id: proposalScope.proposalId,
		organizationId: proposalScope.organizationId,
		workspaceId: "ws-1",
		documentType: "output",
		documentId: "out-1",
		baseRevisionId: "out-rev-1",
		baseRevision: 1,
		status: "open",
		...agentSource,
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

function seedAppProposal(db: Db, overrides: Record<string, unknown> = {}) {
	return seedProposal(db, {
		documentType: "gadget",
		documentId: "gadget-1",
		baseRevisionId: "gadget-rev-1",
		...overrides,
	});
}

const acceptance = {
	...proposalScope,
	expectedSequence: 0,
	decision: "accepted" as const,
	rationale: "Reviewed against the live human draft",
	evidenceRefs: '["canvas://review/1"]',
	decidedByKind: "user" as const,
	decidedById: "u-1",
};

type MergeParams = Parameters<typeof mergeProposal>[1];

function mergeParams(overrides: Partial<MergeParams> = {}): MergeParams {
	return {
		...proposalScope,
		expectedSequence: 0,
		revisionId: "out-rev-2",
		rationale: "Reviewed",
		evidenceRefs: "[]",
		mergedByKind: "user",
		mergedById: "u-1",
		...overrides,
	};
}

async function acceptAndMerge(db: Db, overrides: Partial<MergeParams> = {}) {
	const params = mergeParams(overrides);
	await decideOsCollaborationProposal(db, {
		...acceptance,
		organizationId: params.organizationId,
		proposalId: params.proposalId,
		expectedSequence: params.expectedSequence,
	});
	return mergeOsCollaborationProposal(db, params);
}

describe("OS collaboration proposals", () => {
	it("counts only pending app drafts in scope outside this chat, including an editor with the same source ID", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id, created_at, updated_at)
			VALUES ('ws-2', 'org-1', 'Other room', 'user', 'u-1', '${createdAt}', '${createdAt}')`);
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
			await seedAppProposal(db, { id, ...overrides });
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
			const { db, sqlite, engine } = await fixture();
			await seedProposal(db, { status: "accepted" });
			await engine.exec(change);
			expect(await mergeOsCollaborationProposal(db, mergeParams())).toEqual({
				ok: false,
				reason: "revision_conflict",
			});
			expect(
				sqlite.prepare("SELECT count(*) AS n FROM os_output_revisions").get(),
			).toEqual({ n: 1 });
			expect(await getOsCollaborationProposal(db, proposalScope)).toMatchObject(
				{
					status: "accepted",
				},
			);
		},
	);

	it("streams sequence-CAS previews, freezes them on acceptance, and scopes reads", async () => {
		const { db } = await fixture();
		await seedProposal(db);
		const preview = {
			...proposalScope,
			...agentSource,
			expectedSequence: 0,
			content:
				'{"kind":"document","blocks":[{"type":"paragraph","text":"preview 1"}]}',
		};
		expect(
			await updateOsCollaborationProposalPreview(db, preview),
		).toMatchObject({
			sequence: 1,
		});
		expect(
			await updateOsCollaborationProposalPreview(db, {
				...preview,
				content: "{}",
			}),
		).toBeUndefined();
		await decideOsCollaborationProposal(db, {
			...acceptance,
			expectedSequence: 1,
		});
		expect(
			await updateOsCollaborationProposalPreview(db, {
				...preview,
				expectedSequence: 1,
				content: "{}",
			}),
		).toBeUndefined();
		expect(await getOsCollaborationProposal(db, proposalScope)).toMatchObject({
			status: "accepted",
			content: preview.content,
		});
		expect(await listOsCollaborationProposals(db, "org-1")).toHaveLength(1);
		expect(await listOsCollaborationProposals(db, "org-2")).toHaveLength(0);
		expect(
			await getOsCollaborationProposal(db, {
				...proposalScope,
				organizationId: "org-2",
			}),
		).toBeUndefined();
	});

	it("records a merge receipt for the committed output body", async () => {
		const { db, sqlite } = await fixture();
		const proposal = await seedProposal(db);
		const outputBody = {
			content: proposal.content,
			contentSha256: "a".repeat(64),
			contentBytes: Buffer.byteLength(proposal.content),
			bodyR2Key: "fixture-body",
		};
		const merged = await acceptAndMerge(db, { outputBody });
		expect(merged).toMatchObject({
			ok: true,
			proposal: {
				status: "merged",
				resultRevisionId: proposal.id,
				resultRevision: 2,
			},
		});
		expect(
			sqlite
				.prepare(`SELECT r.id, r.content, r.content_sha256, r.content_bytes, r.body_r2_key
					FROM os_outputs o JOIN os_output_revisions r ON r.id = o.current_revision_id
					WHERE o.id = 'out-1'`)
				.get(),
		).toEqual({
			id: proposal.id,
			content: "",
			content_sha256: outputBody.contentSha256,
			content_bytes: outputBody.contentBytes,
			body_r2_key: outputBody.bodyR2Key,
		});
	});

	it.each([
		{
			label: "legacy run",
			sourceKind: "run" as const,
			sourceId: runId,
			sourceAttestationVersion: null,
		},
		{
			label: "attested agent session",
			...agentSource,
			sourceAttestationVersion: 1,
		},
	])(
		"makes $label lineage unshareable without a producer envelope",
		async (source) => {
			const { db, engine } = await fixture();
			await setBaseLineage(engine);
			await recordRunReceipt(
				engine,
				"exec-legacy",
				"org-1",
				'{"version":1,"sources":[]}',
			);
			await seedProposal(db, source);
			const merged = await acceptAndMerge(db);
			expect(merged).toMatchObject({
				ok: true,
				revision: { skillRunId: null, accessEnvelope: null },
			});
		},
	);

	it("merges base and producing-run access lineage without using foreign receipts", async () => {
		const { sqlite, db, engine } = await fixture();
		const producerSource = {
			...baseSource,
			workspaceResourceId: "33333333-3333-4333-8333-333333333333",
			providerResourceId: "doc-2",
		};
		await setBaseLineage(engine);
		await recordRunReceipt(
			engine,
			"foreign",
			"org-2",
			"malformed-foreign-envelope",
		);
		await recordRunReceipt(
			engine,
			"exec-1",
			"org-1",
			JSON.stringify({ version: 1, sources: [producerSource] }),
		);
		await seedProposal(db, { sourceKind: "run", sourceId: runId });
		const merged = await acceptAndMerge(db);
		expect(merged.ok).toBe(true);
		const row = sqlite
			.prepare(
				"SELECT access_envelope, skill_run_id, created_by_id FROM os_output_revisions WHERE id = ?",
			)
			.get("proposal-1") as {
			access_envelope: string;
			skill_run_id: string;
			created_by_id: string;
		};
		expect(row).toMatchObject({
			skill_run_id: runId,
			created_by_id: "u-1",
		});
		expect(JSON.parse(row.access_envelope)).toEqual({
			version: 1,
			sources: [baseSource, producerSource],
		});
	});

	it("fails closed for duplicate same-org run receipts", async () => {
		const { db, engine } = await fixture();
		const envelope = '{"version":1,"sources":[]}';
		await recordRunReceipt(engine, "duplicate-1", "org-1", envelope);
		await recordRunReceipt(engine, "duplicate-2", "org-1", envelope);
		await seedProposal(db, { sourceKind: "run", sourceId: runId });
		expect(await acceptAndMerge(db)).toMatchObject({
			ok: true,
			revision: { accessEnvelope: null },
		});
	});

	it("publishes a bare gadget manifest without creating a code row", async () => {
		const { db, engine } = await fixture();
		await seedAppProposal(db, {
			content: '{"entry":"proposal.tsx","capabilities":[]}',
		});
		expect(
			await acceptAndMerge(db, { revisionId: "gadget-rev-2" }),
		).toMatchObject({
			ok: true,
			proposal: { status: "merged", resultRevisionId: "gadget-rev-2" },
		});
		expect(
			(
				await engine.query(`SELECT r.id, r.manifest, c.revision_id AS code_revision_id
					FROM os_gadgets g JOIN os_gadget_revisions r ON r.id = g.current_revision_id
					LEFT JOIN os_gadget_code c ON c.revision_id = r.id WHERE g.id = 'gadget-1'`)
			).rows,
		).toEqual([
			{
				id: "gadget-rev-2",
				manifest: '{"entry":"proposal.tsx","capabilities":[]}',
				code_revision_id: null,
			},
		]);
	});

	it("merges a runtime app draft into a revision and a separate code row", async () => {
		const { db, engine } = await fixture();
		const manifest = {
			entry: "tedix:runtime/v1",
			capabilities: [],
			config: { triggers: [] },
		};
		const files = {
			"server.js": "export class App {}",
			"client.js": "render()",
		};
		await seedAppProposal(db, {
			createdByKind: "tedi",
			createdById: "tedi-1",
			sourceKind: "chat",
			sourceId: "chat-1",
			content: JSON.stringify({ manifest, files }),
		});
		const merged = await acceptAndMerge(db, { revisionId: "gadget-rev-2" });
		expect(merged).toMatchObject({
			ok: true,
			revision: {
				id: "gadget-rev-2",
				revision: 2,
				createdByKind: "tedi",
				createdById: "tedi-1",
			},
			proposal: { mergedByKind: "user", mergedById: "u-1" },
		});
		const scope = {
			organizationId: "org-1",
			workspaceId: "ws-1",
			gadgetId: "gadget-1",
			revisionId: "gadget-rev-2",
			createdById: "tedi-1",
		};
		expect(await getGadgetPublisher(db, scope)).toBe("u-1");
		expect(
			await getGadgetPublisher(db, { ...scope, revisionId: "gadget-rev-1" }),
		).toBeUndefined();
		expect(
			(
				await engine.query(
					"SELECT manifest FROM os_gadget_revisions WHERE id = $1",
					["gadget-rev-2"],
				)
			).rows,
		).toEqual([{ manifest: JSON.stringify(manifest) }]);
		expect(
			(
				await engine.query(
					"SELECT has_runtime_triggers FROM os_gadgets WHERE id = 'gadget-1'",
				)
			).rows,
		).toEqual([{ has_runtime_triggers: true }]);
		expect(
			(
				await engine.query(
					"SELECT c.gadget_id, c.files AS inline_files, b.files, c.code_length::int AS code_length FROM os_gadget_code c JOIN os_gadget_code_blobs b ON b.organization_id = c.organization_id AND b.sha256 = c.files_sha256 WHERE c.revision_id = $1",
					["gadget-rev-2"],
				)
			).rows,
		).toEqual([
			{
				gadget_id: "gadget-1",
				inline_files: "",
				files: JSON.stringify(files),
				code_length: 27,
			},
		]);
	});

	it("blocks client-set blueprint pins and preserves a newer pin on merge", async () => {
		const { db, engine } = await fixture();
		const [older, pinned] = [crypto.randomUUID(), crypto.randomUUID()];
		await engine.exec(`
			INSERT INTO os_blueprints (id, organization_id, name, created_by_kind, created_by_id, created_at, updated_at)
			VALUES ('bp-1', 'org-1', 'Blueprint', 'user', 'u-1', '${createdAt}', '${createdAt}');
			INSERT INTO os_blueprint_revisions (id, organization_id, blueprint_id, revision, definition, created_by_kind, created_by_id, created_at, published_at) VALUES
				('${older}', 'org-1', 'bp-1', 1, '{}', 'user', 'u-1', '${createdAt}', '2026-11-01'),
				('${pinned}', 'org-1', 'bp-1', 2, '{}', 'user', 'u-1', '${createdAt}', '2026-11-02');
			UPDATE os_workspaces SET source_blueprint_id = 'bp-1',
				source_blueprint_revision_id = '${older}';
			UPDATE os_gadgets SET source_blueprint_revision_id = '${pinned}';
		`);
		const manifest = { entry: "tedix:runtime/v1", capabilities: [] };
		const files = { "server.js": "export class App {}", "client.js": "" };
		await seedAppProposal(db, {
			content: JSON.stringify({ manifest, files }),
		});
		// An ordinary draft edit cannot add a pin.
		const edited = await updateOsCollaborationProposalPreview(db, {
			...proposalScope,
			...agentSource,
			expectedSequence: 0,
			content: JSON.stringify({
				manifest,
				files,
				sourceBlueprintRevisionId: older,
			}),
		});
		expect(JSON.parse(edited!.content)).toEqual({ manifest, files });
		// A draft prepared from an older release applies but keeps the newer pin.
		await engine.query("UPDATE os_collaboration_proposals SET content = $1", [
			JSON.stringify({ manifest, files, sourceBlueprintRevisionId: older }),
		]);
		await acceptAndMerge(db, {
			expectedSequence: 1,
			revisionId: "gadget-rev-2",
		});
		expect(
			(
				await engine.query(
					"SELECT current_revision_id, source_blueprint_revision_id AS pin FROM os_gadgets",
				)
			).rows,
		).toEqual([{ current_revision_id: "gadget-rev-2", pin: pinned }]);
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

/** Starts every statement before returning, so the session runs them in call order. */
function recordAppRevision(
	engine: PostgresTestEngine,
	revision: number,
	files: Record<string, string>,
	manifest = appManifest,
) {
	const id = `gadget-rev-${revision}`;
	const text = JSON.stringify(files);
	return Promise.all([
		revision === 1
			? engine.query(
					"UPDATE os_gadget_revisions SET manifest = $1 WHERE id = $2",
					[JSON.stringify(manifest), id],
				)
			: engine.query(
					"INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, source_artifact_ref, created_by_kind, created_by_id, created_at) VALUES ($1, 'org-1', 'gadget-1', $2, $3, NULL, 'user', 'u-1', '2026-11-16')",
					[id, revision, JSON.stringify(manifest)],
				),
		engine.query(
			"INSERT INTO os_gadget_code_blobs (organization_id, sha256, files, code_length, created_at) VALUES ('org-1', $1, $2, $3, '2026-11-16')",
			[id, text, text.length],
		),
		engine.query(
			"INSERT INTO os_gadget_code (revision_id, organization_id, gadget_id, files, code_length, created_at, files_sha256) VALUES ($1, 'org-1', 'gadget-1', '', $2, '2026-11-16', $1)",
			[id, text.length],
		),
		engine.query(
			"UPDATE os_gadgets SET current_revision_id = $1 WHERE id = 'gadget-1'",
			[id],
		),
	]);
}

describe("app proposal stale base", () => {
	it.each(["changed", "added", "deleted", "reverted"])(
		"refuses overlapping %s files without accepting or writing a revision",
		async (change) => {
			const { db, engine } = await fixture();
			await recordAppRevision(engine, 1, appFiles);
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
			await recordAppRevision(engine, 2, newer);
			if (change === "reverted") await recordAppRevision(engine, 3, appFiles);
			const content = JSON.stringify({ manifest: appManifest, files });
			await seedAppProposal(db, { content });
			expect(await decideOsCollaborationProposal(db, acceptance)).toEqual({
				reason: "stale_base",
			});
			expect(await getOsCollaborationProposal(db, proposalScope)).toMatchObject(
				{
					status: "open",
					sequence: 0,
					baseRevisionId: "gadget-rev-1",
					content,
				},
			);
			expect(
				(
					await engine.query(
						"SELECT count(*)::int AS n FROM os_gadget_revisions",
					)
				).rows,
			).toEqual([{ n: change === "reverted" ? 3 : 2 }]);
		},
	);

	it("rebases disjoint edits, additions and deletions and preserves newer manifest and code on merge", async () => {
		const { db, engine } = await fixture();
		await recordAppRevision(engine, 1, appFiles);
		const newerManifest = {
			...appManifest,
			config: { version: 1, settings: { title: "Mainline" } },
		};
		await recordAppRevision(
			engine,
			2,
			{ ...appFiles, "server.js": "server-v2", "main.txt": "main" },
			newerManifest,
		);
		const files = {
			"server.js": "server-v1",
			"client.js": "draft",
			"new.txt": "new",
		};
		await seedAppProposal(db, {
			content: JSON.stringify({ manifest: appManifest, files }),
		});
		const expectedFiles = {
			"server.js": "server-v2",
			"client.js": "draft",
			"main.txt": "main",
			"new.txt": "new",
		};
		expect(
			await acceptAndMerge(db, { revisionId: "gadget-rev-3" }),
		).toMatchObject({ ok: true });
		const [published] = (
			await engine.query<{ revision: number; manifest: string; files: string }>(
				`SELECT r.revision::int AS revision, r.manifest, b.files
				FROM os_gadget_revisions r JOIN os_gadget_code c ON c.revision_id = r.id
				JOIN os_gadget_code_blobs b ON b.organization_id = c.organization_id AND b.sha256 = c.files_sha256
				WHERE r.id = 'gadget-rev-3'`,
			)
		).rows;
		expect(published?.revision).toBe(3);
		expect(JSON.parse(String(published?.manifest))).toEqual(newerManifest);
		expect(JSON.parse(String(published?.files))).toEqual(expectedFiles);
	});

	it("moves an approved change into one chat only at its sequence and never from that chat", async () => {
		const { db } = await fixture();
		await seedAppProposal(db);
		await decideOsCollaborationProposal(db, acceptance);
		const takeOver = (expectedSequence: number) =>
			takeOverOsAppDraft(db, {
				...proposalScope,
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
		const { db, engine } = await fixture();
		await recordAppRevision(engine, 1, appFiles);
		const files = { ...appFiles, "client.js": "draft" };
		await seedAppProposal(db, {
			content: JSON.stringify({ manifest: appManifest, files }),
		});
		const accept = () => decideOsCollaborationProposal(db, acceptance);
		const merge = (revisionId: string) =>
			mergeOsCollaborationProposal(db, mergeParams({ revisionId }));
		expect(await accept()).toMatchObject({ status: "accepted" });
		await recordAppRevision(engine, 2, {
			...appFiles,
			"server.js": "server-v2",
		});
		expect(await merge("gadget-rev-x")).toEqual({
			ok: false,
			reason: "revision_conflict",
		});
		expect(
			(
				await engine.query(
					"SELECT id FROM os_gadget_revisions WHERE id = 'gadget-rev-x'",
				)
			).rows,
		).toEqual([]);

		expect(await accept()).toMatchObject({
			status: "accepted",
			baseRevisionId: "gadget-rev-2",
		});
		const merged = await merge("gadget-rev-3");
		expect(merged).toMatchObject({ ok: true, revision: { revision: 3 } });

		// An approved draft that overlaps the newer version stays as it was.
		await recordAppRevision(engine, 4, {
			...appFiles,
			"client.js": "mainline",
		});
		await seedAppProposal(db, {
			id: "proposal-2",
			baseRevisionId: "gadget-rev-3",
			baseRevision: 3,
			status: "accepted",
			content: JSON.stringify({ manifest: appManifest, files }),
		});
		expect(
			await decideOsCollaborationProposal(db, {
				...acceptance,
				proposalId: "proposal-2",
			}),
		).toEqual({ reason: "stale_base" });
		expect(
			await getOsCollaborationProposal(db, {
				...proposalScope,
				proposalId: "proposal-2",
			}),
		).toMatchObject({ status: "accepted", baseRevisionId: "gadget-rev-3" });
	});

	it("fences a mainline advance between reading and accepting a disjoint rebase", async () => {
		const { db, engine } = await fixture();
		await recordAppRevision(engine, 1, appFiles);
		await recordAppRevision(engine, 2, {
			...appFiles,
			"server.js": "server-v2",
		});
		await seedAppProposal(db, {
			content: JSON.stringify({
				manifest: appManifest,
				files: { ...appFiles, "client.js": "draft" },
			}),
		});
		const update = db.update.bind(db);
		let raced: Promise<unknown> | undefined;
		const race = vi.spyOn(db, "update").mockImplementationOnce((...args) => {
			raced = recordAppRevision(engine, 3, {
				...appFiles,
				"server.js": "server-v2",
				"client.js": "racing",
			});
			return update(...args);
		});
		expect(await decideOsCollaborationProposal(db, acceptance)).toEqual({
			reason: "stale_base",
		});
		race.mockRestore();
		await raced;
		expect(await getOsCollaborationProposal(db, proposalScope)).toMatchObject({
			status: "open",
			baseRevisionId: "gadget-rev-1",
		});
	});
});
