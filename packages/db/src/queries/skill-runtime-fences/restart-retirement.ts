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
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, likeText } from "../../core-store/dialect";
import { skillRunArtifacts, skillRuns } from "../../schema/cognitive";
import { artifactSizeBytes } from "./artifact-size";
import { receiptField, runEnterable } from "./predicates";

/** The accepted restart receipt that reserved this exact epoch. */
export async function findAcceptedSkillRunRestartReceipt(
	db: DbClient,
	runId: string,
	executionEpoch: number,
): Promise<{ path: string; content_inline: string | null } | null> {
	const t = coreTable(db, skillRunArtifacts);
	// D1 keeps its historical unguarded json_extract; Postgres cannot cast
	// non-JSON text, so it reads only JSON content.
	const field = (path: readonly string[], kind?: "number") =>
		coreStore(db) === "postgres"
			? receiptField(db, path, kind)
			: jsonRead(db, t.contentInline, path);
	const [row] = await db
		.select({ path: t.path, content_inline: t.contentInline })
		.from(t)
		.where(
			and(
				eq(t.runId, runId),
				likeText(db, t.path, "controls/restarts/%"),
				eq(t.outcome, "success"),
				sql`${field(["status"])} = 'accepted'`,
				sql`${field(["executionEpoch"], "number")} = ${executionEpoch}`,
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
	const a = coreTable(db, skillRunArtifacts);
	const r = coreTable(db, skillRuns);
	const [row] = await db
		.select({
			content_inline: a.contentInline,
			workflow_retired_at: r.workflowRetiredAt,
		})
		.from(a)
		.innerJoin(r, eq(r.id, a.runId))
		.where(
			and(
				eq(a.runId, input.runId),
				eq(a.path, input.path),
				eq(r.organizationId, input.organizationId),
				sql`${r.runtimeEnvironment} = ${input.runtimeEnvironment}`,
				eq(r.executionEpoch, input.executionEpoch),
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
	const r = coreTable(db, skillRuns);
	const a = coreTable(db, skillRunArtifacts);
	const runMatches = and(
		eq(r.id, input.runId),
		eq(r.organizationId, input.organizationId),
		sql`${r.runtimeEnvironment} = ${input.runtimeEnvironment}`,
		eq(r.executionEpoch, input.executionEpoch),
		eq(r.restartCommandId, input.restartId),
	);
	const tombstone = db
		.update(r)
		.set({ workflowRetiredAt: input.retiredAt })
		.where(
			and(
				runMatches,
				isNotNull(r.restartRequestedAt),
				runEnterable(db),
				exists(
					db
						.select({ id: a.id })
						.from(a)
						.where(
							and(
								eq(a.runId, input.runId),
								eq(a.path, input.acceptedPath),
								eq(a.contentInline, input.acceptedContent),
								eq(a.outcome, "success"),
							),
						),
				),
				notExists(
					db
						.select({ id: a.id })
						.from(a)
						.where(
							and(
								eq(a.runId, input.runId),
								inArray(a.path, [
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
		.returning({ retired_run_id: r.id });
	// "This batch's UPDATE changed the row": changes() on D1's shared batch
	// connection; on Postgres the row version was written by this transaction.
	const tombstonedHere =
		coreStore(db) === "postgres"
			? sql`${r}.xmin = pg_current_xact_id()::xid`
			: sql`changes() = 1`;
	const evidence = db
		.insert(a)
		.select(
			db
				.select({
					id: sql<string>`${input.evidence.id}`.as("id"),
					runId: sql<string>`${input.runId}`.as("run_id"),
					path: sql<string>`${input.evidence.path}`.as("path"),
					mimeType: sql<string>`'application/json'`.as("mime_type"),
					sizeBytes: artifactSizeBytes(db, input.evidence.content).as(
						"size_bytes",
					),
					contentInline: sql<string>`${input.evidence.content}`.as(
						"content_inline",
					),
					sha256: sql<string>`${input.evidence.sha256}`.as("sha256"),
					attempt: sql<number>`1`.as("attempt"),
					outcome: sql<"success">`'success'`.as("outcome"),
					createdAt: sql<string>`${input.retiredAt}`.as("created_at"),
				})
				.from(r)
				.where(
					and(
						tombstonedHere,
						runMatches,
						eq(r.workflowRetiredAt, input.retiredAt),
					),
				),
		)
		.onConflictDoNothing({ target: [a.runId, a.path] })
		.returning({ retirement_artifact_id: a.id });
	const [retired, recorded] = await db.batch([tombstone, evidence]);
	return { retired: retired.length === 1, recorded: recorded.length === 1 };
}
