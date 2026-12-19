import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonRead,
	jsonType,
	sqliteIndexHint,
} from "../../core-store/dialect";
import { chunkForBoundParams } from "../../utils/batch";
import {
	type WorkAttempt,
	type WorkAttemptOutcome,
	type WorkAttemptRuntimeState,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { workEvidence as d1WorkEvidence } from "../../schema/work-evidence";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";

function deliverySummaryColumns(db: DbQueryClient) {
	const attempt = coreTable(db, d1WorkAttempts);
	const prior = alias(attempt, "prior_landing");
	const evidence = coreTable(db, d1WorkEvidence);
	const postgres = coreStore(db) === "postgres";
	const refs = jsonRead(
		db,
		attempt.metadata,
		["laneResult", "evidenceRefs"],
		"json",
	);
	const cited = postgres
		? sql`jsonb_array_elements_text(CASE WHEN jsonb_typeof(${refs}) = 'array' THEN ${refs} ELSE '[]'::jsonb END)`
		: sql`json_each(${refs})`;
	const proof = db
		.select({ id: evidence.id })
		.from(evidence)
		.where(
			and(
				eq(evidence.orgId, attempt.orgId),
				eq(evidence.workItemId, attempt.workItemId),
				eq(evidence.attemptId, attempt.id),
				sql`${evidence.claimKey} = 'verification' AND ${evidence.kind} = 'test_report'
			AND ${evidence.disposition} IN ('pending', 'accepted')
			AND EXISTS (SELECT 1 FROM ${cited} AS cited WHERE cited.value IN (${evidence.id}, ${evidence.uri}))`,
			),
		);
	const landed = db
		.select({ finishedAt: prior.finishedAt })
		.from(prior)
		.where(
			and(
				eq(prior.orgId, attempt.orgId),
				eq(prior.workItemId, attempt.workItemId),
				sql`${prior.outcome} = 'landed_unverified' AND ${prior.finishedAt} <= ${attempt.finishedAt}`,
				eq(
					jsonRead(db, prior.metadata, ["settlement", "commitShas"]),
					jsonRead(db, attempt.metadata, ["settlement", "commitShas"]),
				),
				sql`COALESCE(${jsonRead(db, prior.metadata, ["settlement", "repository"])}, '') =
			COALESCE(${jsonRead(db, attempt.metadata, ["settlement", "repository"])}, '')`,
			),
		)
		.orderBy(asc(prior.finishedAt))
		.limit(1);
	return {
		// Record the first landing receipt for this exact commit set. The
		// verification finish is measured independently of board closeout.
		landedAt: sql<string | null>`(${landed})`.as("delivery_landed_at"),
		verifiedAt: sql<
			string | null
		>`CASE WHEN ${attempt.outcome} = 'succeeded' AND EXISTS ${proof} THEN ${attempt.finishedAt} END`.as(
			"delivery_verified_at",
		),
		remaining: sql<
			string | null
		>`COALESCE(${jsonRead(db, attempt.metadata, ["laneResult", "unverified"])}, ${jsonRead(db, attempt.metadata, ["laneResult", "remaining"])})`.as(
			"delivery_remaining",
		),
	};
}

export async function listLatestWorkAttemptSummaries(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemIds: string[];
		includeDelivery?: boolean;
		includeCommitProof?: boolean;
		includeCiEvidence?: boolean;
		includeFirstStart?: boolean;
		includeAttemptNumber?: boolean;
	},
) {
	const summaries = new Map<
		string,
		{
			attemptId: string;
			runtimeState: WorkAttemptRuntimeState;
			outcome: WorkAttemptOutcome | null;
			finishedAt: string | null;
			workItemVersion: number | null;
			firstAttemptStartedAt?: string | null;
			attemptNumber?: number;
			commitProof?: { shas: string[]; repository: string | null };
			ci?: { runId: number; commitSha: string; href: string };
			delivery?: {
				landedAt: string | null;
				verifiedAt: string | null;
				remaining: string | null;
			};
		}
	>();
	const delivery = params.includeDelivery
		? deliverySummaryColumns(db)
		: undefined;
	const ids = [...new Set(params.workItemIds)];
	const postgres = coreStore(db) === "postgres";
	const workAttempts = coreTable(db, d1WorkAttempts);
	const settlementPath = ["settlement"];
	const firstAttempt = alias(workAttempts, "first_attempt");
	const firstStart = params.includeFirstStart
		? db
				.select({ startedAt: firstAttempt.startedAt })
				.from(firstAttempt)
				.where(
					and(
						eq(firstAttempt.orgId, workAttempts.orgId),
						eq(firstAttempt.workItemId, workAttempts.workItemId),
					),
				)
				.orderBy(asc(firstAttempt.attemptNumber))
				.limit(1)
		: undefined;
	// Postgres binds the whole ID set in one pass; D1 keeps 50 per VALUES list.
	const chunk = postgres ? Math.max(ids.length, 1) : 50;
	for (let offset = 0; offset < ids.length; offset += chunk) {
		// Start from the requested IDs so the outer read cannot scan Attempt history.
		const requested = db
			.select({ workItemId: sql<string>`column1`.as("work_item_id") })
			.from(
				sql`(VALUES ${sql.join(
					ids.slice(offset, offset + chunk).map((id) => sql`(${id})`),
					sql`, `,
				)})`,
			)
			.as("requested");
		const latestId = db
			.select({ id: workAttempts.id })
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.orgId, params.orgId),
					eq(workAttempts.workItemId, requested.workItemId),
				),
			)
			.orderBy(desc(workAttempts.startedAt), desc(workAttempts.id))
			.limit(1);
		const latestIds = db
			.select({ id: sql<string>`(${latestId})` })
			.from(requested);
		const rows = await db
			.select({
				workItemId: workAttempts.workItemId,
				attemptId: workAttempts.id,
				runtimeState: workAttempts.runtimeState,
				outcome: workAttempts.outcome,
				finishedAt: workAttempts.finishedAt,
				...delivery,
				...(params.includeCommitProof || params.includeCiEvidence
					? {
							settlementJson: sql<
								string | null
							>`CASE WHEN ${jsonType(db, workAttempts.metadata, settlementPath)} = 'object'
								THEN ${jsonRead(db, workAttempts.metadata, settlementPath)} END`,
							mergeRepository: jsonRead(db, workAttempts.metadata, [
								"repositoryLifecycle",
								"merge",
								"repository",
							]),
						}
					: {}),
				...(params.includeCiEvidence
					? {
							laneRepositoryProof: jsonRead(
								db,
								workAttempts.metadata,
								["laneResult", "repositoryProof"],
								"json",
							).as("lane_repository_proof"),
						}
					: {}),
				...(params.includeAttemptNumber
					? { attemptNumber: workAttempts.attemptNumber }
					: {}),
				...(firstStart
					? {
							firstAttemptStartedAt: sql<string | null>`(${firstStart})`.as(
								"first_attempt_started_at",
							),
						}
					: {}),
				workItemVersion: sql<number | null>`${
					postgres
						? sql`CASE WHEN jsonb_typeof(${workAttempts.metadata} #> '{dispatchVersion}') = 'number' THEN (${workAttempts.metadata} #>> '{dispatchVersion}')::int END`
						: sql`json_extract(${workAttempts.metadata}, '$.dispatchVersion')`
				}`,
			})
			.from(workAttempts)
			.where(
				// Materialize the bounded ID set on Postgres: a semi-join can
				// hash against a sequential scan of the whole Attempt table.
				postgres
					? sql`${workAttempts.id} = ANY(ARRAY(${latestIds}))`
					: // bound-params: VALUES is chunked to 50 IDs; org and LIMIT add at most three binds.
						inArray(workAttempts.id, latestIds),
			);
		for (const {
			workItemId,
			landedAt,
			verifiedAt,
			remaining,
			settlementJson,
			mergeRepository,
			laneRepositoryProof,
			...row
		} of rows) {
			const settlement = settlementJson
				? WorkAttemptSettlementSchema.safeParse(JSON.parse(settlementJson)).data
				: undefined;
			const shas = [...new Set(workSettlementCommits(settlement))];
			const repository =
				settlement && "repository" in settlement
					? (settlement.repository ?? mergeRepository)
					: mergeRepository;
			const ci = params.includeCiEvidence
				? readAttemptCiEvidence(settlement, laneRepositoryProof)
				: undefined;
			summaries.set(workItemId, {
				...row,
				...(ci ? { ci } : {}),
				...(params.includeCommitProof && shas.length
					? {
							commitProof: {
								shas,
								repository:
									typeof repository === "string" &&
									/^[\w.-]+\/[\w.-]+$/.test(repository)
										? repository
										: null,
							},
						}
					: {}),
				...(delivery
					? {
							delivery: {
								landedAt: landedAt ?? null,
								verifiedAt: verifiedAt ?? null,
								remaining: typeof remaining === "string" ? remaining : null,
							},
						}
					: {}),
				workItemVersion: Number.isInteger(row.workItemVersion)
					? row.workItemVersion
					: null,
			});
		}
	}
	return summaries;
}

function readAttemptCiEvidence(
	settlement: ReturnType<typeof WorkAttemptSettlementSchema.parse> | undefined,
	proof: unknown,
) {
	if (
		settlement?.mode === "repository_commit" ||
		settlement?.mode === "verified_existing"
	) {
		const href = settlement.evidenceUri;
		if (
			/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/attempts\/\d+)?$/.test(
				href,
			)
		)
			return {
				runId: settlement.runId,
				commitSha: settlement.runCommitSha,
				href,
			};
	}
	if (typeof proof === "string") {
		try {
			proof = JSON.parse(proof);
		} catch {
			return;
		}
	}
	if (!proof || typeof proof !== "object") return;
	const { repository, runId, commitSha } = proof as Record<string, unknown>;
	if (
		typeof repository === "string" &&
		/^[\w.-]+\/[\w.-]+$/.test(repository) &&
		typeof runId === "number" &&
		Number.isSafeInteger(runId) &&
		runId > 0 &&
		typeof commitSha === "string" &&
		/^[a-f0-9]{40}$/i.test(commitSha)
	)
		return {
			runId,
			commitSha,
			href: `https://github.com/${repository}/actions/runs/${runId}`,
		};
}

