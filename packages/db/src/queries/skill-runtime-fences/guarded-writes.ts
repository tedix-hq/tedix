import {
	and,
	eq,
	inArray,
	isNull,
	notExists,
	sql,
	type SQL,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { artifactSizeBytes, byteLength } from "./artifact-size";
import { operatorAbortedRestart, runEnterable } from "./predicates";
import { skillRunArtifacts, skillRuns } from "../../schema-pg/tables/skills";

type ArtifactOutcome = "pending" | "success" | "failure";

interface GuardedArtifactInput {
	id: string;
	runId: string;
	path: string;
	content: string;
	createdAt: string;
}

/**
 * INSERT … SELECT from the run's own row (its primary key), so the guard and
 * the write are one statement. A conflicting path inserts nothing.
 */
async function insertGuardedArtifact(
	db: DbClient,
	input: GuardedArtifactInput,
	outcome: ArtifactOutcome,
	guard: SQL | undefined,
): Promise<boolean> {
	const rows = await db
		.insert(skillRunArtifacts)
		.select(
			db
				.select({
					id: sql<string>`${input.id}`.as("id"),
					runId: sql<string>`${input.runId}`.as("run_id"),
					path: sql<string>`${input.path}`.as("path"),
					mimeType: sql<string>`'application/json'`.as("mime_type"),
					sizeBytes: artifactSizeBytes(input.content).as("size_bytes"),
					contentInline: sql<string>`${input.content}`.as("content_inline"),
					attempt: sql<number>`1`.as("attempt"),
					outcome: sql<ArtifactOutcome>`${outcome}`.as("outcome"),
					createdAt: sql<string>`${input.createdAt}`.as("created_at"),
				})
				.from(skillRuns)
				.where(and(eq(skillRuns.id, input.runId), runEnterable(), guard)),
		)
		.onConflictDoNothing({
			target: [skillRunArtifacts.runId, skillRunArtifacts.path],
		})
		.returning({ id: skillRunArtifacts.id });
	return rows.length > 0;
}

/** First entry into an epoch; refused once the instance is retired. */
export function insertSkillRunEpochStartedFence(
	db: DbClient,
	input: GuardedArtifactInput,
): Promise<boolean> {
	return insertGuardedArtifact(
		db,
		input,
		"success",
		notExists(operatorAbortedRestart(db, input.runId)),
	);
}

/** One terminal outcome per epoch; refused once the instance is retired. */
export function insertSkillRunEpochOutcomeFence(
	db: DbClient,
	input: GuardedArtifactInput & { outcomePaths: readonly [string, string] },
): Promise<boolean> {
	return insertGuardedArtifact(
		db,
		input,
		"success",
		and(
			notExists(operatorAbortedRestart(db, input.runId)),
			notExists(
				db
					.select({ id: skillRunArtifacts.id })
					.from(skillRunArtifacts)
					.where(
						and(
							eq(skillRunArtifacts.runId, input.runId),
							inArray(skillRunArtifacts.path, [
								input.outcomePaths[0],
								input.outcomePaths[1],
							]),
						),
					),
			),
		),
	);
}

/** Pending restart receipt, only while no restart intent is open. */
export function insertSkillRunRestartReceipt(
	db: DbClient,
	input: GuardedArtifactInput,
): Promise<boolean> {
	return insertGuardedArtifact(
		db,
		input,
		"pending",
		and(
			isNull(skillRuns.restartRequestedAt),
			notExists(operatorAbortedRestart(db, input.runId)),
		),
	);
}

/** Pending approval receipt, only for the active, non-terminal epoch. */
export function insertSkillRunApprovalReceipt(
	db: DbClient,
	input: GuardedArtifactInput & { executionEpoch: number },
): Promise<boolean> {
	return insertGuardedArtifact(
		db,
		input,
		"pending",
		and(
			eq(skillRuns.executionEpoch, input.executionEpoch),
			isNull(skillRuns.restartRequestedAt),
			sql`${skillRuns.status} NOT IN ('completed','failed','canceled')`,
		),
	);
}

/**
 * Replace a pending receipt only if it still holds the expected bytes.
 * `absentSuccessPaths` additionally refuses the write once any of those
 * artifacts has a success outcome.
 */
export async function compareAndSetSkillRunPendingReceipt(
	db: DbClient,
	input: {
		runId: string;
		path: string;
		content: string;
		expectedContent: string;
		outcome?: ArtifactOutcome;
		absentSuccessPaths?: readonly [string, string, string];
	},
): Promise<boolean> {
	const rows = await db
		.update(skillRunArtifacts)
		.set({
			contentInline: input.content,
			sizeBytes: byteLength(input.content),
			...(input.outcome ? { outcome: input.outcome } : {}),
		})
		.where(
			and(
				eq(skillRunArtifacts.runId, input.runId),
				eq(skillRunArtifacts.path, input.path),
				eq(skillRunArtifacts.contentInline, input.expectedContent),
				eq(skillRunArtifacts.outcome, "pending"),
				input.absentSuccessPaths
					? notExists(
							db
								.select({ id: skillRunArtifacts.id })
								.from(skillRunArtifacts)
								.where(
									and(
										eq(skillRunArtifacts.runId, input.runId),
										inArray(skillRunArtifacts.path, [
											input.absentSuccessPaths[0],
											input.absentSuccessPaths[1],
											input.absentSuccessPaths[2],
										]),
										eq(skillRunArtifacts.outcome, "success"),
									),
								),
						)
					: undefined,
			),
		)
		.returning({ id: skillRunArtifacts.id });
	return rows.length === 1;
}
