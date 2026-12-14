import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import { workRunBlockWait } from "./run-block";
import { hasRunnerPlacement } from "./idle-reassignment";
import { workUndatedDeferralWait } from "./deferral";
import { isReviewExcludedSession, workReviewWaitDetail } from "./hand-in";
import {
	decodeOrganizationApprovalPolicy,
	selectOrganizationApprovalPolicyRows,
} from "../os-approval-rules";
import type { OrganizationApprovalPolicy } from "@tedix/api-contract/utils/organization-approval-policy";
import {
	workHasUnresolvedHumanInteraction,
	HUMAN_WAIT_DETAIL,
} from "./human-wait";
import {
	laneAgentFailures,
	laneLatestTaskFailure,
	laneRetryBackoff,
	laneRetryGrants,
	workAttemptLimitAvailable,
	workAttemptLimitReason,
} from "./attempt-limit";
import {
	dependencyBlocks,
	WAITING_FOR_CHILDREN_DETAIL,
	workWaitsForChildren,
} from "./dependency-readiness";
import { taskContractRefusal } from "./task-contract";
import { findSpentCreditBudget } from "./budgets";
import {
	workDelegationAncestors,
	inheritedChildAuthority,
	rootAttemptBudgetAvailable,
} from "./child-delegation";
import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import {
	ownerWorkDelegation,
	matchesWorkApprovalVersion,
	ownerWorkApprovalIsCurrent,
} from "./planning-approval";
import {
	laneResourceKeys,
	type LaneExecutionPolicy,
} from "@tedix/api-contract/schemas/lane-execution";
import { and, eq, sql, exists } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { booleanValue, coreStore, jsonRead } from "../../core-store/dialect";
import { externalAgentPrincipals as d1ExternalAgentPrincipals } from "../../schema/external-agent-identity";
import { capabilityLinks as d1CapabilityLinks } from "../../schema/capabilities";
import { orgCapabilities as d1OrgCapabilities } from "../../schema/capabilities";
import {
	workAttempts as d1WorkAttempts,
	workItemRelations as d1WorkItemRelations,
	workItems as d1WorkItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workResourcePools as d1WorkResourcePools,
	CREDIT_BUDGET_CURRENCY,
} from "../../schema/work-factory";
import {
	WorkControlError,
	buildActivePrincipalStatement,
	buildExternalSessionStatement,
} from "./factory-validation";
import {
	evaluateWorkAdmissionApprovals,
	evaluateWorkAdmissionEligibility,
	independentWorkApprovals,
	isRunnerOwnerDecision,
	secondRiskApprovalDetail,
} from "./admission-approval-policy";
import {
	isRunStopHeld,
	RUN_STOP_HOLD_REASON,
	selectedStoredColumns,
} from "./factory-state";
import { hasActivePurposeContext } from "./purpose";
import { buildWorkToolApprovalWaitStatement } from "./tool-approval-wait";
import { aggregateScalarRows } from "../../utils/select";
import { canonicalWorkPartyOwner } from "../external-agent-identity/canonical-party";
import {
	WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
	WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
	WorkAdmissionError,
	type Eligibility,
	type PreviewWorkAdmissionParams,
} from "./admissions";
import {
	buildApplicableEnvelopesStatement,
	buildRequirementsStatement,
	loadLanePolicy,
} from "./admission-statements";

type Subject = Awaited<ReturnType<typeof loadAdmissionSubject>>["item"];
type Checked<T> = { refusal: Eligibility } | ({ refusal?: undefined } & T);

function isDispatchedLane(item: Subject) {
	return item.executorType === "external_agent" && item.dispatchState !== null;
}

