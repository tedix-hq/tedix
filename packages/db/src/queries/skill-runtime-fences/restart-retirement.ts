import {
	and,
	eq,
	exists,
	inArray,
	isNotNull,
	notExists,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { artifactSizeBytes } from "./artifact-size";
import { receiptField, runEnterable } from "./predicates";
import { likeText } from "../../core-store/pg-sql";
import { skillRunArtifacts, skillRuns } from "../../schema-pg/tables/skills";

/** The accepted restart receipt that reserved this exact epoch. */
export async function findAcceptedSkillRunRestartReceipt(
	db: DbClient,
	runId: string,
	executionEpoch: number,
): Promise<{ path: string; content_inline: string | null } | null> {
	const [row] = await db
		.select({
			path: skillRunArtifacts.path,
			content_inline: skillRunArtifacts.contentInline,
		})
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				likeText(skillRunArtifacts.path, "controls/restarts/%"),
				eq(skillRunArtifacts.outcome, "success"),
				sql`${receiptField(["status"])} = 'accepted'`,
				sql`${receiptField(["executionEpoch"], "number")} = ${executionEpoch}`,
			),
		)
		.limit(1);
	return row ?? null;
}

/** Retirement evidence, joined to the exact run, tenant and epoch. */
export async function getSkillRunRestartRetirementEvidence(
	db: DbClient,
	input: {
		runId: string;
		path: string;
		organizationId: string;
		runtimeEnvironment: string;
		executionEpoch: number;
	},
): Promise<{
	content_inline: string | null;
	workflow_retired_at: string | null;
} | null> {
	const [row] = await db
		.select({
			content_inline: skillRunArtifacts.contentInline,
			workflow_retired_at: skillRuns.workflowRetiredAt,
		})
		.from(skillRunArtifacts)
		.innerJoin(skillRuns, eq(skillRuns.id, skillRunArtifacts.runId))
		.where(
			and(
				eq(skillRunArtifacts.runId, input.runId),
				eq(skillRunArtifacts.path, input.path),
				eq(skillRuns.organizationId, input.organizationId),
				sql`${skillRuns.runtimeEnvironment} = ${input.runtimeEnvironment}`,
				eq(skillRuns.executionEpoch, input.executionEpoch),
			),
		)
		.limit(1);
	return row ?? null;
}

/**
 * Tombstone the run and record its retirement evidence in one atomic batch.
 * The tombstone requires the exact accepted receipt and the absence of any
 * epoch start/outcome or prior retirement artifact; the evidence row is
 * written only when this batch's own UPDATE landed the tombstone.
 */
export async function retireUnstartedSkillRunRestart(
	db: DbClient,
	input: {
		runId: string;
		organizationId: string;
		runtimeEnvironment: string;
		executionEpoch: number;
		restartId: string;
		retiredAt: string;
		acceptedPath: string;
		acceptedContent: string;
		/** Epoch start, completed and failed artifact paths. */
		epochPaths: readonly [string, string, string];
		evidence: { id: string; path: string; content: string; sha256: string };
	},
): Promise<{ retired: boolean; recorded: boolean }> {
	const runMatches = and(
		eq(skillRuns.id, input.runId),
		eq(skillRuns.organizationId, input.organizationId),
		sql`${skillRuns.runtimeEnvironment} = ${input.runtimeEnvironment}`,
		eq(skillRuns.executionEpoch, input.executionEpoch),
		eq(skillRuns.restartCommandId, input.restartId),
	);
	const tombstone = db
		.update(skillRuns)
		.set({ workflowRetiredAt: input.retiredAt })
		.where(
			and(
				runMatches,
				isNotNull(skillRuns.restartRequestedAt),
				runEnterable(),
				exists(
					db
						.select({ id: skillRunArtifacts.id })
						.from(skillRunArtifacts)
						.where(
							and(
								eq(skillRunArtifacts.runId, input.runId),
								eq(skillRunArtifacts.path, input.acceptedPath),
								eq(skillRunArtifacts.contentInline, input.acceptedContent),
								eq(skillRunArtifacts.outcome, "success"),
							),
						),
				),
				notExists(
					db
						.select({ id: skillRunArtifacts.id })
						.from(skillRunArtifacts)
						.where(
							and(
								eq(skillRunArtifacts.runId, input.runId),
								inArray(skillRunArtifacts.path, [
									input.epochPaths[0],
									input.epochPaths[1],
									input.epochPaths[2],
									input.evidence.path,
								]),
							),
						),
				),
			),
		)
		.returning({ retired_run_id: skillRuns.id });
	// "This batch's UPDATE changed the row": its version was written by this
	// transaction.
	const tombstonedHere = sql`${skillRuns}.xmin = pg_current_xact_id()::xid`;
	const evidence = db
		.insert(skillRunArtifacts)
		.select(
			db
				.select({
					id: sql<string>`${input.evidence.id}`.as("id"),
					runId: sql<string>`${input.runId}`.as("run_id"),
					path: sql<string>`${input.evidence.path}`.as("path"),
					mimeType: sql<string>`'application/json'`.as("mime_type"),
					sizeBytes: artifactSizeBytes(input.evidence.content).as("size_bytes"),
					contentInline: sql<string>`${input.evidence.content}`.as(
						"content_inline",
					),
					sha256: sql<string>`${input.evidence.sha256}`.as("sha256"),
					attempt: sql<number>`1`.as("attempt"),
					outcome: sql<"success">`'success'`.as("outcome"),
					createdAt: sql<string>`${input.retiredAt}`.as("created_at"),
				})
				.from(skillRuns)
				.where(
					and(
						tombstonedHere,
						runMatches,
						eq(skillRuns.workflowRetiredAt, input.retiredAt),
					),
				),
		)
		.onConflictDoNothing({
			target: [skillRunArtifacts.runId, skillRunArtifacts.path],
		})
		.returning({ retirement_artifact_id: skillRunArtifacts.id });
	const [retired, recorded] = await db.batch([tombstone, evidence]);
	return { retired: retired.length === 1, recorded: recorded.length === 1 };
}
