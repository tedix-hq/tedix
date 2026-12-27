import { booleanValue, jsonParameter, jsonRead } from "../../core-store/pg-sql";
import {
	workApprovalDecisions,
	workApprovalProposals,
	workItems,
} from "../../schema-pg/core";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { WORK_DELEGATION_DEFAULTS } from "@tedix/api-contract/schemas/lane-execution";
import type { DbQueryClient } from "../../query-client";
import type { workItems as pgWorkItems } from "../../schema-pg/core";
import { type WorkItem } from "../../schema/work-items";

type ApprovalWork = Pick<
	WorkItem,
	"orgId" | "id" | "version" | "admissionSpecRevision"
>;

/** Only the specification writer emits this server-owned continuity receipt. */
export function planningApprovalVersion(
	db: object,
	item: ApprovalWork | typeof workItems | typeof pgWorkItems,
) {
	return sql<number>`${sql`COALESCE((
		SELECT ${jsonRead(sql`e.payload`, ["planningApproval", "fromVersion"], "number")}
		FROM work_events e
		WHERE e.org_id=${item.orgId} AND e.work_item_id=${item.id}
		AND e.event_type IN ('work.created', 'work.accepted', 'work.specification_updated')
		AND e.event_type='work.specification_updated'
		AND ${jsonRead(sql`e.payload`, ["planningApproval", "toVersion"], "number")}=${item.version}
		AND ${jsonRead(sql`e.payload`, ["planningApproval", "admissionSpecRevision"], "text")}=${item.admissionSpecRevision}
		-- Sorting the few lifecycle rows beats walking the item's whole history.
		ORDER BY ${sql`e.sequence`} DESC LIMIT 1
	), ${item.version})`}`.mapWith(Number);
}

/** Exact reviewed version, or a receipt spanning only planning updates. */
export function matchesWorkApprovalVersion(
	db: object,
	item: ApprovalWork | typeof workItems | typeof pgWorkItems,
) {
	const proposals = workApprovalProposals;
	return sql`(${proposals.workItemVersion} BETWEEN ${planningApprovalVersion(db, item)} AND ${item.version} AND (${proposals.authorityKey} NOT LIKE 'policy:%' OR ${proposals.workItemVersion}=${item.version}))`;
}

/** Auto delegates human-owned Work; stricter modes require a current owner receipt. */
export function ownerWorkDelegation(
	db: object,
	item:
		| (ApprovalWork &
				Pick<WorkItem, "accountableOwnerType" | "accountableOwnerId">)
		| typeof workItems
		| typeof pgWorkItems,
	now: string,
) {
	// Nest the correlated expression so Drizzle preserves outer-table qualifiers in SELECTs.
	return sql<boolean>`${sql`(EXISTS (
		SELECT 1 FROM organizations delegation_org
		JOIN organization_members delegation_owner ON delegation_owner.organization_id=delegation_org.id
		WHERE delegation_org.id=${item.orgId}
		AND COALESCE(${jsonRead(sql`delegation_org.metadata`, ["defaultApprovalMode"])}, ${WORK_DELEGATION_DEFAULTS.approvalMode})='auto'
		AND COALESCE(${item.accountableOwnerType}, 'user')='user'
		AND (delegation_owner.user_id=${item.accountableOwnerId} OR delegation_owner.descope_user_id=${item.accountableOwnerId})
		AND delegation_owner.status='active' AND delegation_owner.kind='human'
	) OR (${item.accountableOwnerType}='user' AND EXISTS (
		SELECT 1 FROM work_events delegation
		WHERE delegation.org_id=${item.orgId} AND delegation.work_item_id=${item.id}
		AND delegation.event_type IN ('work.created', 'work.accepted', 'work.specification_updated')
		AND ${sql`delegation.occurred_at::timestamptz > ${now}::timestamptz - interval '24 hours' AND delegation.occurred_at::timestamptz <= ${now}::timestamptz`}
		AND ${jsonRead(sql`delegation.payload`, ["workItemVersion"], "number")}
			BETWEEN ${planningApprovalVersion(db, item)} AND ${item.version}
		AND (
			(delegation.actor_type='user' AND delegation.actor_id=${item.accountableOwnerId}
			 AND delegation.actor_session_id IS NULL AND (
				delegation.event_type IN ('work.created','work.accepted') OR
				(delegation.event_type='work.specification_updated'
				 AND ${jsonRead(sql`delegation.payload`, ["ownerStarted"], "boolean")}=${booleanValue(true)})
			 ))
		)
	)))`}`;
}