async function loadAdmissionSubject(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
) {
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItemRelations = coreTable(db, d1WorkItemRelations);
	const capabilityLinks = coreTable(db, d1CapabilityLinks);
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	const workResourcePools = coreTable(db, d1WorkResourcePools);
	const linksStatement = db
		.select({ slug: orgCapabilities.slug, id: orgCapabilities.id })
		.from(capabilityLinks)
		.innerJoin(
			orgCapabilities,
			and(
				eq(orgCapabilities.id, capabilityLinks.capabilityId),
				eq(orgCapabilities.organizationId, p.orgId),
				eq(orgCapabilities.status, "active"),
			),
		)
		.where(
			and(
				eq(capabilityLinks.organizationId, p.orgId),
				p.executorType === "human"
					? sql`${booleanValue(db, false)}`
					: eq(capabilityLinks.entityKind, p.executorType),
				eq(capabilityLinks.entityId, p.executorId),
			),
		)
		.limit(1000);
	const approvalsStatement = db
		.select({
			workItemId: workApprovalProposals.workItemId,
			workItemVersion: workItems.version,
			authorityKey: workApprovalProposals.authorityKey,
			action: workApprovalProposals.action,
			deciderType: workApprovalDecisions.deciderType,
			deciderId: workApprovalDecisions.deciderId,
		})
		.from(workApprovalProposals)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workApprovalProposals.orgId),
				eq(workItems.id, workApprovalProposals.workItemId),
				matchesWorkApprovalVersion(db, workItems),
				ownerWorkApprovalIsCurrent(db, workItems, p.now),
			),
		)
		.innerJoin(
			workApprovalDecisions,
			and(
				eq(workApprovalDecisions.proposalId, workApprovalProposals.id),
				eq(workApprovalDecisions.decision, "approved"),
				eq(
					workApprovalDecisions.resolvedProposalVersion,
					workApprovalProposals.version,
				),
			),
		)
		.where(
			and(
				eq(workApprovalProposals.orgId, p.orgId),
				eq(workApprovalProposals.workItemId, p.workItemId),
				eq(workApprovalProposals.status, "approved"),
				sql`(${workApprovalProposals.expiresAt} IS NULL OR ${workApprovalProposals.expiresAt}>${p.now})`,
			),
		)
		.limit(1000);
	const [row] = await db
		.select({
			...selectedStoredColumns(db, d1WorkItems, workItemStoredColumns),
			waitsForChildren: workWaitsForChildren(db, workItems).as(
				"waits_for_children",
			),
			approvalPolicyRows: selectOrganizationApprovalPolicyRows(
				db,
				workItems.orgId,
			).as("admission_policy_rows"),
			humanWait: workHasUnresolvedHumanInteraction(db, p.now).as("human_wait"),
			runBlockWait: workRunBlockWait(db, p.now).as("run_block_wait"),
			undatedDeferralWait: workUndatedDeferralWait(db).as(
				"undated_deferral_wait",
			),
			activePrincipal:
				sql<boolean>`${exists(buildActivePrincipalStatement(db, { orgId: p.orgId, type: p.executorType === "human" ? "user" : p.executorType, id: p.executorId }))}`.as(
					"active_principal",
				),
			activeSession:
				p.executorType === "external_agent"
					? sql<boolean>`${exists(buildExternalSessionStatement(db, { orgId: p.orgId, principalId: p.executorId, sessionId: p.executorSessionId ?? "", externalSessionKey: p.externalSessionKey ?? "" }))}`.as(
							"active_session",
						)
					: sql<boolean>`${booleanValue(db, true)}`.as("active_session"),
			executorOwnerUserId: sql<
				string | null
			>`${sql`(SELECT ${canonicalWorkPartyOwner(db, coreTable(db, d1ExternalAgentPrincipals))} FROM ${coreTable(db, d1ExternalAgentPrincipals)} WHERE organization_id=${p.orgId} AND id=${p.executorId} LIMIT 1)`}`.as(
				"executor_owner_user_id",
			),
			makerCapacity: sql<
				number | null
			>`${sql`(SELECT capacity FROM ${workResourcePools} maker WHERE maker.org_id=${p.orgId} AND ${coreStore(db) === "postgres" ? sql`maker.enabled` : sql`maker.enabled=1`} AND maker.resource_key=${jsonRead(db, workItems.metadata, ["laneExecution", "makerResourceKey"])} LIMIT 1)`}`.as(
				"maker_capacity",
			),
			laneVerdict:
				sql<boolean>`${sql`EXISTS (SELECT 1 FROM ${workAttempts} verdict WHERE verdict.org_id=${p.orgId} AND verdict.work_item_id=${workItems.id} AND verdict.outcome='rejected' AND ${jsonRead(db, sql`verdict.metadata`, ["dispatchVersion"], "number")}=${workItems.version})`}`.as(
					"lane_verdict",
				),
			laneUsed: laneAgentFailures(db).mapWith(Number).as("lane_used"),
			laneGranted: laneRetryGrants(db).mapWith(Number).as("lane_granted"),
			links: aggregateScalarRows(
				db,
				linksStatement,
				"admission_capabilities",
			).as("capability_rows"),
			approvals: aggregateScalarRows(
				db,
				approvalsStatement,
				"admission_approvals",
			).as("approval_rows"),
			requirements: aggregateScalarRows(
				db,
				buildRequirementsStatement(db, {
					orgId: p.orgId,
					workItemId: p.workItemId,
					at: p.now,
				}),
				"admission_resources",
			).as("resource_rows"),
			envelopes: aggregateScalarRows(
				db,
				buildApplicableEnvelopesStatement(db, {
					orgId: p.orgId,
					workItemId: p.workItemId,
					projectId: sql`${workItems.projectId}`,
					at: p.now,
				}),
				"admission_envelopes",
			).as("envelope_rows"),
			approvalWait: aggregateScalarRows(
				db,
				buildWorkToolApprovalWaitStatement(db, {
					orgId: p.orgId,
					workItemId: p.workItemId,
					workVersion: sql`${workItems.version}`,
					now: p.now,
				}),
				"admission_tool_wait",
			).as("tool_wait_rows"),
			hasSpentCredits:
				sql<boolean>`${sql`EXISTS (SELECT 1 FROM ${coreTable(db, d1WorkBudgetEnvelopes)} credit WHERE credit.org_id=${p.orgId} AND ${coreStore(db) === "postgres" ? sql`credit.enabled` : sql`credit.enabled=1`} AND credit.currency=${CREDIT_BUDGET_CURRENCY} AND credit.mode='stop' AND credit.alerted_percent>=100)`}`.as(
					"has_spent_credits",
				),
			attemptLimitAvailable: workAttemptLimitAvailable(db).as(
				"attempt_limit_available",
			),
			ownerDelegated: ownerWorkDelegation(db, workItems, p.now).as(
				"owner_delegated",
			),
			rootBudgetAvailable:
				sql<boolean>`${rootAttemptBudgetAvailable(db, workItems.orgId, workItems.id, p.now)}`.as(
					"root_budget_available",
				),
			runningAttemptId: sql<string | null>`${sql`(
			SELECT a.id FROM ${workAttempts} a WHERE a.org_id=${p.orgId}
			AND a.work_item_id=${workItems.id} AND a.runtime_state IN ('queued','running','waiting','retrying')
			AND a.expires_at>${p.now} LIMIT 1
		)`}`.as("running_attempt_id"),
			blockingRelationId: sql<string | null>`${sql`(
			SELECT r.id FROM ${workItemRelations} r JOIN ${workItems} blocker ON blocker.org_id=r.org_id AND blocker.id=r.from_work_item_id
			WHERE r.org_id=${p.orgId} AND r.to_work_item_id=${workItems.id} AND r.relation_type='blocks'
			AND ${dependencyBlocks(
				db,
				{
					orgId: sql`r.org_id`,
					fromId: sql`r.from_work_item_id`,
					toId: sql`r.to_work_item_id`,
					metadata: sql`r.metadata`,
				},
				{
					disposition: sql`blocker.disposition`,
					handedInAt: sql`blocker.handed_in_at`,
					reviewPolicy: sql`blocker.review_policy`,
				},
			)} LIMIT 1
		)`}`.as("blocking_relation_id"),
		})
		.from(sql`(SELECT 1) AS admission_subject`)
		.leftJoin(
			workItems,
			and(eq(workItems.orgId, p.orgId), eq(workItems.id, p.workItemId)),
		)
		.limit(1);
	const approvalPolicy = decodeOrganizationApprovalPolicy(
		p.orgId,
		row?.approvalPolicyRows ?? [],
	);
	if (!row?.activePrincipal)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			`${p.executorType === "human" ? "user" : p.executorType}:${p.executorId} is not active in organization ${p.orgId}`,
		);
	const { approvalPolicyRows: _approvalPolicyRows, ...facts } = row;
	if (p.executorType === "external_agent") {
		if (!p.executorSessionId || !p.externalSessionKey)
			throw new WorkAdmissionError(
				"stale_specification",
				"External admission requires exact session key",
			);
		if (!facts.activeSession)
			throw new WorkControlError(
				"INVALID_PRINCIPAL",
				"External-agent session fence is not active",
			);
	}
	if (!facts.id)
		throw new WorkControlError(
			"NOT_FOUND",
			`Work Item ${p.workItemId} was not found`,
		);
	const item = facts as Eligibility["item"] & typeof facts;
	return { item, approvalPolicy };
}

