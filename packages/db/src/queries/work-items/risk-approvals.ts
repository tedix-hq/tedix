import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { humanReservedActionClasses } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import {
	and,
	asc,
	desc,
	eq,
	gte,
	inArray,
	isNull,
	ne,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { dispatcherHealthReports as d1DispatcherHealthReports } from "../../schema/dispatcher-health";
import { externalAgentPrincipals as d1ExternalAgentPrincipals } from "../../schema/external-agent-identity";
import { organizationMembers as d1OrganizationMembers } from "../../schema/organization-members";
import { tedis as d1Tedis } from "../../schema/tedis";
import {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
} from "../../schema/work-approvals";
import {
	type WorkItem,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { canonicalWorkPartyOwner } from "../external-agent-identity/canonical-party";
import { getActiveOrganizationPolicyPack } from "../kernel-runtime-support";
import {
	isRunnerOwnerDecision,
	WORK_ADMISSION_APPROVAL_ACTION,
} from "./admission-approval-policy";
import { decideWorkApproval, proposeWorkApproval } from "./approvals";
import {
	hasOwnerWorkDelegation,
	matchesWorkApprovalVersion,
	ownerWorkApprovalIsCurrent,
	ownerWorkDelegation,
	ownerWorkApprovalStatements,
} from "./planning-approval";

/**
 * The organization's designated approval tedi
 * (`gatingPolicy.delegationApprover` on its active policy pack), when it is an
 * active tedi independent of this Work and the Work names no human-reserved
 * action. Otherwise null, and a human owner decides.
 */
async function resolveRiskApprovalTedi(
	db: DbQueryClient,
	item: WorkItem,
): Promise<string | null> {
	if (
		humanReservedActionClasses(`${item.title}\n${item.description ?? ""}`)
			.length
	)
		return null;
	const pack = await getActiveOrganizationPolicyPack(db, item.orgId);
	const gating = pack?.definition?.gatingPolicy;
	const designation =
		gating && typeof gating === "object" && !Array.isArray(gating)
			? (gating as Record<string, JsonValue>).delegationApprover
			: null;
	if (
		!designation ||
		typeof designation !== "object" ||
		Array.isArray(designation) ||
		designation.type !== "tedi" ||
		typeof designation.id !== "string" ||
		!designation.id.trim()
	)
		return null;
	const tediId = designation.id.trim();
	// Not independent: the tedi answers for this Work. Stewardship confers no
	// execution, and admission ignores an approval decided by the executor.
	if (
		item.accountableOwnerType === "tedi" &&
		item.accountableOwnerId === tediId
	)
		return null;
	const tedis = coreTable(db, d1Tedis);
	const [tedi] = await db
		.select({ id: tedis.id })
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, item.orgId),
				eq(tedis.id, tediId),
				eq(tedis.status, "active"),
				isNull(tedis.retiredAt),
				sql`${tedis.slug}<>''`,
			),
		)
		.limit(1);
	return tedi?.id ?? null;
}

export function buildWorkRiskApprovalsStatement(
	db: DbQueryClient,
	item: WorkItem | typeof d1WorkItems,
	now: string,
) {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	return db
		.select({
			approverType: workApprovalProposals.approverType,
			approverId: workApprovalProposals.approverId,
			workItemVersion: workApprovalProposals.workItemVersion,
			status: workApprovalProposals.status,
			expiresAt: sql<string>`${workApprovalProposals.expiresAt}`.as(
				"risk_approval_expires_at",
			),
		})
		.from(workApprovalProposals)
		.where(
			and(
				eq(workApprovalProposals.orgId, item.orgId),
				eq(workApprovalProposals.workItemId, item.id),
				or(
					eq(workApprovalProposals.workItemVersion, item.version),
					and(
						ne(workApprovalProposals.status, "pending"),
						matchesWorkApprovalVersion(db, item),
					),
				),
				ownerWorkApprovalIsCurrent(db, item, now),
				eq(
					workApprovalProposals.authorityKey,
					sql`'risk:' || ${item.riskLevel}`,
				),
				eq(workApprovalProposals.action, "admission"),
			),
		)
		.limit(10);
}

