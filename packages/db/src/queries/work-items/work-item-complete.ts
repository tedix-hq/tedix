import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	jsonParameter,
} from "../../core-store/dialect";
import { kernelRuntimeRuns } from "../../schema/kernel-runtime-runs";
import { runtimeSubmissions } from "../../schema/runtime-submissions";
import { organizationMembers } from "../../schema/organization-members";
import { tedis } from "../../schema/tedis";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	containsCardSecret,
	CARD_SECRET_MESSAGE,
} from "@tedix/api-contract/utils/card-secrets";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { policyPacks } from "../../schema/control-plane";
import { workAdmissions } from "../../schema/work-factory";
import { kernelRequests } from "../../schema/kernel-requests";
import { workAttempts } from "../../schema/work-attempts";
import { workEvents } from "../../schema/work-events";
import {
	type WorkItem,
	workItemComments,
	workItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import { normalizeWorkItemRow } from "./normalization";
import { workReviewPolicy } from "@tedix/db/queries/work-items/work-review-policy";
import { settlementVerification } from "@tedix/db/queries/work-items/review-steps";
import { retireDecisionReviews } from "./decision-review-retirement";
import {
	getScopedWorkItem,
	selectedStoredColumns,
	type WorkActor,
	WorkFactoryError,
} from "./factory-state";
import { lifecycleEventInsert } from "@tedix/db/queries/work-items/work-item-lifecycle-statements";

export interface NativeStewardCloseoutFence {
	homeRunId: string;
	runId: string;
	linkedWorkItemId: string;
	coordinatorAttemptId: string;
	coordinatorAdmissionId: string;
	ownerUserId: string;
	tediId: string;
	targetWorkItemVersion: number;
	sourceAttemptId: string;
	sourceAttemptMetadata: Record<string, JsonValue>;
	sourceCommit: string;
	repositoryTargetId: string;
	policyPackId: string;
	policyDefinition: string;
	capabilityPlanJson: string;
	tediPolicyPackId: string | null;
	tediPolicyDefinition: string | null;
	autonomyLessonClasses: string[];
}

export async function completeWorkItem(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		actor: WorkActor;
		expectedWorkItemVersion?: number;
		completedAt?: string;
		requirePendingHandIn?: boolean;
		nativeStewardCloseout?: NativeStewardCloseoutFence;
		reclassifiedImplementationAttemptId?: string;
		/** Internal timer closeout, fenced against a changed request, policy or Attempt. */
		verifiedDispatcherDelivery?: {
			requestId: string;
			ownerUserId: string;
			requestVersion: number;
			attemptId: string;
			policyPackId: string;
			policyDefinition: string;
		};
		closingComment?: {
			id: string;
			body: string;
			metadata?: Record<string, JsonValue>;
		};
	},
): Promise<WorkItem> {
	const storeKernelRuntimeRuns = coreTable(db, kernelRuntimeRuns);
	const storeRuntimeSubmissions = coreTable(db, runtimeSubmissions);
	const storeOrganizationMembers = coreTable(db, organizationMembers);
	const storeTedis = coreTable(db, tedis);
	const storePolicyPacks = coreTable(db, policyPacks);
	const storeWorkAdmissions = coreTable(db, workAdmissions);
	const storeKernelRequests = coreTable(db, kernelRequests);
	const storeWorkAttempts = coreTable(db, workAttempts);
	const storeWorkEvents = coreTable(db, workEvents);
	const storeWorkItemComments = coreTable(db, workItemComments);
	const storeWorkItems = coreTable(db, workItems);
	const completedAt = params.completedAt ?? new Date().toISOString();
	if (
		params.closingComment &&
		containsCardSecret([
			params.closingComment.body,
			params.closingComment.metadata,
		])
	)
		throw new Error(CARD_SECRET_MESSAGE);
	const item = await getScopedWorkItem(db, params.orgId, params.workItemId);
	// Completion is idempotent. Any peer that re-issues complete on an already
	// completed item reads the settled row back rather than failing, so a
	// double-send drains instead of deadlocking the item.
	const native = params.nativeStewardCloseout;
	const nativeCommentId = native
		? `${native.homeRunId}:steward-closeout:${item.id}:v${native.targetWorkItemVersion}`
		: null;
	if (
		native &&
		(params.actor.type !== "tedi" ||
			params.actor.id !== native.tediId ||
			params.expectedWorkItemVersion !== native.targetWorkItemVersion ||
			params.closingComment?.id !== nativeCommentId ||
			item.id === native.linkedWorkItemId)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Native steward completion proof is mismatched",
		);
	if (item.disposition === "completed") {
		if (
			native &&
			(item.version !== native.targetWorkItemVersion + 1 ||
				item.metadata?.completionCommentId !== nativeCommentId)
		)
			throw new WorkFactoryError(
				"NOT_READY",
				"Completed Work does not match this native closeout receipt",
			);
		return item;
	}
	if (item.reviewOfWorkItemId)
		throw new WorkFactoryError(
			"NOT_READY",
			"Settle the assigned review or fix Attempt to close this Work",
		);
	if (
		(params.requirePendingHandIn &&
			(!item.handedInAt || item.reviewPolicy !== "approval")) ||
		(!item.handedInAt &&
			item.reviewPolicy === "approval" &&
			item.metadata?.handInFeedback)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work needs a new hand-in before approval",
		);
	if (
		params.requirePendingHandIn &&
		params.expectedWorkItemVersion !== item.version
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"This hand-in changed before it could be approved",
		);
	if (
		item.handedInAt &&
		(workReviewPolicy(item) !== "approval" ||
			params.actor.type !== "user" ||
			params.actor.id !== item.reviewerId)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work is waiting for its assigned reviewer",
		);
	if (item.disposition !== "accepted")
		throw new WorkFactoryError(
			"ACCEPTANCE_REQUIRED",
			"Only accepted work can complete",
		);
	const delivery = params.verifiedDispatcherDelivery;
	const implementationId = params.reclassifiedImplementationAttemptId;
	const implementationAttemptParameter = (value: string | undefined) =>
		coreStore(db) === "postgres"
			? sql`${value ?? null}::text`
			: sql`${value ?? null}`;
	if (
		implementationId &&
		(params.actor.type !== "external_agent" ||
			!params.actor.sessionId ||
			params.expectedWorkItemVersion === undefined ||
			item.workKind !== "design")
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Implementation closeout proof is mismatched",
		);
	if (
		params.actor.delegatedCompletion &&
		params.actor.type !== "external_agent"
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Delegated completion proof is mismatched",
		);
	const completeMutation = db
		.update(storeWorkItems)
		.set({
			disposition: "completed",
			...(implementationId
				? {
						workKind: "coding" as const,
						admissionSpecRevision: crypto.randomUUID(),
					}
				: {}),
			completedAt,
			updatedAt: completedAt,
			...(params.closingComment
				? {
						metadata: {
							...item.metadata,
							completionCommentId: params.closingComment.id,
						},
					}
				: {}),
			version: sql`${storeWorkItems.version} + 1`,
		})
		.where(
			and(
				eq(storeWorkItems.id, params.workItemId),
				eq(storeWorkItems.orgId, params.orgId),
				eq(
					storeWorkItems.version,
					params.expectedWorkItemVersion ?? item.version,
				),
				eq(storeWorkItems.disposition, "accepted"),
				params.actor.type === "external_agent"
					? params.actor.delegatedCompletion
						? sql`EXISTS (SELECT 1 FROM ${storeWorkAttempts} delegated_attempt WHERE delegated_attempt.org_id=${params.orgId} AND delegated_attempt.work_item_id=${params.workItemId} AND delegated_attempt.id=${params.actor.delegatedCompletion.attemptId} AND delegated_attempt.runtime_state='finished' AND (delegated_attempt.outcome='succeeded' OR (delegated_attempt.outcome='landed_unverified' AND ${jsonRead(db, sql`delegated_attempt.metadata`, ["settlement", "mode"])} IN ('commit','existing_commits','local_branch','verified_existing','repository_commit'))) AND delegated_attempt.finished_at IS NOT NULL AND (delegated_attempt.expires_at IS NULL OR delegated_attempt.finished_at < delegated_attempt.expires_at) AND NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} delegated_newer WHERE delegated_newer.org_id=delegated_attempt.org_id AND delegated_newer.work_item_id=delegated_attempt.work_item_id AND delegated_newer.attempt_number>delegated_attempt.attempt_number))`
						: sql`EXISTS (SELECT 1 FROM ${storeWorkAttempts} completed_attempt WHERE completed_attempt.org_id=${params.orgId} AND completed_attempt.work_item_id=${params.workItemId} AND (${implementationAttemptParameter(implementationId)} IS NULL OR completed_attempt.id=${implementationAttemptParameter(implementationId)}) AND completed_attempt.executor_type='external_agent' AND completed_attempt.executor_id=${params.actor.id} AND completed_attempt.executor_session_id=${params.actor.sessionId ?? null} AND completed_attempt.runtime_state='finished' AND completed_attempt.outcome='succeeded' AND completed_attempt.finished_at < completed_attempt.expires_at AND NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} successor WHERE successor.org_id=completed_attempt.org_id AND successor.work_item_id=completed_attempt.work_item_id AND successor.attempt_number>completed_attempt.attempt_number))`
					: undefined,
				native
					? and(
							eq(storeWorkItems.stewardType, "tedi"),
							eq(storeWorkItems.stewardId, native.tediId),
							sql`EXISTS (SELECT 1 FROM ${storeTedis} native_tedi WHERE native_tedi.id=${native.tediId} AND native_tedi.organization_id=${params.orgId} AND native_tedi.status='active' AND native_tedi.policy_pack_id ${coreStore(db) === "d1" ? sql`IS` : sql`IS NOT DISTINCT FROM`} ${native.tediPolicyPackId})`,
							native.tediPolicyPackId === null
								? coreStore(db) === "d1"
									? sql`1`
									: sql`true`
								: sql`EXISTS (SELECT 1 FROM ${storePolicyPacks} native_tedi_policy WHERE native_tedi_policy.id=${native.tediPolicyPackId} AND native_tedi_policy.status='active' AND (native_tedi_policy.organization_id IS NULL OR native_tedi_policy.organization_id=${params.orgId}) AND native_tedi_policy.definition=${native.tediPolicyDefinition})`,
							sql`(SELECT count(DISTINCT ${jsonRead(db, sql`native_lesson.payload`, ["classId"])}) FROM ${storeWorkEvents} native_lesson WHERE native_lesson.org_id=${params.orgId} AND native_lesson.event_type='delegation.autonomy.corrected' AND native_lesson.actor_type='user' AND ${coreStore(db) === "d1" ? sql`json_type(native_lesson.payload,'$.classId')='text'` : sql`jsonb_typeof(${jsonRead(db, sql`native_lesson.payload`, ["classId"], "json")})='string'`})=${native.autonomyLessonClasses.length} AND NOT EXISTS (SELECT 1 FROM ${storeWorkEvents} native_lesson WHERE native_lesson.org_id=${params.orgId} AND native_lesson.event_type='delegation.autonomy.corrected' AND native_lesson.actor_type='user' AND ${coreStore(db) === "d1" ? sql`json_type(native_lesson.payload,'$.classId')='text'` : sql`jsonb_typeof(${jsonRead(db, sql`native_lesson.payload`, ["classId"], "json")})='string'`} AND NOT (${anyIds(db, jsonRead(db, sql`native_lesson.payload`, ["classId"]), native.autonomyLessonClasses)}))`,
							sql`EXISTS (SELECT 1 FROM ${storeOrganizationMembers} native_owner WHERE native_owner.organization_id=${params.orgId} AND native_owner.descope_user_id=${native.ownerUserId} AND native_owner.status='active' AND native_owner.role IN ('owner','admin'))`,
							sql`EXISTS (SELECT 1 FROM ${storeKernelRuntimeRuns} native_home WHERE native_home.id=${native.homeRunId} AND native_home.organization_id=${params.orgId} AND native_home.status IN ('queued','running','waiting') AND native_home.delegated_tedi_id=${native.tediId} AND native_home.child_run_id=${native.runId} AND ${jsonRead(db, sql`native_home.metadata`, ["workItemId"])}=${native.linkedWorkItemId} AND ${jsonRead(db, sql`native_home.metadata`, ["redriveInput", "descopeUserId"])}=${native.ownerUserId} AND ${jsonRead(db, sql`native_home.metadata`, ["homeDelegation", "workOrder", "capabilityPlan"], "json")}=${coreStore(db) === "d1" ? sql`${native.capabilityPlanJson}` : jsonParameter(db, JSON.parse(native.capabilityPlanJson))} AND EXISTS (SELECT 1 FROM ${coreStore(db) === "d1" ? sql`json_each(native_home.metadata,'$.homeDelegation.workOrder.capabilityPlan.allowedToolIds')` : sql`jsonb_array_elements_text(${jsonRead(db, sql`native_home.metadata`, ["homeDelegation", "workOrder", "capabilityPlan", "allowedToolIds"], "json")})`} native_read_tool WHERE native_read_tool.value='read_steward_work') AND EXISTS (SELECT 1 FROM ${coreStore(db) === "d1" ? sql`json_each(native_home.metadata,'$.homeDelegation.workOrder.capabilityPlan.allowedToolIds')` : sql`jsonb_array_elements_text(${jsonRead(db, sql`native_home.metadata`, ["homeDelegation", "workOrder", "capabilityPlan", "allowedToolIds"], "json")})`} native_complete_tool WHERE native_complete_tool.value='complete_steward_work') AND ${jsonRead(db, sql`native_home.metadata`, ["homeDelegation", "workOrder", "capabilityPlan", "stewardCloseoutTargets"], "json")} = ${jsonRead(db, sql`native_home.metadata`, ["redriveInput", "runtimeMetadata", "stewardCloseoutTargets"], "json")} AND EXISTS (SELECT 1 FROM ${coreStore(db) === "d1" ? sql`json_each(native_home.metadata,'$.homeDelegation.workOrder.capabilityPlan.stewardCloseoutTargets')` : sql`jsonb_array_elements(${jsonRead(db, sql`native_home.metadata`, ["homeDelegation", "workOrder", "capabilityPlan", "stewardCloseoutTargets"], "json")})`} native_target WHERE ${jsonRead(db, sql`native_target.value`, ["id"])}=${params.workItemId} AND ${jsonRead(db, sql`native_target.value`, ["expectedWorkItemVersion"], "number")}=${native.targetWorkItemVersion} AND ${jsonRead(db, sql`native_target.value`, ["repositoryTargetId"])}=${native.repositoryTargetId}))`,
							sql`EXISTS (SELECT 1 FROM ${storeWorkAttempts} native_coordinator WHERE native_coordinator.id=${native.coordinatorAttemptId} AND native_coordinator.org_id=${params.orgId} AND native_coordinator.work_item_id=${native.linkedWorkItemId} AND native_coordinator.admission_id=${native.coordinatorAdmissionId} AND native_coordinator.executor_type='tedi' AND native_coordinator.executor_id=${native.tediId} AND native_coordinator.run_id=${native.runId} AND native_coordinator.runtime_state IN ('running','waiting','retrying') AND EXISTS (SELECT 1 FROM ${storeWorkItems} native_coordinator_work WHERE native_coordinator_work.id=native_coordinator.work_item_id AND native_coordinator_work.org_id=native_coordinator.org_id AND native_coordinator_work.disposition='accepted' AND EXISTS (SELECT 1 FROM ${storeWorkAdmissions} native_admission WHERE native_admission.id=native_coordinator.admission_id AND native_admission.org_id=native_coordinator.org_id AND native_admission.work_item_id=native_coordinator.work_item_id AND native_admission.decision='admitted' AND native_admission.work_item_version=native_coordinator_work.version AND native_admission.admission_spec_revision=native_coordinator_work.admission_spec_revision)) AND native_coordinator.expires_at > ${coreStore(db) === "d1" ? sql`strftime('%Y-%m-%dT%H:%M:%fZ','now')` : sql`to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`})`,
							sql`NOT EXISTS (SELECT 1 FROM ${storeRuntimeSubmissions} native_abort WHERE native_abort.organization_id=${params.orgId} AND native_abort.run_id=${native.homeRunId} AND native_abort.abort_requested_at IS NOT NULL)`,
							sql`EXISTS (SELECT 1 FROM ${storeWorkAttempts} native_source WHERE native_source.id=${native.sourceAttemptId} AND native_source.org_id=${params.orgId} AND native_source.work_item_id=${params.workItemId} AND native_source.runtime_state='finished' AND native_source.outcome='succeeded' AND native_source.finished_at IS NOT NULL AND native_source.metadata=${jsonParameter(db, native.sourceAttemptMetadata)} AND CASE ${jsonRead(db, sql`native_source.metadata`, ["settlement", "mode"])} WHEN 'commit' THEN ${coreStore(db) === "d1" ? sql`json_extract(native_source.metadata,'$.settlement.commitShas[0]')` : sql`native_source.metadata #>> '{settlement,commitShas,0}'`} WHEN 'existing_commits' THEN ${coreStore(db) === "d1" ? sql`json_extract(native_source.metadata,'$.settlement.commitShas[0]')` : sql`native_source.metadata #>> '{settlement,commitShas,0}'`} WHEN 'local_branch' THEN ${coreStore(db) === "d1" ? sql`json_extract(native_source.metadata,'$.settlement.commitShas[0]')` : sql`native_source.metadata #>> '{settlement,commitShas,0}'`} ELSE ${jsonRead(db, sql`native_source.metadata`, ["settlement", "commitSha"])} END=${native.sourceCommit} AND NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} native_newer WHERE native_newer.org_id=native_source.org_id AND native_newer.work_item_id=native_source.work_item_id AND native_newer.attempt_number>native_source.attempt_number))`,
							sql`EXISTS (SELECT 1 FROM ${storePolicyPacks} native_policy WHERE native_policy.id=${native.policyPackId} AND native_policy.organization_id=${params.orgId} AND native_policy.status='active' AND native_policy.definition=${native.policyDefinition} AND NOT EXISTS (SELECT 1 FROM ${storePolicyPacks} native_newer_policy WHERE native_newer_policy.organization_id=native_policy.organization_id AND native_newer_policy.status='active' AND native_newer_policy.version>native_policy.version))`,
						)
					: undefined,
				delivery
					? and(
							eq(storeWorkItems.workKind, "coding"),
							sql`EXISTS (SELECT 1 FROM ${storePolicyPacks} policy WHERE policy.id=${delivery.policyPackId} AND ${coreStore(db) === "d1" ? sql`json(policy.definition)=json(${delivery.policyDefinition})` : sql`policy.definition=${delivery.policyDefinition}::text::jsonb`})`,
							inArray(storeWorkItems.riskLevel, ["low", "medium"]),
							sql`EXISTS (SELECT 1 FROM ${storePolicyPacks} p WHERE p.id=${delivery.policyPackId} AND p.organization_id=${params.orgId} AND p.status='active' AND ${jsonRead(db, sql`p.definition`, ["kernelRequestCoordinator", "enabled"], "boolean")}=${coreStore(db) === "d1" ? sql`1` : sql`true`} AND EXISTS (SELECT 1 FROM ${coreStore(db) === "d1" ? sql`json_each(p.definition,'$.kernelRequestCoordinator.workAttemptDelivery.completion.projectIds')` : sql`jsonb_array_elements_text(${jsonRead(db, sql`p.definition`, ["kernelRequestCoordinator", "workAttemptDelivery", "completion", "projectIds"], "json")})`} project WHERE project.value=${storeWorkItems.projectId}) AND NOT EXISTS (SELECT 1 FROM ${storePolicyPacks} newer WHERE newer.organization_id=p.organization_id AND newer.status='active' AND newer.version>p.version))`,
							sql`EXISTS (SELECT 1 FROM ${storeKernelRequests} r WHERE r.id=${delivery.requestId} AND r.organization_id=${params.orgId} AND r.owner_user_id=${delivery.ownerUserId} AND r.version=${delivery.requestVersion} AND r.source_kind='work_attempt' AND r.source_id=${delivery.attemptId} AND ${jsonRead(db, sql`r.snapshot`, ["workItemId"])}=${params.workItemId} AND ${jsonRead(db, sql`r.snapshot`, ["attemptId"])}=${delivery.attemptId} AND ${jsonRead(db, sql`r.snapshot`, ["state"])}='verifying' AND ${jsonRead(db, sql`r.snapshot`, ["outcome"])}='verified' AND ${jsonRead(db, sql`r.snapshot`, ["delivery", "status"])}='pending')`,
							sql`EXISTS (SELECT 1 FROM ${storeWorkAttempts} a WHERE a.org_id=${params.orgId} AND a.work_item_id=${params.workItemId} AND a.id=${delivery.attemptId} AND a.outcome='succeeded' AND a.runtime_state='finished' AND a.finished_at IS NOT NULL AND ${jsonRead(db, sql`a.metadata`, ["dispatchVersion"])} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} successor WHERE successor.org_id=a.org_id AND successor.work_item_id=a.work_item_id AND successor.attempt_number>a.attempt_number))`,
						)
					: undefined,
				sql`NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} active_attempt WHERE active_attempt.org_id = ${params.orgId} AND active_attempt.work_item_id = ${params.workItemId} AND active_attempt.runtime_state IN ('queued','running','waiting','retrying') AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${completedAt}))`,
			),
		)
		.returning(selectedStoredColumns(db, workItems, workItemStoredColumns));
	const completeEvent = lifecycleEventInsert(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		disposition: "completed",
		expectedVersion: item.version + 1,
		eventType: "work.completed",
		actor: params.actor,
		occurredAt: completedAt,
		payload: {
			projectId: item.projectId,
			reviewPolicy: item.reviewPolicy,
			...(item.handedInAt && workReviewPolicy(item) === "approval"
				? { verification: { method: "approval", evidenceRefs: [] } }
				: settlementVerification(undefined)),
		},
	});
	const comment = params.closingComment;
	const [completedRows] = await db.batch([
		completeMutation,
		completeEvent,
		...(comment
			? [
					db.insert(storeWorkItemComments).select(
						db
							.select({
								id: sql<string>`${comment.id}`.as("id"),
								workItemId: storeWorkItems.id,
								orgId: storeWorkItems.orgId,
								authorType: sql<string>`${params.actor.type}`.as("author_type"),
								authorId: sql<string>`${params.actor.id}`.as("author_id"),
								body: sql<string>`${comment.body}`.as("body"),
								metadata: sql<
									Record<string, JsonValue>
								>`${jsonParameter(db, comment.metadata ?? {})}`.as("metadata"),
								createdAt: sql<string>`${completedAt}`.as("created_at"),
							})
							.from(storeWorkItems)
							.where(
								and(
									eq(storeWorkItems.orgId, params.orgId),
									eq(storeWorkItems.id, params.workItemId),
									eq(storeWorkItems.disposition, "completed"),
									eq(
										storeWorkItems.version,
										(params.expectedWorkItemVersion ?? item.version) + 1,
									),
									eq(storeWorkItems.completedAt, completedAt),
									sql`${jsonRead(db, storeWorkItems.metadata, ["completionCommentId"])} = ${comment.id}`,
								),
							),
					),
				]
			: []),
	]);
	const completed = completedRows[0];
	if (!completed)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed while completion was evaluated",
		);
	await retireDecisionReviews(db, {
		orgId: params.orgId,
		workItemId: completed.id,
		now: completedAt,
	});
	return normalizeWorkItemRow(completed);
}