/** Task contract, version fence, acceptance, review and executor harness checks. */
async function checkSpecification(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
	item: Subject,
): Promise<Eligibility | undefined> {
	const empty = { item, requirements: [], envelopes: [] };
	const contractRefusal = await taskContractRefusal(db, item, p.now);
	if (contractRefusal)
		return {
			...empty,
			rejection: { code: "task_contract_blocked", reason: contractRefusal },
		};

	if (
		item.version !== p.expectedWorkItemVersion ||
		item.admissionSpecRevision !== p.expectedAdmissionSpecRevision
	)
		return {
			...empty,
			rejection: {
				code: "stale_specification",
				reason: "Work Item specification changed",
			},
		};
	if (item.disposition !== "accepted")
		return {
			...empty,
			rejection: { code: "not_accepted", reason: "Work Item is not accepted" },
		};
	if (item.waitsForChildren && !item.runningAttemptId)
		return {
			...empty,
			rejection: {
				code: "dependencies_blocked",
				reason: WAITING_FOR_CHILDREN_DETAIL,
			},
		};
	if (isRunStopHeld(item) && !item.runningAttemptId)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: RUN_STOP_HOLD_REASON,
			},
		};
	const reviewWait = workReviewWaitDetail(item);
	const excludedSession = isReviewExcludedSession(item, {
		sessionId: p.executorSessionId,
		sessionKey: p.externalSessionKey,
	});
	if (reviewWait || excludedSession)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason:
					reviewWait ??
					"The session that handed in the result cannot check it; start a fresh session",
			},
		};
	// Reassignment changes the admission spec revision even when the Work
	// version stays the same. The Attempt insert fences that revision.
	const assignedHarness =
		item.executorType == null || item.executorType === "external_agent"
			? LocalExecutorSchema.safeParse(
					item.executorId ?? item.metadata?.executor,
				).data
			: undefined;
	const modelRequirement = laneDispatchModelRequirement(
		item.metadata?.laneDispatch,
	);
	if (assignedHarness || modelRequirement) {
		const session =
			p.executorType === "external_agent"
				? (
						await buildExternalSessionStatement(db, {
							orgId: p.orgId,
							principalId: p.executorId,
							sessionId: p.executorSessionId ?? "",
							externalSessionKey: p.externalSessionKey ?? "",
						})
					)[0]
				: undefined;
		const harness = session?.harness;
		if (
			assignedHarness &&
			harness !== assignedHarness &&
			(!LocalExecutorSchema.safeParse(harness).success ||
				!(await hasRunnerPlacement(db, item)))
		)
			return {
				...empty,
				rejection: {
					code: "capability_blocked",
					reason: `Work is assigned to ${assignedHarness}; ${session ? `the verified session reports ${session.harness}` : `the ${p.executorType} executor has no matching external Agent-Session`}`,
				},
			};
		const reported = session
			? `${session.modelProvider}/${session.modelId}`
			: undefined;
		if (
			modelRequirement &&
			(!session ||
				harness !== (modelRequirement.executor ?? "") ||
				!modelRequirement.model ||
				(session.modelId !== modelRequirement.model &&
					reported !== modelRequirement.model))
		)
			return {
				...empty,
				rejection: {
					code: "capability_blocked",
					reason:
						modelRequirement.executor && modelRequirement.model
							? `Work requires a ${modelRequirement.executor} session on model ${modelRequirement.model}` +
								(session
									? `; the session reports ${session.harness} on ${reported}`
									: `; the ${p.executorType} executor has no matching external Agent-Session`)
							: "The Work's model requirement is incomplete",
				},
			};
	}
	return undefined;
}