/** A runner that has not reported for this long no longer says who runs the Work. */
const RUNNER_REPORT_WINDOW_MS = 7 * 86400000;

/**
 * The people whose own agents run this Work: the owner of its assigned agent,
 * or the accounts whose machines run its lane. Empty when a runner that is no
 * person's own agent may run it, or when that is not known.
 */
export async function workRunnerOwnerIds(
	db: DbQueryClient,
	item: Pick<WorkItem, "orgId" | "executorType" | "executorId">,
	now: string,
): Promise<string[]> {
	if (item.executorType !== "external_agent" || !item.executorId) return [];
	const owners = await workRunnerOwnerIdsByExecutor(
		db,
		item.orgId,
		[item.executorId],
		now,
	);
	return owners.get(item.executorId) ?? [];
}

/** Runner owners for several external agents in two queries, keyed by agent id. */
export async function workRunnerOwnerIdsByExecutor(
	db: DbQueryClient,
	orgId: string,
	executorIds: readonly string[],
	now: string,
): Promise<Map<string, string[]>> {
	const result = new Map<string, string[]>();
	if (!executorIds.length) return result;
	const principals = coreTable(db, d1ExternalAgentPrincipals);
	const reports = coreTable(db, d1DispatcherHealthReports);
	const [principalRows, laneRows] = await Promise.all([
		db
			.select({
				principalId: principals.id,
				ownerId: canonicalWorkPartyOwner(db, principals).as("runner_owner_id"),
			})
			.from(principals)
			.where(
				and(
					eq(principals.organizationId, orgId),
					anyIds(db, principals.id, executorIds),
				),
			),
		db
			.selectDistinct({
				executor: reports.executor,
				reportedBy: reports.reportedBy,
			})
			.from(reports)
			.where(
				and(
					eq(reports.orgId, orgId),
					anyIds(db, reports.executor, executorIds),
					gte(
						reports.observedAt,
						new Date(Date.parse(now) - RUNNER_REPORT_WINDOW_MS).toISOString(),
					),
				),
			)
			.orderBy(asc(reports.executor), asc(reports.reportedBy)),
	]);
	const ownerByPrincipal = new Map(
		principalRows.map((row) => [row.principalId, row.ownerId]),
	);
	const lanesByExecutor = new Map<string, (string | null)[]>();
	for (const lane of laneRows) {
		const lanes = lanesByExecutor.get(lane.executor) ?? [];
		if (lanes.length < 50) lanes.push(lane.reportedBy);
		lanesByExecutor.set(lane.executor, lanes);
	}
	for (const executorId of executorIds) {
		const owners = new Set<string>();
		const ownerId = ownerByPrincipal.get(executorId);
		if (ownerId) owners.add(ownerId);
		let known = true;
		for (const reportedBy of lanesByExecutor.get(executorId) ?? []) {
			if (!reportedBy?.startsWith("user:")) {
				known = false;
				break;
			}
			owners.add(reportedBy.slice("user:".length));
		}
		result.set(executorId, known ? [...owners] : []);
	}
	return result;
}

type WorkRiskApprovalRows = Awaited<
	ReturnType<typeof buildWorkRiskApprovalsStatement>
>;

/**
 * The approval and delegation facts `ensureWorkRiskApproval` reads for many
 * Work Items, loaded in a fixed number of queries instead of one to three per
 * item. Pass an item's entry as that call's snapshot; Work without an entry
 * falls back to reading its own facts.
 */