export async function hasOwnerWorkDelegation(
	db: DbQueryClient,
	item: WorkItem,
	now: string,
) {
	const [row] = await db
		.select({
			delegated: ownerWorkDelegation(db, workItems, now).as("owner_delegated"),
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, item.orgId),
				eq(workItems.id, item.id),
				eq(workItems.version, item.version),
			),
		)
		.limit(1);
	return Boolean(row?.delegated);
}

type RiskApprovalWork =
	| (ApprovalWork &
			Pick<
				WorkItem,
				"accountableOwnerType" | "accountableOwnerId" | "executorType"
			>)
	| typeof workItems
	| typeof pgWorkItems;

/**
 * Whether the organization's active policy pack turns on auto mode
 * (`governancePolicy.autonomy.maxRisk: "high"`) and a tedi runs this Work, so
 * each action it takes is still rated on its own. Work that other agents run
 * keeps its approval.
 */
function autoModeStartsWork(
	item: Pick<RiskApprovalWork, "orgId" | "executorType">,
) {
	const autonomy = (key: string, kind: "text" | "number" | "json" = "text") =>
		jsonRead(sql`pack.definition`, ["governancePolicy", "autonomy", key], kind);
	return sql<boolean>`${sql`(COALESCE(${item.executorType}, '')='tedi' AND COALESCE((
		SELECT ${autonomy("version", "number")}=1 AND ${autonomy("maxRisk")}='high'
			AND NOT COALESCE(${autonomy("askForClasses", "json")} @> '["*"]'::jsonb, false)
		FROM policy_packs pack
		WHERE pack.organization_id=${item.orgId} AND pack.status='active'
		ORDER BY pack.version DESC LIMIT 1
	), false))`}`;
}

/**
 * A receipt cannot outlive what it was recorded from: the owner's delegation,
 * or the organization's auto mode.
 */
export function ownerWorkApprovalIsCurrent(
	db: object,
	item: RiskApprovalWork,
	now: string,
) {
	return sql`(CASE COALESCE(${jsonRead(workApprovalProposals.proposal, ["source"])}, '')
		WHEN 'owner_delegation' THEN ${ownerWorkDelegation(db, item, now)}
		WHEN 'organization_auto_mode' THEN ${autoModeStartsWork(item)}
		ELSE true END)`;
}

/**
 * The person an auto-mode receipt names: whoever published the active policy
 * pack, else an owner. Empty when no active owner or admin exists.
 */
const autoModeApproverId = sql<string>`(
	SELECT member.user_id FROM organization_members member
	WHERE member.organization_id=${workItems.orgId} AND member.status='active'
	AND member.kind='human' AND member.role IN ('owner','admin') AND member.user_id IS NOT NULL
	ORDER BY CASE WHEN (
		SELECT pack.published_by FROM policy_packs pack
		WHERE pack.organization_id=${workItems.orgId} AND pack.status='active'
		ORDER BY pack.version DESC LIMIT 1
	) IN (member.user_id, member.descope_user_id) THEN 0 WHEN member.role='owner' THEN 1 ELSE 2 END,
	member.user_id LIMIT 1
)`;

/** Record delegation in the lifecycle or admission batch for D1's start guard. */
export function ownerWorkApprovalStatements(
	db: DbQueryClient,
	item: Pick<WorkItem, "orgId" | "id" | "version" | "riskLevel">,
	now: string,
) {
	return standingApprovalStatements(db, item, now, {
		source: "owner_delegation",
		approverId: sql<string>`${workItems.accountableOwnerId}`,
		applies: ownerWorkDelegation(db, workItems, now),
		rationale: "The owner delegated this Work specification.",
		decisionRationale: "Recorded from the owner delegation receipt.",
	});
}