/** Waits and retry limits that hold the Work before any authority is checked. */
async function checkWaits(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
	item: Subject,
): Promise<Eligibility | undefined> {
	const workItems = coreTable(db, d1WorkItems);
	const empty = { item, requirements: [], envelopes: [] };
	if (item.runBlockWait)
		return {
			...empty,
			rejection: { code: "evaluation_required", reason: item.runBlockWait },
		};
	if (item.undatedDeferralWait)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: `Waiting. ${item.undatedDeferralWait.trim().replace(/\s+/g, " ").slice(0, 1700)}. Update the Work when the blocker clears.`,
			},
		};
	if (item.humanWait)
		return {
			...empty,
			rejection: { code: "evaluation_required", reason: HUMAN_WAIT_DETAIL },
		};
	const dispatchedLane = isDispatchedLane(item);
	if (!dispatchedLane && !item.attemptLimitAvailable)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: workAttemptLimitReason(item),
			},
		};
	if (dispatchedLane) {
		// The main admission query already reaches D1's bound-parameter limit.
		const [retry] = await db
			.select({
				available: workAttemptLimitAvailable(db).as("lane_retry_available"),
				wait: laneRetryBackoff(db, p.now).as("lane_retry_wait"),
				latestTaskFailureId: laneLatestTaskFailure(db).as("lane_task_failure"),
			})
			.from(workItems)
			.where(and(eq(workItems.orgId, p.orgId), eq(workItems.id, p.workItemId)));
		if (!retry?.available || retry.wait)
			return {
				...empty,
				rejection: {
					code: "evaluation_required",
					reason: retry?.available
						? retry.wait!
						: workAttemptLimitReason(item, retry?.latestTaskFailureId),
				},
			};
	}
	return undefined;
}