export async function loadWorkRiskApprovalSnapshots(
	db: DbQueryClient,
	orgId: string,
	items: readonly WorkItem[],
	now: string,
) {
	const snapshots = new Map<
		string,
		{
			ownerDelegated: boolean;
			riskApprovals: WorkRiskApprovalRows;
			runnerOwnerIds?: readonly string[];
		}
	>();
	const risky = items.filter(
		(item) =>
			item.orgId === orgId &&
			item.disposition === "accepted" &&
			["high", "critical"].includes(item.riskLevel),
	);
	if (!risky.length) return snapshots;
	const ids = risky.map((item) => item.id);
	const workItems = coreTable(db, d1WorkItems);
	const proposals = coreTable(db, d1WorkApprovalProposals);
	const highIds = risky
		.filter((item) => item.riskLevel === "high")
		.map((item) => item.id);
	const [approvalRows, delegationRows] = await Promise.all([
		db
			.select({
				workItemId: proposals.workItemId,
				itemVersion: workItems.version,
				itemRiskLevel: workItems.riskLevel,
				approverType: proposals.approverType,
				approverId: proposals.approverId,
				workItemVersion: proposals.workItemVersion,
				status: proposals.status,
				expiresAt: sql<string>`${proposals.expiresAt}`.as(
					"risk_approval_expires_at",
				),
			})
			.from(proposals)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, proposals.orgId),
					eq(workItems.id, proposals.workItemId),
				),
			)
			.where(
				and(
					eq(proposals.orgId, orgId),
					anyIds(db, proposals.workItemId, ids),
					or(
						eq(proposals.workItemVersion, workItems.version),
						and(
							ne(proposals.status, "pending"),
							matchesWorkApprovalVersion(db, workItems),
						),
					),
					ownerWorkApprovalIsCurrent(db, workItems, now),
					eq(proposals.authorityKey, sql`'risk:' || ${workItems.riskLevel}`),
					eq(proposals.action, "admission"),
				),
			),
		highIds.length
			? db
					.select({
						id: workItems.id,
						delegated: ownerWorkDelegation(db, workItems, now).as(
							"owner_delegated",
						),
					})
					.from(workItems)
					.where(
						and(eq(workItems.orgId, orgId), anyIds(db, workItems.id, highIds)),
					)
			: Promise.resolve([] as { id: string; delegated: boolean }[]),
	]);
	const delegated = new Map(
		delegationRows.map((row) => [row.id, row.delegated]),
	);
	const riskyById = new Map(risky.map((item) => [item.id, item]));
	const changed = new Set<string>();
	const approvalsByItem = new Map<string, WorkRiskApprovalRows>();
	for (const {
		workItemId,
		itemVersion,
		itemRiskLevel,
		...row
	} of approvalRows) {
		const item = riskyById.get(workItemId);
		if (!item) continue;
		if (item.version !== itemVersion || item.riskLevel !== itemRiskLevel) {
			changed.add(workItemId);
			continue;
		}
		const rows = approvalsByItem.get(workItemId) ?? [];
		if (rows.length < 10) rows.push(row);
		approvalsByItem.set(workItemId, rows);
	}
	const runnerExecutors = new Set<string>();
	for (const item of risky)
		if (
			item.executorType === "external_agent" &&
			item.executorId &&
			approvalsByItem
				.get(item.id)
				?.some(
					(row) => row.status === "approved" && row.approverType === "user",
				)
		)
			runnerExecutors.add(item.executorId);
	const runnerOwners = await workRunnerOwnerIdsByExecutor(
		db,
		orgId,
		[...runnerExecutors],
		now,
	);
	for (const item of risky) {
		// Work that changed since it was read keeps its own up-to-date reads.
		if (
			changed.has(item.id) ||
			(item.riskLevel === "high" && !delegated.has(item.id))
		)
			continue;
		snapshots.set(item.id, {
			ownerDelegated: delegated.get(item.id) ?? false,
			riskApprovals: approvalsByItem.get(item.id) ?? [],
			runnerOwnerIds:
				item.executorType === "external_agent" && item.executorId
					? (runnerOwners.get(item.executorId) ?? [])
					: [],
		});
	}
	return snapshots;
}