/** Whether an auto-mode receipt could be recorded for this Work now. */
export async function autoModeApprovesWork(
	db: DbQueryClient,
	item: Pick<WorkItem, "orgId" | "executorType">,
) {
	const [row] = await db
		.select({ autoMode: autoModeStartsWork(item).as("auto_mode") })
		.from(sql`(SELECT 1) AS auto_mode_subject`);
	return Boolean(row?.autoMode);
}

/** Writes nothing unless the organization's auto mode starts this Work. */
export function autoModeWorkApprovalStatements(
	db: DbQueryClient,
	item: Pick<WorkItem, "orgId" | "id" | "version" | "riskLevel">,
	now: string,
) {
	return standingApprovalStatements(db, item, now, {
		source: "organization_auto_mode",
		approverId: autoModeApproverId,
		applies: sql`${autoModeStartsWork(workItems)} AND ${autoModeApproverId} IS NOT NULL`,
		rationale:
			"The organization's auto mode lets its tedis start high-risk Work.",
		decisionRationale:
			"Recorded from the organization's policy pack; nobody reviewed this Work on its own.",
	});
}

function standingApprovalStatements(
	db: DbQueryClient,
	item: Pick<WorkItem, "orgId" | "id" | "version" | "riskLevel">,
	now: string,
	receipt: {
		source: "owner_delegation" | "organization_auto_mode";
		approverId: SQL<string>;
		applies: SQL;
		rationale: string;
		decisionRationale: string;
	},
) {
	if (item.riskLevel !== "high") return [] as const;
	const id = crypto.randomUUID();
	const proposal = db.insert(workApprovalProposals).select(
		db
			.select({
				id: sql<string>`${id}`.as("id"),
				orgId: workItems.orgId,
				workItemId: workItems.id,
				workItemVersion: workItems.version,
				authorityKey: sql<string>`'risk:high'`.as("authority_key"),
				action: sql<string>`'admission'`.as("action"),
				proposal: jsonParameter({ source: receipt.source }).as("proposal"),
				requesterType: sql<"system">`'system'`.as("requester_type"),
				requesterId: sql<string>`'tedix'`.as("requester_id"),
				approverType: sql<"user">`'user'`.as("approver_type"),
				approverId: receipt.approverId.as("approver_id"),
				rationale: sql<string>`${receipt.rationale}`.as("rationale"),
				expiresAt:
					sql<string>`${new Date(Date.parse(now) + 24 * 60 * 60 * 1000).toISOString()}`.as(
						"expires_at",
					),
				createdAt: sql<string>`${now}`.as("created_at"),
			})
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, item.orgId),
					eq(workItems.id, item.id),
					eq(workItems.version, item.version),
					receipt.applies,
					sql`NOT EXISTS (
						SELECT 1 FROM work_approval_proposals existing
						WHERE existing.org_id=${item.orgId} AND existing.work_item_id=${item.id}
						AND existing.work_item_version=${item.version} AND existing.action='admission'
						AND existing.authority_key='risk:high' AND existing.status='approved'
						AND existing.expires_at>${now}
					)`,
				),
			),
	);
	const decision = db.insert(workApprovalDecisions).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("id"),
				proposalId: workApprovalProposals.id,
				resolvedProposalVersion: sql<number>`2`.as("resolved_proposal_version"),
				decision: sql<"approved">`'approved'`.as("decision"),
				deciderType: sql<"user">`'user'`.as("decider_type"),
				deciderId: workApprovalProposals.approverId,
				rationale: sql<string>`${receipt.decisionRationale}`.as("rationale"),
				decidedAt: sql<string>`${now}`.as("decided_at"),
			})
			.from(workApprovalProposals)
			.where(eq(workApprovalProposals.id, id)),
	);
	return [proposal, decision] as const;
}