async function resolveDelegation(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
	item: Subject,
): Promise<
	Checked<{
		policy?: LaneExecutionPolicy;
		ancestors: Awaited<ReturnType<typeof workDelegationAncestors>>;
		inheritedAuthority: boolean;
	}>
> {
	const workItems = coreTable(db, d1WorkItems);
	const empty = { item, requirements: [], envelopes: [] };
	const lane = await loadLanePolicy(db, item);
	if (lane.rejection)
		return {
			refusal: {
				...empty,
				rejection: { code: "evaluation_required", reason: lane.rejection },
			},
		};
	const ancestors = await workDelegationAncestors(db, item);
	const root = ancestors.at(-1)!;
	let inheritedAuthority = false;
	try {
		inheritedAuthority = await inheritedChildAuthority(
			db,
			item,
			{
				type: p.executorType,
				id: p.executorId,
			},
			p.now,
		);
	} catch (error) {
		if (!(error instanceof WorkControlError)) throw error;
		return {
			refusal: {
				...empty,
				rejection: { code: "evaluation_required", reason: error.message },
			},
		};
	}
	{
		const [budget] =
			ancestors.length === 1
				? [{ available: item.rootBudgetAvailable }]
				: await db
						.select({
							available: sql<boolean>`${rootAttemptBudgetAvailable(db, p.orgId, root.id, p.now)}`,
						})
						.from(workItems)
						.where(eq(workItems.id, root.id))
						.limit(1);
		if (!budget?.available)
			return {
				refusal: {
					...empty,
					rejection: {
						code: "budget_blocked",
						reason: "Root Work attempt budget exhausted",
					},
				},
			};
	}
	return { policy: lane.policy, ancestors, inheritedAuthority };
}

/** Running attempt, tool approval wait, dependency, capability and approval checks. */
function checkAuthority(
	p: PreviewWorkAdmissionParams,
	item: Subject,
	approvalPolicy: OrganizationApprovalPolicy,
	inheritedAuthority: boolean,
): Checked<{
	independentApprovals: ReturnType<typeof independentWorkApprovals>;
}> {
	const empty = { item, requirements: [], envelopes: [] };
	if (item.runningAttemptId)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "already_running",
					reason: "An active attempt already owns this Work Item",
				},
			},
		};
	const approvalWait = item.approvalWait[0];
	if (approvalWait)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "approval_blocked",
					reason: `Waiting for exact-call approval ${approvalWait.id}`,
				},
			},
		};
	if (item.blockingRelationId)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "dependencies_blocked",
					reason: "A blocking dependency is non-terminal",
				},
			},
		};
	const links = item.links;
	const missing = findMissingCapability(
		item.requiredCapabilities,
		capabilityKeys(links.flatMap((x) => [x.slug, x.id])),
	);
	if (missing)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "capability_blocked",
					reason: `Executor lacks capability ${missing}`,
				},
			},
		};
	const approvals = item.approvals;
	// An approval counts only from a second party: not the executor itself
	// (such as a designated approval tedi admitting its own run), and not the
	// owner whose owner-host agent then executes the Work.
	const ownerDelegated = Boolean(item.ownerDelegated);
	const runnerOwnerIds =
		p.executorType === "external_agent" && item.executorOwnerUserId
			? [item.executorOwnerUserId]
			: [];
	const independentApprovals = independentWorkApprovals(
		item,
		approvals,
		{
			type: p.executorType === "human" ? "user" : p.executorType,
			id: p.executorId,
			ownerUserIds: runnerOwnerIds,
		},
		ownerDelegated,
	);
	const missingApproval = evaluateWorkAdmissionApprovals(
		item,
		independentApprovals,
		inheritedAuthority || ownerDelegated,
		approvalPolicy,
	).missingAuthorities[0];
	if (missingApproval)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "approval_blocked",
					reason:
						missingApproval === `risk:${item.riskLevel}` &&
						approvals.some(
							(approval) =>
								approval.authorityKey === missingApproval &&
								isRunnerOwnerDecision(approval, runnerOwnerIds),
						)
							? `Approval ${missingApproval} is missing. ${secondRiskApprovalDetail(item.riskLevel)}`
							: `Approval ${missingApproval} is missing`,
				},
			},
		};
	return { independentApprovals };
}

