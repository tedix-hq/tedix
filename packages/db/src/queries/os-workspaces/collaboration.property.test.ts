import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	osOutputs,
	osOutputRevisions,
} from "../../tenant-store/outputs-schema";
import { workspaceOutputIndex } from "../../schema/workspace-feed";
import { createDurableSqliteFixture } from "../../test/durable-sqlite-fixture";
import { schemaDdl } from "../../test/schema-ddl";
import { createMigratedPostgres } from "../../test/test-postgres";
import { mergeOsOutputProposal } from "../durable-sqlite/os-output-revisions";
import { createTenantStoreDb } from "../durable-sqlite/tenant-store";
import {
	createOsCollaborationProposal,
	getOsCollaborationProposal,
	updateOsCollaborationProposalPreview,
} from "./collaboration";
import { decideOsCollaborationProposal } from "./collaboration-decision";
import { mergeOsCollaborationProposal } from "./collaboration-catch-up";

const actions = [
	"edit",
	"staleEdit",
	"approve",
	"staleApprove",
	"reject",
	"merge",
	"staleMerge",
	"competingWrite",
] as const;
type Action = (typeof actions)[number];
const stamp = "2026-01-01T00:00:00.000Z";

type Core = Awaited<ReturnType<typeof createMigratedPostgres>>;