export async function getWorkItemIdForAttempt(
	db: DbQueryClient,
	params: { orgId: string; attemptId: string },
): Promise<string | undefined> {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const [attempt] = await db
		.select({ workItemId: workAttempts.workItemId })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.id, params.attemptId),
			),
		)
		.limit(1);
	return attempt?.workItemId;
}

/** Historical read; deliberately does not grant a live Attempt's write authority. */
export async function getRecordedWorkItemAttempt(
	db: DbQueryClient,
	params: { orgId: string; workItemId: string; attemptId: string },
): Promise<WorkAttempt | null> {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const [attempt] = await db
		.select()
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				eq(workAttempts.id, params.attemptId),
			),
		)
		.limit(1);
	return attempt ?? null;
}

function workItemAttemptPageQuery(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		cursor?: { startedAt: string; id: string };
		limit?: number;
	},
) {
	const limit = Math.min(Math.max(1, Math.trunc(params.limit ?? 50)), 100);
	const workAttempts = coreTable(db, d1WorkAttempts);
	return db
		.select()
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				params.cursor
					? or(
							lt(workAttempts.startedAt, params.cursor.startedAt),
							and(
								eq(workAttempts.startedAt, params.cursor.startedAt),
								lt(workAttempts.id, params.cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(workAttempts.startedAt), desc(workAttempts.id))
		.limit(limit + 1);
}

function attemptPage(rows: WorkAttempt[], limit: number) {
	const data = rows.slice(0, limit),
		last = data.at(-1);
	return {
		data,
		nextCursor:
			rows.length > limit && last
				? { startedAt: last.startedAt, id: last.id }
				: null,
	};
}

export async function listWorkItemAttempts(
	db: DbQueryClient,
	params: Parameters<typeof workItemAttemptPageQuery>[1],
) {
	const limit = Math.min(Math.max(1, Math.trunc(params.limit ?? 50)), 100);
	return attemptPage(
		await workItemAttemptPageQuery(db, { ...params, limit }),
		limit,
	);
}

export async function listWorkItemAttemptPages(
	db: DbQueryClient,
	orgId: string,
	workItemIds: readonly string[],
	limit: number,
) {
	const [first, ...rest] = [...new Set(workItemIds)];
	if (!first) return [];
	const query = (workItemId: string) =>
		workItemAttemptPageQuery(db, { orgId, workItemId, limit });
	const pages = await db.batch([query(first), ...rest.map(query)]);
	return [first, ...rest].map((workItemId, i) => ({
		workItemId,
		...attemptPage(pages[i]!, limit),
	}));
}

/**
 * Runtime states in which an Attempt still holds its Work Item. Mirrors the
 * partial index `idx_work_attempt_live` and the schema CHECK that pairs a live
 * state with a null `finishedAt`/`outcome` — keep the three in step.
 */
export const LIVE_WORK_ATTEMPT_RUNTIME_STATES = [
	"queued",
	"running",
	"waiting",
	"retrying",
] as const;

export type LiveWorkAttemptHolder = {
	attemptId: string;
	executorType: string;
	executorId: string;
	agentSession: string | null;
	startedAt: string;
	heartbeatAt: string;
	expiresAt: string | null;
};

/**
 * Live Attempt rows for one org, newest first. `chunk` limits them to those
 * Work Items; each caller passes at most 50 ids (D1 bound-parameter ceiling).
 */
function selectLiveAttemptRows(
	db: DbQueryClient,
	orgId: string,
	limit: number,
	chunk?: string[],
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return (
		db
			.select({
				workItemId: workAttempts.workItemId,
				attemptId: workAttempts.id,
				executorType: workAttempts.executorType,
				executorId: workAttempts.executorId,
				externalSessionKey: workAttempts.externalSessionKey,
				startedAt: workAttempts.startedAt,
				heartbeatAt: workAttempts.heartbeatAt,
				expiresAt: workAttempts.expiresAt,
			})
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.orgId, orgId),
					inArray(workAttempts.runtimeState, [
						...LIVE_WORK_ATTEMPT_RUNTIME_STATES,
					]),
					chunk ? inArray(workAttempts.workItemId, chunk) : undefined,
				),
			)
			// `+started_at` keeps the planner off idx_work_attempt_org_started, which
			// it otherwise picks for the sort and then walks every Attempt the
			// organization ever made (17k rows read per call on 7 Nov). With no index
			// for the sort it filters through idx_work_attempt_org_state_started and
			// sorts the few live rows (39 read). Postgres orders the text column.
			.orderBy(
				coreStore(db) === "postgres"
					? desc(workAttempts.startedAt)
					: sql`${sqliteIndexHint(db, workAttempts.startedAt)} desc`,
			)
			.limit(limit)
	);
}

