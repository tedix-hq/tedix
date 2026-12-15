import type { OsDerivedAccessEnvelope } from "@tedix/api-contract/schemas/os-collaboration";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	and,
	desc,
	eq,
	gt,
	inArray,
	isNull,
	lt,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	coreStore,
	jsonParameter,
	likeText,
} from "../../core-store/dialect";
import {
	type SkillRun,
	type SkillRunStatus,
	skillEntries as d1SkillEntries,
	skillRuns as d1SkillRuns,
	skillWorkflowSources as d1SkillWorkflowSources,
} from "../../schema/cognitive";
import { toJsonValue } from "../../utils/json";
import {
	boundedRunLimit,
	skillRunEnvironmentCondition,
	type SkillRunRuntimeEnvironment,
} from "./shared";

export interface CreatePinnedSkillRunParams {
	runId: string;
	skillId: string;
	tediId: string;
	orgId: string;
	workflowInstanceId: string;
	params: unknown;
	workflowSource?: string | null;
	skillDoc?: string | null;
	skillRevision?: number | null;
	skillSlug?: string | null;
	capabilityManifest?: unknown;
	resourceAccessEnvelope?: OsDerivedAccessEnvelope;
	certification?: boolean;
	createdBy?: string | null;
	workItemId?: string | null;
	originTediRunId?: string | null;
	runtimeEnvironment: SkillRunRuntimeEnvironment;
}

/** Source and run reference commit together; retries cannot overwrite a revision. */
export async function createPinnedSkillRun(
	db: DbClient,
	input: CreatePinnedSkillRunParams,
): Promise<void> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const skillWorkflowSources = coreTable(db, d1SkillWorkflowSources);
	const hash = input.workflowSource
		? await sha256Hex(input.workflowSource)
		: null;
	const run = db.insert(skillRuns).values({
		id: input.runId,
		skillId: input.skillId,
		tediId: input.tediId,
		organizationId: input.orgId,
		workflowInstanceId: input.workflowInstanceId,
		params: toJsonValue(input.params ?? {}) as Record<string, JsonValue>,
		status: "failed",
		error: "WORKFLOW_ADMISSION_PENDING: workflow create not yet observed",
		startedAt: new Date().toISOString(),
		workflowSource: null,
		workflowSourceHash: hash,
		skillDoc: input.skillDoc ?? null,
		skillRevision: input.skillRevision ?? null,
		skillSlug: input.skillSlug ?? null,
		capabilityManifest:
			input.capabilityManifest == null
				? null
				: (toJsonValue(input.capabilityManifest) as Record<string, JsonValue>),
		runtimeEnvironment: input.runtimeEnvironment,
		certification: input.certification ?? false,
		createdBy: input.createdBy ?? null,
		workItemId: input.workItemId ?? null,
		originTediRunId: input.originTediRunId ?? null,
		resourceAccessEnvelope: input.resourceAccessEnvelope ?? null,
	});
	if (hash && input.workflowSource) {
		await db.batch([
			db
				.insert(skillWorkflowSources)
				.values({
					skillId: input.skillId,
					sha256: hash,
					workflowSource: input.workflowSource,
				})
				.onConflictDoNothing(),
			run,
		]);
	} else await run;
}

/**
 * Open runs hold a slot under a per-skill cap: live statuses plus a pending or
 * ambiguous engine admission. `since` bounds the scan so a row stuck in
 * admission cannot hold a slot forever.
 */
function openSkillRunCondition(
	db: DbClient,
	input: {
		organizationId: string;
		skillId: string;
		runtimeEnvironment: SkillRunRuntimeEnvironment;
		since: string;
	},
): SQL {
	const skillRuns = coreTable(db, d1SkillRuns);
	return and(
		eq(skillRuns.organizationId, input.organizationId),
		eq(skillRuns.skillId, input.skillId),
		skillRunEnvironmentCondition(db, input.runtimeEnvironment),
		gt(skillRuns.startedAt, input.since),
		isNull(skillRuns.workflowRetiredAt),
		or(
			inArray(skillRuns.status, ["queued", "running", "paused"]),
			and(
				eq(skillRuns.status, "failed"),
				or(
					likeText(db, skillRuns.error, "WORKFLOW_ADMISSION_PENDING:%"),
					likeText(db, skillRuns.error, "WORKFLOW_ADMISSION_CREATE_FAILED:%"),
				),
			),
		),
	)!;
}

/**
 * Insert a pinned run only while fewer than `cap.max` runs of the same skill
 * are open in the organization. D1 serializes the conditional insert.
 * Postgres locks the skill/environment before counting in the same batch,
 * so concurrent capped admissions cannot both take the last slot.
 * Returns false when the cap refused the run.
 */