/** Why Tedix asks again: the newest earlier decision that no longer admits the Work. */
async function riskApprovalRequestReason(
	db: DbQueryClient,
	item: WorkItem,
	authorityKey: string,
	now: string,
	escalated: boolean,
) {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	const [previous] = await db
		.select({
			workItemVersion: workApprovalProposals.workItemVersion,
			status:
				sql<string>`CASE WHEN ${workApprovalProposals.status}='pending' THEN 'expired' ELSE ${workApprovalProposals.status} END`.as(
					"previous_risk_status",
				),
			approverType: workApprovalProposals.approverType,
			decisionRationale: workApprovalDecisions.rationale,
		})
		.from(workApprovalProposals)
		.leftJoin(
			workApprovalDecisions,
			eq(workApprovalDecisions.proposalId, workApprovalProposals.id),
		)
		.where(
			and(
				eq(workApprovalProposals.orgId, item.orgId),
				eq(workApprovalProposals.workItemId, item.id),
				eq(workApprovalProposals.authorityKey, authorityKey),
				eq(workApprovalProposals.action, "admission"),
				ne(workApprovalProposals.status, "cancelled"),
				or(
					ne(workApprovalProposals.status, "pending"),
					sql`${workApprovalProposals.expiresAt}<=${now}`,
				),
			),
		)
		.orderBy(
			desc(workApprovalProposals.workItemVersion),
			desc(workApprovalProposals.createdAt),
		)
		.limit(1);
	if (!previous) return null;
	const note = previous.decisionRationale?.trim().replace(/\s+/g, " ");
	const quoted = note
		? ` Its reason: "${note.length > 600 ? `${note.slice(0, 599)}…` : note}"`
		: "";
	if (escalated && previous.status === "rejected")
		return `The approval tedi rejected it at version ${previous.workItemVersion}, so you decide whether it may run.${quoted}`;
	if (escalated)
		return "The approval tedi did not decide in time, so you decide whether it may run.";
	if (previous.workItemVersion >= item.version) return null;
	const earlier = `version ${previous.workItemVersion}`;
	if (previous.status === "approved")
		return `The approval given for ${earlier} does not cover version ${item.version}, because the Work changed after it.`;
	if (previous.status === "rejected")
		return `It was rejected at ${earlier}; the Work has changed since, so it needs a new decision.${quoted}`;
	return `The request for ${earlier} expired undecided; the Work has changed since.`;
}

/**
 * Materialize the risk decision that otherwise leaves accepted Work invisible.
 * The designated approval tedi decides when one is valid; a human owner
 * decides otherwise, and also when the tedi rejected the Work or let its
 * request expire. Each new request says why an earlier decision no longer
 * applies. A person's approval does not admit Work that only their own agents
 * run, so Tedix then asks another organization owner or admin as well.
 */