/**
 * Who currently holds each Work Item in this org, keyed by work item id.
 *
 * Pass `workItemIds` (the page being shown) so the read covers only those
 * items. Without it the read is org-wide and capped by `limit`, so items
 * outside the newest live Attempts show no holder.
 *
 * Deliberately a SEPARATE query rather than a join onto the list page. Two
 * reasons, both load-bearing: D1 batch results are object rows and collapse
 * two selected columns sharing an output name before Drizzle maps them, so a
 * join here would have to carry `prefixedColumns()` forever; and the list page
 * may return up to 100 ids, which with the org id would sit exactly at D1's
 * 100 bound-parameter ceiling. Filtering by org and live state instead takes
 * five parameters regardless of page size.
 *
 * Live attempts are few — they expire on a short lease — so `limit` exists to
 * bound a pathological org rather than to paginate. Callers get whatever fits;
 * a missing holder renders as "no live attempt", which is also what a caller
 * would conclude from a stale read a moment later.
 */
export async function listLiveWorkAttemptHolders(
	db: DbQueryClient,
	params: { orgId: string; limit?: number; workItemIds?: readonly string[] },
): Promise<Map<string, LiveWorkAttemptHolder>> {
	const limit = Math.min(Math.max(Math.trunc(params.limit ?? 200), 1), 500);
	const rowSets = params.workItemIds
		? await Promise.all(
				chunkForBoundParams([...new Set(params.workItemIds)], 50).map((chunk) =>
					selectLiveAttemptRows(db, params.orgId, limit, chunk),
				),
			)
		: [await selectLiveAttemptRows(db, params.orgId, limit)];
	const rows = rowSets.flat();
	const holders = new Map<string, LiveWorkAttemptHolder>();
	for (const row of rows) {
		// Ordered newest first, so the first row for an item is the current one.
		if (holders.has(row.workItemId)) continue;
		holders.set(row.workItemId, {
			attemptId: row.attemptId,
			executorType: row.executorType,
			executorId: row.executorId,
			agentSession: row.externalSessionKey ?? null,
			startedAt: row.startedAt,
			heartbeatAt: row.heartbeatAt,
			expiresAt: row.expiresAt ?? null,
		});
	}
	return holders;
}