export async function createPinnedSkillRunWithinCap(
	db: DbClient,
	input: CreatePinnedSkillRunParams,
	cap: { max: number; since: string },
): Promise<boolean> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const skillEntries = coreTable(db, d1SkillEntries);
	const skillWorkflowSources = coreTable(db, d1SkillWorkflowSources);
	const hash = input.workflowSource
		? await sha256Hex(input.workflowSource)
		: null;
	const source =
		hash && input.workflowSource
			? db
					.insert(skillWorkflowSources)
					.values({
						skillId: input.skillId,
						sha256: hash,
						workflowSource: input.workflowSource,
					})
					.onConflictDoNothing()
			: undefined;
	const json = (value: unknown) =>
		value == null ? sql`NULL` : jsonParameter(db, toJsonValue(value));
	const bound = (value: unknown, column: string) => sql`${value}`.as(column);
	// insert ... select from the run's own skill row: the open-run count and
	// the insert are one statement.
	const run = db
		.insert(skillRuns)
		.select(
			db
				.select({
					id: bound(input.runId, "id"),
					skillId: bound(input.skillId, "skill_id"),
					tediId: bound(input.tediId, "tedi_id"),
					organizationId: bound(input.orgId, "organization_id"),
					workflowInstanceId: bound(
						input.workflowInstanceId,
						"workflow_instance_id",
					),
					params: bound(json(input.params ?? {}), "params"),
					status: bound("failed", "status"),
					error: bound(
						"WORKFLOW_ADMISSION_PENDING: workflow create not yet observed",
						"error",
					),
					startedAt: bound(new Date().toISOString(), "started_at"),
					workflowSourceHash: bound(hash, "workflow_source_hash"),
					skillDoc: bound(input.skillDoc ?? null, "skill_doc"),
					skillRevision: bound(input.skillRevision ?? null, "skill_revision"),
					skillSlug: bound(input.skillSlug ?? null, "skill_slug"),
					capabilityManifest: bound(
						json(input.capabilityManifest),
						"capability_manifest",
					),
					runtimeEnvironment: bound(
						input.runtimeEnvironment,
						"runtime_environment",
					),
					certification: bound(
						booleanValue(db, input.certification ?? false),
						"certification",
					),
					createdBy: bound(input.createdBy ?? null, "created_by"),
					workItemId: bound(input.workItemId ?? null, "work_item_id"),
					originTediRunId: bound(
						input.originTediRunId ?? null,
						"origin_tedi_run_id",
					),
					resourceAccessEnvelope: bound(
						json(input.resourceAccessEnvelope),
						"resource_access_envelope",
					),
				})
				.from(skillEntries)
				.where(
					and(
						eq(skillEntries.id, input.skillId),
						eq(skillEntries.organizationId, input.orgId),
						lt(
							db.$count(
								skillRuns,
								openSkillRunCondition(db, {
									organizationId: input.orgId,
									skillId: input.skillId,
									runtimeEnvironment: input.runtimeEnvironment,
									since: cap.since,
								}),
							),
							cap.max,
						),
					),
				),
		)
		.returning({ id: skillRuns.id });
	let rows: { id: string }[];
	if (coreStore(db) === "postgres") {
		// Serialize cap admissions before the INSERT's READ COMMITTED snapshot.
		// A lock inside that INSERT would still count a pre-wait snapshot.
		const lock = db
			.select({
				lock: sql`pg_advisory_xact_lock(hashtextextended(${JSON.stringify([input.orgId, input.skillId, input.runtimeEnvironment])}, 0))`,
			})
			.from(skillEntries)
			.where(
				and(
					eq(skillEntries.id, input.skillId),
					eq(skillEntries.organizationId, input.orgId),
				),
			)
			.limit(1);
		const results = await db.batch(source ? [lock, source, run] : [lock, run]);
		rows = results[results.length - 1] as { id: string }[];
	} else {
		rows = source ? (await db.batch([source, run]))[1] : await run;
	}
	return rows.length > 0;
}

/** Open runs of one skill, newest first, for a cap refusal. */
export async function listOpenSkillRunsForSkill(
	db: DbClient,
	input: {
		organizationId: string;
		skillId: string;
		runtimeEnvironment: SkillRunRuntimeEnvironment;
		since: string;
		limit: number;
	},
): Promise<
	Array<{
		openRunId: string;
		openRunTediId: string;
		openRunStartedAt: string | null;
	}>
> {
	const skillRuns = coreTable(db, d1SkillRuns);
	return db
		.select({
			openRunId: skillRuns.id,
			openRunTediId: skillRuns.tediId,
			openRunStartedAt: skillRuns.startedAt,
		})
		.from(skillRuns)
		.where(openSkillRunCondition(db, input))
		.orderBy(desc(skillRuns.startedAt))
		.limit(boundedRunLimit(input.limit, 20));
}

export interface CreateSkillRunArgs {
	id?: string;
	organizationId: string;
	skillId: string;
	tediId: string;
	workflowInstanceId: string;
	executionEpoch?: number;
	runtimeEnvironment: "development" | "staging" | "production";
	status?: SkillRunStatus;
	params?: Record<string, JsonValue> | null;
	capabilityManifest?: Record<string, JsonValue> | null;
	resourceAccessEnvelope?: OsDerivedAccessEnvelope | null;
	createdBy?: string | null;
	workItemId?: string | null;
}

export async function createSkillRun(
	db: DbClient,
	args: CreateSkillRunArgs,
): Promise<SkillRun> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const id = args.id ?? crypto.randomUUID();
	const [created] = await db
		.insert(skillRuns)
		.values({
			id,
			organizationId: args.organizationId,
			skillId: args.skillId,
			tediId: args.tediId,
			workflowInstanceId: args.workflowInstanceId,
			executionEpoch: args.executionEpoch ?? 0,
			runtimeEnvironment: args.runtimeEnvironment,
			status: args.status ?? "queued",
			params: args.params ?? null,
			capabilityManifest: args.capabilityManifest ?? null,
			resourceAccessEnvelope: args.resourceAccessEnvelope ?? null,
			createdBy: args.createdBy ?? null,
			workItemId: args.workItemId ?? null,
		})
		.returning();
	if (!created) throw new Error(`Failed to create skill run: ${id}`);
	return created;
}