async function runSequence({ db, engine }: Core, sequence: Action[]) {
	await engine.exec(
		"DELETE FROM os_collaboration_proposals; DELETE FROM workspace_output_index",
	);
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(osOutputs, osOutputRevisions));
	// The workspace object owns the document rows; the shared database keeps
	// the proposal and the index row that records the base lineage.
	const object = createTenantStoreDb(createDurableSqliteFixture(sqlite));
	const author = {
		createdByKind: "user" as const,
		createdById: "reviewer",
		createdAt: stamp,
	};
	const scope = { organizationId: "org-example", proposalId: "proposal" };
	const model: {
		status: "open" | "accepted" | "rejected" | "merged";
		sequence: number;
		content: string;
		pointer: string;
		revisions: number;
	} = {
		status: "open",
		sequence: 0,
		content: "draft",
		pointer: "base",
		revisions: 1,
	};
	try {
		object
			.insert(osOutputs)
			.values({
				id: "file",
				organizationId: scope.organizationId,
				workspaceId: "workspace",
				kind: "document",
				title: "Draft",
				currentRevisionId: "base",
				updatedAt: stamp,
				...author,
			})
			.run();
		object
			.insert(osOutputRevisions)
			.values({
				id: "base",
				organizationId: scope.organizationId,
				outputId: "file",
				revision: 1,
				content: "original",
				...author,
			})
			.run();
		await db.insert(coreTable(db, workspaceOutputIndex)).values({
			id: "file:1",
			organizationId: scope.organizationId,
			workspaceId: "workspace",
			outputId: "file",
			revision: 1,
			revisionId: "base",
			isCurrent: 1,
			outputKind: "document",
			title: "Draft",
			status: "active",
			outputCreatedByKind: author.createdByKind,
			outputCreatedById: author.createdById,
			outputCreatedAt: stamp,
			revisionCreatedByKind: author.createdByKind,
			revisionCreatedById: author.createdById,
			revisionCreatedAt: stamp,
			updatedAt: stamp,
			accessEnvelope: '{"version":1,"sources":[]}',
		});
		await createOsCollaborationProposal(db, {
			id: scope.proposalId,
			organizationId: scope.organizationId,
			workspaceId: "workspace",
			documentType: "output",
			documentId: "file",
			baseRevisionId: "base",
			baseRevision: 1,
			status: "open",
			sequence: 0,
			content: model.content,
			sourceKind: "agent_session",
			sourceId: "example-session",
			sourceAttestationVersion: 1,
			updatedAt: stamp,
			...author,
		});
		for (const [index, action] of sequence.entries()) {
			const stale = action.startsWith("stale");
			const expectedSequence = model.sequence - (stale ? 1 : 0);
			if (action === "edit" || action === "staleEdit") {
				const content = `draft-${index}`;
				const allowed = model.status === "open" && !stale;
				const result = await updateOsCollaborationProposalPreview(db, {
					...scope,
					expectedSequence,
					content,
					sourceKind: "agent_session",
					sourceId: "example-session",
				});
				expect(Boolean(result)).toBe(allowed);
				if (allowed) {
					model.sequence++;
					model.content = content;
				}
			} else if (
				action === "approve" ||
				action === "staleApprove" ||
				action === "reject"
			) {
				const decision = action === "reject" ? "rejected" : "accepted";
				const allowed =
					!stale &&
					(model.status === "open" ||
						(decision === "rejected" && model.status === "accepted"));
				const result = await decideOsCollaborationProposal(db, {
					...scope,
					expectedSequence,
					decision,
					rationale: "Reviewed preview",
					evidenceRefs: "[]",
					decidedByKind: "user",
					decidedById: "reviewer",
				});
				expect(Boolean(result)).toBe(allowed);
				if (allowed) model.status = decision;
			} else if (action === "merge" || action === "staleMerge") {
				const allowed =
					model.status === "accepted" && !stale && model.pointer === "base";
				// Repeating a finished merge returns its receipt and writes nothing.
				const replayed = model.status === "merged" && !stale;
				const result = await mergeOsCollaborationProposal(
					db,
					{
						...scope,
						expectedSequence,
						revisionId: `merged-${index}`,
						rationale: "Approved write",
						evidenceRefs: "[]",
						mergedByKind: "user",
						mergedById: "reviewer",
						outputBody: {
							content: model.content,
							contentSha256: createHash("sha256")
								.update(model.content)
								.digest("hex"),
							contentBytes: Buffer.byteLength(model.content),
							bodyR2Key: "fixture-body",
						},
					},
					(input) =>
						Promise.resolve(
							mergeOsOutputProposal(
								object,
								{
									organizationId: input.proposal.organizationId,
									workspaceId: input.proposal.workspaceId,
								},
								input,
							),
						),
				);
				expect(result.ok).toBe(allowed || replayed);
				if (allowed) {
					// The proposal id is the id of the revision it writes.
					model.status = "merged";
					model.pointer = scope.proposalId;
					model.revisions++;
				}
			} else {
				const revisionId = `human-${index}`;
				object
					.insert(osOutputRevisions)
					.values({
						id: revisionId,
						organizationId: scope.organizationId,
						outputId: "file",
						revision: model.revisions + 1,
						content: "human edit",
						...author,
					})
					.run();
				object
					.update(osOutputs)
					.set({ currentRevisionId: revisionId })
					.where(eq(osOutputs.id, "file"))
					.run();
				model.pointer = revisionId;
				model.revisions++;
			}
			expect(await getOsCollaborationProposal(db, scope)).toMatchObject({
				status: model.status,
				sequence: model.sequence,
				content: model.content,
			});
			expect(object.select().from(osOutputs).all()[0]?.currentRevisionId).toBe(
				model.pointer,
			);
			expect(object.select().from(osOutputRevisions).all()).toHaveLength(
				model.revisions,
			);
		}
	} finally {
		sqlite.close();
	}
}

describe("approval and write proposal sequences", () => {
	it("never merges an unapproved/stale preview or overwrites a later human write", async () => {
		// One database for every run; each run clears the rows it writes.
		const core = await createMigratedPostgres();
		onTestFinished(core.close);
		await core.engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-example', 'Example', 'example');
			INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id)
			VALUES ('workspace', 'org-example', 'Workspace', 'user', 'reviewer');
		`);
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom(...actions), { minLength: 1, maxLength: 30 }),
				(sequence) => runSequence(core, sequence),
			),
			{
				seed: 20261113,
				numRuns: 100,
				examples: [
					[
						[
							"merge",
							"edit",
							"staleApprove",
							"approve",
							"staleMerge",
							"merge",
							"merge",
							"reject",
						],
					],
					[["approve", "competingWrite", "merge"]],
					[["approve", "reject", "merge", "approve"]],
				],
			},
		);
	});
});