/** Resource requirements must fit the authoritative cap and every pool's capacity. */
function checkRequirements(
	item: Subject,
): Checked<{ requirements: Eligibility["requirements"] }> {
	const empty = { item, requirements: [], envelopes: [] };
	const requirementFacts = {
		rows: item.requirements.slice(0, WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP),
		truncated:
			item.requirements.length > WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
	};
	if (requirementFacts.truncated)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "evaluation_required",
					reason: `Resource requirements exceed the authoritative admission cap of ${WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP}`,
				},
			},
		};
	const requirements = requirementFacts.rows;
	const blockedResource = requirements.find(
		(x) =>
			!x.poolId || x.capacity === null || x.reserved + x.quantity > x.capacity,
	);
	if (blockedResource)
		return {
			refusal: {
				item,
				requirements,
				envelopes: [],
				rejection: {
					code: "resource_blocked",
					reason: `Resource ${blockedResource.resourceKey} lacks capacity`,
				},
			},
		};
	return { requirements };
}

/** Applicable budget envelopes must fit the authoritative cap. */
async function checkEnvelopes(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
	item: Subject,
	ancestors: Awaited<ReturnType<typeof workDelegationAncestors>>,
): Promise<Checked<{ envelopes: Eligibility["envelopes"] }>> {
	const empty = { item, requirements: [], envelopes: [] };
	const envelopeRows = item.metadata?.childDelegation
		? await buildApplicableEnvelopesStatement(db, {
				orgId: p.orgId,
				workItemId: p.workItemId,
				projectId: item.projectId,
				ancestorIds: ancestors.slice(1).map((node) => node.id),
				at: p.now,
			})
		: item.envelopes;
	const envelopeFacts = {
		rows: envelopeRows.slice(0, WORK_ADMISSION_BUDGET_ENVELOPE_CAP),
		truncated: envelopeRows.length > WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
	};
	if (envelopeFacts.truncated)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "evaluation_required",
					reason: `Applicable budget envelopes exceed the authoritative admission cap of ${WORK_ADMISSION_BUDGET_ENVELOPE_CAP}`,
				},
			},
		};
	return { envelopes: envelopeFacts.rows };
}