export async function ensureWorkRiskApproval(
	db: DbQueryClient,
	item: WorkItem,
	now: string,
	snapshot?: {
		ownerDelegated: boolean;
		riskApprovals: Awaited<ReturnType<typeof buildWorkRiskApprovalsStatement>>;
		runnerOwnerIds?: readonly string[];
	},
) {
	if (
		item.disposition !== "accepted" ||
		!["high", "critical"].includes(item.riskLevel)
	)
		return;
	const authorityKey = `risk:${item.riskLevel}`;
	if (
		item.riskLevel === "high" &&
		(snapshot?.ownerDelegated ?? (await hasOwnerWorkDelegation(db, item, now)))
	) {
		// The insert-select would do nothing when this exact approval already exists.
		if (
			snapshot?.riskApprovals.some(
				(row) =>
					row.workItemVersion === item.version &&
					row.status === "approved" &&
					row.expiresAt > now,
			)
		)
			return;
		const statements = ownerWorkApprovalStatements(db, item, now);
		if (statements.length) await db.batch(statements);
		return true;
	}
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const existing =
		snapshot?.riskApprovals ??
		(await buildWorkRiskApprovalsStatement(db, item, now));
	const lapsed = (row: (typeof existing)[number]) =>
		row.status === "expired" ||
		(row.status === "pending" && row.expiresAt <= now);
	const runnerApproved = existing.filter(
		(row) => row.status === "approved" && row.approverType === "user",
	);
	const runnerOwnerIds = runnerApproved.length
		? (snapshot?.runnerOwnerIds ?? (await workRunnerOwnerIds(db, item, now)))
		: [];
	// The approval of the person whose own agents run the Work does not admit
	// it, so it neither stands as the decision nor ends the search for one.
	const ownApproval = (row: (typeof existing)[number]) =>
		runnerApproved.includes(row) &&
		isRunnerOwnerDecision(
			{ deciderType: row.approverType, deciderId: row.approverId },
			runnerOwnerIds,
		);
	const second = existing.some(ownApproval);
	// A person's decision stands for this version. A tedi that rejected the
	// Work or let its request lapse hands the decision to a person, so accepted
	// Work never waits for an approval nobody can give.
	if (
		existing.some(
			(row) =>
				!ownApproval(row) &&
				(row.approverType === "user" ||
					(!lapsed(row) && row.status !== "rejected")),
		)
	)
		return;
	const tediId = existing.length
		? null
		: await resolveRiskApprovalTedi(db, item);
	const reason = second
		? "The person whose own agents run it already approved it, so it also needs a second approval from someone else."
		: await riskApprovalRequestReason(
				db,
				item,
				authorityKey,
				now,
				existing.length > 0,
			);
	let approverId = tediId;
	if (second) {
		const [approver] = await db
			.select({ userId: organizationMembers.userId })
			.from(organizationMembers)
			.where(
				and(
					eq(organizationMembers.organizationId, item.orgId),
					eq(organizationMembers.status, "active"),
					eq(organizationMembers.kind, "human"),
					inArray(organizationMembers.role, ["owner", "admin"]),
					sql`${organizationMembers.userId} IS NOT NULL`,
					runnerOwnerIds.length
						? sql`${organizationMembers.userId} NOT IN (${sql.join(
								runnerOwnerIds.map((id) => sql`${id}`),
								sql`, `,
							)})`
						: undefined,
				),
			)
			.orderBy(
				sql`CASE WHEN ${organizationMembers.role}='owner' THEN 0 ELSE 1 END`,
				asc(organizationMembers.userId),
			)
			.limit(1);
		approverId = approver?.userId ?? null;
	} else if (!approverId) {
		const ownerId =
			item.accountableOwnerType === "user" ? item.accountableOwnerId : null;
		const [approver] = await db
			.select({ userId: organizationMembers.userId })
			.from(organizationMembers)
			.where(
				and(
					eq(organizationMembers.organizationId, item.orgId),
					eq(organizationMembers.status, "active"),
					eq(organizationMembers.kind, "human"),
					sql`${organizationMembers.userId} IS NOT NULL`,
					sql`(${organizationMembers.userId}=${ownerId} OR ${organizationMembers.role}='owner')`,
				),
			)
			.orderBy(
				sql`CASE WHEN ${organizationMembers.userId}=${ownerId} THEN 0 ELSE 1 END`,
				asc(organizationMembers.userId),
			)
			.limit(1);
		approverId = approver?.userId ?? null;
	}
	if (!approverId) return;
	// Stable identity also fences concurrent passes after a decision is recorded.
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			`risk-approval:${item.orgId}:${item.id}:${item.version}:${item.riskLevel}${tediId ? `:tedi:${tediId}` : ""}${second ? `:second:${approverId}` : ""}`,
		),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
	// Requests Tedix opened for an earlier version cannot admit this one; keep
	// a single open request for the Work.
	await db
		.update(workApprovalProposals)
		.set({
			status: "cancelled",
			resolutionFence: crypto.randomUUID(),
			resolvedAt: now,
			version: sql`${workApprovalProposals.version}+1`,
		})
		.where(
			and(
				eq(workApprovalProposals.orgId, item.orgId),
				eq(workApprovalProposals.workItemId, item.id),
				sql`${workApprovalProposals.workItemVersion}<${item.version}`,
				eq(workApprovalProposals.authorityKey, authorityKey),
				eq(workApprovalProposals.action, "admission"),
				eq(workApprovalProposals.requesterType, "system"),
				eq(workApprovalProposals.status, "pending"),
			),
		);
	try {
		await proposeWorkApproval(db, {
			id,
			orgId: item.orgId,
			workItemId: item.id,
			workItemVersion: item.version,
			authorityKey,
			requesterType: "system",
			requesterId: "tedix",
			approverType: tediId ? "tedi" : "user",
			approverId,
			proposal: { workItemId: item.id },
			rationale: `This Work needs your approval before it can run because its risk is ${item.riskLevel}.${reason ? ` ${reason}` : ""}`,
			// The redrive wakes a tedi every few minutes; one that cannot decide
			// within a day hands the decision to a human owner.
			expiresAt: new Date(
				Date.parse(now) + (tediId ? 1 : 30) * 86400000,
			).toISOString(),
			now,
		});
	} catch (error) {
		const raced = await db
			.select({ id: workApprovalProposals.id })
			.from(workApprovalProposals)
			.where(
				and(
					eq(workApprovalProposals.orgId, item.orgId),
					eq(workApprovalProposals.id, id),
				),
			)
			.limit(1);
		if (!raced.length) throw error;
	}
	return true;
}

