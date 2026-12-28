import type { TenantBehavioralEvalRunManifest } from "@tedix/api-contract/schemas/tenant-behavioral-evals";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { jsonParameter } from "../../core-store/pg-sql";
import {
	tenantBehavioralEvalAssertionResults as results,
	tenantBehavioralEvalCaseAttempts as attempts,
	tenantBehavioralEvalCaseRuns as caseRuns,
	tenantBehavioralEvalDefinitions as definitions,
	tenantBehavioralEvalRevisions as revisions,
	tenantBehavioralEvalRuns as runs,
} from "../../schema-pg/tables/evaluations";
import { getTenantBehavioralEvalRevision } from "./revisions";

export async function getRunByIdempotency(
	db: DbQueryClient,
	organizationId: string,
	key: string,
) {
	const [row] = await db
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.organizationId, organizationId),
				eq(runs.idempotencyKey, key),
			),
		)
		.limit(1);
	return row;
}

export class TenantBehavioralEvalRunConflictError extends Error {
	constructor() {
		super("Tenant behavioral eval run idempotency conflict");
		this.name = "TenantBehavioralEvalRunConflictError";
	}
}

export async function startTenantBehavioralEvalRun(
	db: DbQueryClient,
	input: {
		id: string;
		organizationId: string;
		definitionId: string;
		revisionId: string;
		tediId: string;
		idempotencyKey: string;
		payloadDigest: string;
		manifest: TenantBehavioralEvalRunManifest;
		manifestDigest: string;
		cases: readonly { id: string }[];
	},
) {
	const assertSameRunRequest = (row: typeof runs.$inferSelect) => {
		if (
			row.organizationId !== input.organizationId ||
			row.idempotencyKey !== input.idempotencyKey ||
			row.payloadDigest !== input.payloadDigest ||
			row.definitionId !== input.definitionId ||
			row.revisionId !== input.revisionId ||
			row.tediId !== input.tediId
		)
			throw new TenantBehavioralEvalRunConflictError();
		return { run: row, created: false as const };
	};
	const existing = await getRunByIdempotency(
		db,
		input.organizationId,
		input.idempotencyKey,
	);
	if (existing) return assertSameRunRequest(existing);
	const pinnedRevision = await getTenantBehavioralEvalRevision(
		db,
		input.organizationId,
		input.definitionId,
		input.revisionId,
	);
	if (!pinnedRevision || pinnedRevision.tediId !== input.tediId)
		throw new Error("Tenant behavioral eval run ownership mismatch");
	const pinnedCaseIds = pinnedRevision.revision.spec.cases.map(
		(item) => item.id,
	);
	if (
		pinnedCaseIds.length !== input.cases.length ||
		pinnedCaseIds.some((id, index) => input.cases[index]?.id !== id)
	)
		throw new Error("Tenant behavioral eval run cases mismatch revision");
	const now = new Date().toISOString();
	const insertRun = db.insert(runs).select(
		db
			.select({
				id: sql`${input.id}`.as("id"),
				organizationId: definitions.organizationId,
				definitionId: sql<string>`${definitions.id}`.as("definition_id"),
				revisionId: sql<string>`${revisions.id}`.as("revision_id"),
				tediId: definitions.tediId,
				status: sql<"pending">`'pending'`.as("status"),
				version: sql<number>`0`.as("version"),
				idempotencyKey: sql`${input.idempotencyKey}`.as("idempotency_key"),
				payloadDigest: sql`${input.payloadDigest}`.as("payload_digest"),
				manifest: sql<string>`${jsonParameter(input.manifest)}`.as("manifest"),
				manifestDigest: sql<string>`${input.manifestDigest}`.as(
					"manifest_digest",
				),
				leaseToken: sql<null>`NULL`.as("lease_token"),
				leaseUntil: sql<null>`NULL`.as("lease_until"),
				passed: sql<null>`NULL`.as("passed"),
				createdAt: sql`${now}`.as("created_at"),
				updatedAt: sql`${now}`.as("updated_at"),
			})
			.from(revisions)
			.innerJoin(
				definitions,
				and(
					eq(definitions.id, revisions.definitionId),
					eq(definitions.organizationId, revisions.organizationId),
				),
			)
			.where(
				and(
					eq(revisions.id, input.revisionId),
					eq(revisions.definitionId, input.definitionId),
					eq(revisions.organizationId, input.organizationId),
					eq(definitions.tediId, input.tediId),
				),
			),
	);
	try {
		await db.batch([
			insertRun,
			...pinnedCaseIds.map((caseId) =>
				db.insert(caseRuns).values({
					id: crypto.randomUUID(),
					runId: input.id,
					caseId,
					homeRunId: `eval-${input.id}-${caseId}`,
					createdAt: now,
					updatedAt: now,
				}),
			),
		] as any);
		const created = await getRunByIdempotency(
			db,
			input.organizationId,
			input.idempotencyKey,
		);
		if (!created)
			throw new Error("Tenant behavioral eval run ownership mismatch");
		assertSameRunRequest(created);
		return { run: created, created: true as const };
	} catch (error) {
		const raced = await getRunByIdempotency(
			db,
			input.organizationId,
			input.idempotencyKey,
		);
		if (raced) return assertSameRunRequest(raced);
		throw error;
	}
}

export async function getTenantBehavioralEvalRunDetail(
	db: DbQueryClient,
	organizationId: string,
	runId: string,
) {
	const [run] = await db
		.select()
		.from(runs)
		.where(and(eq(runs.id, runId), eq(runs.organizationId, organizationId)))
		.limit(1);
	if (!run) return undefined;
	const cases = await db
		.select()
		.from(caseRuns)
		.where(eq(caseRuns.runId, runId));
	const assertions = cases.length
		? await db
				.select()
				.from(results)
				.where(or(...cases.map((c) => eq(results.caseRunId, c.id)))!)
		: [];
	const attemptRows = cases.length
		? await db
				.select()
				.from(attempts)
				.where(
					// bound-params: a pinned eval revision has at most 20 cases.
					inArray(
						attempts.caseRunId,
						cases.map((c) => c.id),
					),
				)
				.orderBy(attempts.caseRunId, attempts.attemptNumber)
		: [];
	return {
		run,
		caseRuns: cases,
		caseAttempts: attemptRows,
		assertionResults: assertions,
	};
}

export async function listTenantBehavioralEvalRuns(
	db: DbQueryClient,
	organizationId: string,
	definitionId: string | undefined,
	limit: number,
) {
	return db
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.organizationId, organizationId),
				definitionId ? eq(runs.definitionId, definitionId) : undefined,
			),
		)
		.orderBy(desc(runs.createdAt))
		.limit(Math.min(100, limit));
}