/** An approval may follow one admitted lane, never an arbitrary Work selected by a machine. */
export async function findAgentApprovalWork(
	db: DbQueryClient,
	p: {
		orgId: string;
		principalId: string;
		externalSessionKey: string;
		now: string;
	},
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItems = coreTable(db, d1WorkItems);
	const rows = await db
		.select({
			workItemId: workAttempts.workItemId,
			attemptId: workAttempts.id,
			accountableOwnerType: workItems.accountableOwnerType,
			accountableOwnerId: workItems.accountableOwnerId,
			reviewerType: workItems.reviewerType,
			reviewerId: workItems.reviewerId,
		})
		.from(workAttempts)
		.innerJoin(
			workItems,
			and(
				eq(workItems.id, workAttempts.workItemId),
				eq(workItems.orgId, workAttempts.orgId),
			),
		)
		.where(
			and(
				eq(workAttempts.orgId, p.orgId),
				eq(workAttempts.executorType, "external_agent"),
				eq(workAttempts.executorId, p.principalId),
				eq(workAttempts.externalSessionKey, p.externalSessionKey),
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				isNull(workAttempts.outcome),
				sql`${workAttempts.admissionId} IS NOT NULL`,
				sql`${workAttempts.expiresAt} > ${p.now}`,
			),
		)
		.limit(2);
	return rows.length === 1 ? rows[0] : undefined;
}