/**
 * Record a high-risk approval someone already gave for this exact run outside
 * the Work approval inbox: the person who picked a tedi in Home, or who (or
 * whose approval tedi) approved Home's held delegation. A pending request
 * already addressed to the same approver is decided instead of duplicated.
 * Critical risk is never carried this way.
 */
export async function recordGivenWorkRiskApproval(
	db: DbQueryClient,
	input: {
		item: WorkItem;
		approverType: "user" | "tedi";
		approverId: string;
		source: string;
		rationale: string;
		now: string;
	},
): Promise<void> {
	const { item } = input;
	if (item.disposition !== "accepted" || item.riskLevel !== "high") return;
	const authorityKey = "risk:high";
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const [pending] = await db
		.select({
			id: workApprovalProposals.id,
			version: workApprovalProposals.version,
		})
		.from(workApprovalProposals)
		.where(
			and(
				eq(workApprovalProposals.orgId, item.orgId),
				eq(workApprovalProposals.workItemId, item.id),
				eq(workApprovalProposals.workItemVersion, item.version),
				eq(workApprovalProposals.authorityKey, authorityKey),
				eq(workApprovalProposals.action, WORK_ADMISSION_APPROVAL_ACTION),
				eq(workApprovalProposals.approverType, input.approverType),
				eq(workApprovalProposals.approverId, input.approverId),
				eq(workApprovalProposals.status, "pending"),
				sql`${workApprovalProposals.expiresAt}>${input.now}`,
			),
		)
		.limit(1);
	const proposal =
		pending ??
		(await proposeWorkApproval(db, {
			id: crypto.randomUUID(),
			orgId: item.orgId,
			workItemId: item.id,
			workItemVersion: item.version,
			authorityKey,
			requesterType: "system",
			requesterId: "tedix",
			approverType: input.approverType,
			approverId: input.approverId,
			proposal: { source: input.source },
			rationale: input.rationale,
			expiresAt: new Date(Date.parse(input.now) + 86400000).toISOString(),
			now: input.now,
		}));
	await decideWorkApproval(db, {
		id: crypto.randomUUID(),
		orgId: item.orgId,
		proposalId: proposal.id,
		expectedVersion: proposal.version,
		decision: "approved",
		deciderType: input.approverType,
		deciderId: input.approverId,
		rationale: input.rationale,
		now: input.now,
	});
}
