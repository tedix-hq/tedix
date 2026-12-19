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
import { coreTable } from "../../core-store/client";
import { skillRunArtifacts, skillRuns } from "../../schema/cognitive";
import { artifactSizeBytes, byteLength } from "./artifact-size";
import { operatorAbortedRestart, runEnterable } from "./predicates";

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
	const r = coreTable(db, skillRuns);
	const a = coreTable(db, skillRunArtifacts);
	const rows = await db
		.insert(a)
		.select(
			db
				.select({
					id: sql<string>`${input.id}`.as("id"),
					runId: sql<string>`${input.runId}`.as("run_id"),
					path: sql<string>`${input.path}`.as("path"),
					mimeType: sql<string>`'application/json'`.as("mime_type"),
					sizeBytes: artifactSizeBytes(db, input.content).as("size_bytes"),
					contentInline: sql<string>`${input.content}`.as("content_inline"),
					attempt: sql<number>`1`.as("attempt"),
					outcome: sql<ArtifactOutcome>`${outcome}`.as("outcome"),
					createdAt: sql<string>`${input.createdAt}`.as("created_at"),
				})
				.from(r)
				.where(and(eq(r.id, input.runId), runEnterable(db), guard)),
		)
		.onConflictDoNothing({ target: [a.runId, a.path] })
		.returning({ id: a.id });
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
	const a = coreTable(db, skillRunArtifacts);
	return insertGuardedArtifact(
		db,
		input,
		"success",
		and(
			notExists(operatorAbortedRestart(db, input.runId)),
			notExists(
				db
					.select({ id: a.id })
					.from(a)
					.where(
						and(
							eq(a.runId, input.runId),
							inArray(a.path, [input.outcomePaths[0], input.outcomePaths[1]]),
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
	const r = coreTable(db, skillRuns);
	return insertGuardedArtifact(
		db,
		input,
		"pending",
		and(
			isNull(r.restartRequestedAt),
			notExists(operatorAbortedRestart(db, input.runId)),
		),
	);
}

/** Pending approval receipt, only for the active, non-terminal epoch. */
export function insertSkillRunApprovalReceipt(
	db: DbClient,
	input: GuardedArtifactInput & { executionEpoch: number },
): Promise<boolean> {
	const r = coreTable(db, skillRuns);
	return insertGuardedArtifact(
		db,
		input,
		"pending",
		and(
			eq(r.executionEpoch, input.executionEpoch),
			isNull(r.restartRequestedAt),
			sql`${r.status} NOT IN ('completed','failed','canceled')`,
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
	const a = coreTable(db, skillRunArtifacts);
	const rows = await db
		.update(a)
		.set({
			contentInline: input.content,
			sizeBytes: byteLength(input.content),
			...(input.outcome ? { outcome: input.outcome } : {}),
		})
		.where(
			and(
				eq(a.runId, input.runId),
				eq(a.path, input.path),
				eq(a.contentInline, input.expectedContent),
				eq(a.outcome, "pending"),
				input.absentSuccessPaths
					? notExists(
							db
								.select({ id: a.id })
								.from(a)
								.where(
									and(
										eq(a.runId, input.runId),
										inArray(a.path, [
											input.absentSuccessPaths[0],
											input.absentSuccessPaths[1],
											input.absentSuccessPaths[2],
										]),
										eq(a.outcome, "success"),
									),
								),
						)
					: undefined,
			),
		)
		.returning({ id: a.id });
	return rows.length === 1;
}