/** The lane's maker pool, executor pricing, retry budget and reservations. */
function checkLanePolicy(
	p: PreviewWorkAdmissionParams,
	item: Subject,
	lane: { policy?: LaneExecutionPolicy },
	requirements: Eligibility["requirements"],
	envelopes: Eligibility["envelopes"],
): Eligibility | undefined {
	const dispatchedLane = isDispatchedLane(item);
	if (lane.policy) {
		const reject = (reason: string): Eligibility => ({
			item,
			requirements,
			envelopes,
			rejection: { code: "evaluation_required", reason },
		});
		const policy = lane.policy;
		const makerPool =
			item.makerCapacity === null
				? undefined
				: { capacity: item.makerCapacity };
		if (
			!makerPool ||
			policy.sharedResourceKeys.some((key) => {
				const shared = requirements.find((r) => r.resourceKey === key);
				return (
					!shared?.capacity ||
					makerPool.capacity + policy.reservedSlots > shared.capacity
				);
			})
		)
			return reject(
				"Lane maker pool must leave the configured verification and closure slots",
			);
		const executor = policy.executors.find(
			(e) =>
				e.principalType === p.executorType && e.principalId === p.executorId,
		);
		if (!executor || executor.costMicros === null)
			return reject("Lane executor or its pricing is unavailable");
		// Only failures attributed to the agent on this revision spend its
		// retry budget. A policy verdict still stands until the Work is revised.
		const verdict = item.laneVerdict;
		if (verdict && !dispatchedLane)
			return reject(
				"Lane verdict stands for this Work revision; revise the Work before retrying",
			);
		if (item.laneUsed >= policy.maxAttempts + item.laneGranted)
			return reject("Lane retry budget exhausted");
		if (
			laneResourceKeys(policy, executor).some(
				(key) =>
					!requirements.some((r) => r.resourceKey === key && r.quantity === 1),
			)
		)
			return reject(
				"Lane shared, maker and executor reservations must be declared",
			);
		if (
			policy.budgetEnvelopeIds.some(
				(id) =>
					!envelopes.some(
						(e) => e.id === id && e.reservationMicros >= executor.costMicros!,
					),
			)
		)
			return reject(
				"Lane budget reservations must cover the known executor cost",
			);
		if (
			findMissingCapability(
				item.requiredCapabilities,
				capabilityKeys(executor.capabilities),
			)
		)
			return reject("Configured lane executor lacks a required capability");
	}
	return undefined;
}

/** Stop-mode budgets and spent credit budgets. */
async function checkBudgets(
	db: DbQueryClient,
	item: Subject,
	requirements: Eligibility["requirements"],
	envelopes: Eligibility["envelopes"],
): Promise<Eligibility | undefined> {
	const blockedBudget = envelopes.find(
		(x) =>
			x.mode === "stop" && x.committed + x.reservationMicros > x.limitMicros,
	);
	if (blockedBudget)
		return {
			item,
			requirements,
			envelopes,
			rejection: {
				code: "budget_blocked",
				reason: `Budget ${blockedBudget.id} lacks capacity`,
			},
		};
	const spentCredits = item.hasSpentCredits
		? await findSpentCreditBudget(db, {
				orgId: item.orgId,
				workItemId: item.id,
			})
		: null;
	if (spentCredits)
		return {
			item,
			requirements,
			envelopes,
			rejection: {
				code: "budget_blocked",
				reason: `The ${spentCredits.scopeType.replace("_", " ")} credit budget is used up; raise its limit to continue`,
			},
		};
	return undefined;
}

export async function evaluateAdmissionEligibility(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
): Promise<Eligibility> {
	const { item, approvalPolicy } = await loadAdmissionSubject(db, p);
	const specification = await checkSpecification(db, p, item);
	if (specification) return specification;
	const wait = await checkWaits(db, p, item);
	if (wait) return wait;
	const delegation = await resolveDelegation(db, p, item);
	if (delegation.refusal) return delegation.refusal;
	const { ancestors, inheritedAuthority } = delegation;
	const authority = checkAuthority(p, item, approvalPolicy, inheritedAuthority);
	if (authority.refusal) return authority.refusal;
	const { independentApprovals } = authority;
	const resources = checkRequirements(item);
	if (resources.refusal) return resources.refusal;
	const { requirements } = resources;
	const budgets = await checkEnvelopes(db, p, item, ancestors);
	if (budgets.refusal) return budgets.refusal;
	const { envelopes } = budgets;
	const lanePolicy = checkLanePolicy(
		p,
		item,
		delegation,
		requirements,
		envelopes,
	);
	if (lanePolicy) return lanePolicy;
	const budget = await checkBudgets(db, item, requirements, envelopes);
	if (budget) return budget;
	const ownerDelegated = Boolean(item.ownerDelegated);
	const eligibility = evaluateWorkAdmissionEligibility(item, {
		purposeActive: hasActivePurposeContext(item, p.now, ownerDelegated),
		activeAttemptId: null,
		blockingDependencyId: null,
		missingCapability: null,
		approval: evaluateWorkAdmissionApprovals(
			item,
			independentApprovals,
			inheritedAuthority || ownerDelegated,
			approvalPolicy,
		),
		blockedResourceKey: null,
		budgetBlocked: false,
	});
	if (!eligibility.eligible)
		return {
			item,
			requirements,
			envelopes,
			rejection: {
				code: eligibility.blocker ?? "evaluation_required",
				reason:
					eligibility.detail ?? "Admission eligibility was not established",
			},
		};
	return { item, requirements, envelopes, approvalPolicy };
}
