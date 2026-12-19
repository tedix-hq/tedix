import {
	DEFAULT_WORK_PROPOSAL_TRIAGE_SETTINGS,
	proposalDoneWhen,
	WorkProposalTriageOverrideSchema,
	type WorkProposalVerdict,
} from "@tedix/api-contract/schemas/work-proposal-triage";
import type { DbClient } from "@tedix/db/client";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { getObjectiveById } from "@tedix/db/queries/tedi-objectives";
import { missingForAcceptance } from "@tedix/db/queries/work-items/acceptance-rule";
import {
	findSpentCreditBudget,
	listWorkBudgetEnvelopes,
} from "@tedix/db/queries/work-items/budgets";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import {
	listProposalComparisons,
	listProposalExamples,
	listProposalPrerequisites,
	recordProposalHold,
} from "@tedix/db/queries/work-items/proposal-triage";
import { PROPOSAL_TRIAGE_ACTOR } from "@tedix/db/queries/work-items/proposal-digests";
import {
	declineProposedWorkItem,
	markWorkItemDuplicate,
} from "@tedix/db/queries/work-items/triage";
import type {
	WorkItem,
	WorkItemAcceptanceContract,
} from "@tedix/db/schema/work-items";
import { FactoryCycleRecordSchema } from "../services/factory-cycle";
import {
	holdReason,
	judgeWorkProposal,
} from "../services/work-proposal-judgment";
import { findProposalDuplicates } from "./work-proposal-duplicates";
import { humanOwner } from "./work-proposal-owner";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export async function judgeProposal(
	context: { db: DbClient; env: CloudflareEnv },
	item: WorkItem,
	tick: number,
) {
	const { db } = context;
	const now = new Date(tick).toISOString();
	const [organization, project] = await Promise.all([
		getOrganizationById(db, item.orgId),
		item.projectId
			? getProjectByIdForOrganization(db, item.orgId, item.projectId)
			: null,
	]);
	if (
		!organization ||
		organization.metadata?.retiredAt ||
		organization.metadata?.cancelledAt
	)
		return "skipped";
	const orgPolicy = WorkProposalTriageOverrideSchema.safeParse(
		organization.metadata?.workProposalTriage ?? {},
	);
	const projectPolicy = WorkProposalTriageOverrideSchema.safeParse(
		project?.metadata?.workProposalTriage ?? {},
	);
	if (
		!orgPolicy.success ||
		!projectPolicy.success ||
		orgPolicy.data.enabled === false ||
		projectPolicy.data.enabled === false
	)
		return "skipped";
	const policy = {
		...DEFAULT_WORK_PROPOSAL_TRIAGE_SETTINGS,
		...orgPolicy.data,
		...projectPolicy.data,
	};
	const checks: string[] = [];
	const verdictId = crypto.randomUUID();
	const exit = {
		orgId: item.orgId,
		workItemId: item.id,
		actor: PROPOSAL_TRIAGE_ACTOR,
		expectedWorkItemVersion: item.version,
	};
	const hold = async (
		reason: string,
		recommendation: string,
		score: number | null = null,
		decider: WorkProposalVerdict["decider"] = "checks",
	) => {
		const interval = policy.digestMinutes * MINUTE;
		const digestAfter = new Date(
			(Math.floor(tick / interval) + 1) * interval,
		).toISOString();
		return (await recordProposalHold(
			db,
			item,
			{
				id: verdictId,
				decision: "hold",
				checks,
				score,
				reason,
				recommendation,
				decider,
				digestAfter,
			},
			now,
		))
			? "held"
			: "changed";
	};

	const factoryCycle = FactoryCycleRecordSchema.optional().safeParse(
		item.metadata?.factoryCycle,
	);
	if (!factoryCycle.success)
		return hold(
			"The factory cycle record is invalid.",
			"Correct the factory cycle record before accepting this proposal.",
		);

	if (item.riskLevel !== "low" && item.riskLevel !== "medium")
		return hold(
			`Declared risk is ${item.riskLevel}.`,
			"Review the risk and explicitly decide whether to accept.",
		);
	checks.push(`Declared risk: ${item.riskLevel}.`);
	if (
		!policy.workKinds.includes(item.workKind) ||
		!policy.autoStartRisks.includes(item.riskLevel)
	)
		return hold(
			"Organization or project policy reserves this work for a person.",
			"Review the proposal and decide whether to accept.",
		);
	if (!project || project.status !== "active")
		return hold(
			"There is no active project.",
			"File this proposal under an active project.",
		);

	const comparisons = await listProposalComparisons(
		db,
		item,
		new Date(tick - policy.recentlyLandedDays * DAY).toISOString(),
	);
	const contract: WorkItemAcceptanceContract = item.acceptanceContract ??
		factoryCycle.data?.acceptanceContract ?? {
			version: 1 as const,
			doneLooksLike: proposalDoneWhen(item.description),
		};
	const duplicates = findProposalDuplicates(
		item,
		comparisons,
		policy.duplicateSimilarity,
	);
	if (duplicates.length === 1) {
		const { candidate, score } = duplicates[0]!;
		const reason =
			"The title and description match existing Work in the same project.";
		await markWorkItemDuplicate(db, {
			...exit,
			at: now,
			relationId: crypto.randomUUID(),
			duplicateOfWorkItemId: candidate.id,
			reason,
			proposalVerdict: {
				id: verdictId,
				decision: "duplicate",
				checks,
				score,
				reason,
				recommendation: "Use the original Work Item.",
				decider: "checks",
				duplicateOfWorkItemId: candidate.id,
			},
		});
		return "duplicate";
	}
	if (duplicates.length > 1)
		return hold(
			"Several Work Items appear to cover the same proposal.",
			"Choose the original Work Item to keep.",
		);
	checks.push(
		"No clear duplicate among open or recently landed Work in this project.",
	);

	const missing = missingForAcceptance(item, contract);
	if (missing.length)
		return hold(
			`The proposal is missing ${missing.join(", ")}.`,
			"Fill in the missing details and review the proposal.",
		);
	const executor = item.executorType && item.executorId;
	if (item.executorType === "human" || item.dispatchState === "held")
		return hold(
			"The proposal is assigned to a person or explicitly held from dispatch.",
			"Confirm the executor and decide whether to start.",
		);
	if (item.requiredAuthorities.length || item.reviewPolicy === "approval")
		return hold(
			"The proposal specifies a reserved authority or approval.",
			"Review the required authority before accepting.",
		);
	checks.push(
		executor
			? "A runner or tedi is assigned."
			: "An accountable owner is set. Runner selection stays with Work dispatch.",
	);

	const linked = await listProposalPrerequisites(db, item);
	const declared = item.metadata?.blockedByWorkItemIds;
	if (
		Array.isArray(declared) &&
		declared.some((id) => !linked.some((edge) => edge.id === id))
	)
		return hold(
			"A declared prerequisite is missing its Work link.",
			"Link the prerequisite before accepting.",
		);
	checks.push(
		linked.length
			? `${linked.length} linked prerequisites. Runner admission waits for them.`
			: "No unresolved prerequisite links.",
	);

	const budget = contract.taskContract?.budget;
	if (
		(policy.maxCostUsd !== null &&
			(!budget || budget.maxCostUsd > policy.maxCostUsd)) ||
		(policy.maxTokens !== null &&
			(!budget || budget.maxTokens > policy.maxTokens))
	)
		return hold(
			"The proposed budget is missing or above the automatic acceptance cap.",
			"Set a budget within policy or decide whether to approve an exception.",
		);

	const scopes = [
		["organization", item.orgId],
		["project", project.id],
		["work_item", item.id],
		["objective", item.objectiveId],
	] as const;
	const [spent, ...envelopes] = await Promise.all([
		findSpentCreditBudget(db, exit),
		...scopes.flatMap(([scopeType, scopeId]) =>
			scopeId
				? [
						listWorkBudgetEnvelopes(db, {
							orgId: item.orgId,
							scopeType,
							scopeId,
							at: now,
						}),
					]
				: [],
		),
	]);
	if (
		spent ||
		envelopes.some(
			({ data, nextCursor }) =>
				nextCursor ||
				data.some(
					(row) =>
						row.currency === "USD" &&
						row.mode === "stop" &&
						(row.committedMicros >= row.limitMicros ||
							row.committedMicros + (budget?.maxCostUsd ?? 0) * 1_000_000 >
								row.limitMicros),
				),
		)
	)
		return hold(
			"A Work budget has insufficient headroom for this proposal.",
			"Review the budget or reduce the proposed cost.",
		);
	checks.push(
		"No budget cap or exhausted budget blocked automatic acceptance.",
	);

	const owner = await humanOwner(
		db,
		{
			...item,
			ownerType: item.accountableOwnerType,
			ownerId: item.accountableOwnerId,
		},
		project.ownerUserId,
	);
	if (!owner)
		return hold(
			"No active human owner could be resolved.",
			"Assign an active human owner.",
		);
	const objectiveId = item.objectiveId ?? project.objectiveId;
	const [objective, examples] = await Promise.all([
		objectiveId ? getObjectiveById(db, objectiveId, item.orgId) : null,
		listProposalExamples(db, item, owner),
	]);
	const verdict = await judgeWorkProposal(
		context,
		item.orgId,
		{
			proposal: {
				title: item.title.slice(0, 300),
				description: item.description?.slice(0, 6000),
				doneWhen: contract.doneLooksLike,
				kind: item.workKind,
				risk: item.riskLevel,
				budget,
			},
			project: {
				name: project.name,
				description: project.description?.slice(0, 2500),
			},
			objective: objective
				? {
						title: objective.title,
						description: objective.description?.slice(0, 2500),
					}
				: null,
			inFlight: comparisons
				.filter(({ disposition }) => disposition === "accepted")
				.slice(0, 15)
				.map(({ title, description }) => ({
					title: title.slice(0, 200),
					description: description?.slice(0, 400),
				})),
			ownerExamples: examples.map(({ title, reason, ...example }) => ({
				...example,
				title: title.slice(0, 200),
				reason: typeof reason === "string" ? reason.slice(0, 300) : null,
			})),
		},
		policy.confidence,
	);
	if (!verdict)
		return hold(
			"The judgment service could not assess the proposal.",
			"Review its fit, expected value and overlap with current Work.",
		);
	const { choice, score, decider } = verdict;
	if (score < policy.confidence)
		return hold(
			"The judgment fell below the configured confidence.",
			"Review the project's priorities, expected cost and overlap before deciding.",
			score,
			decider,
		);
	if (choice !== "accept" && choice !== "decline") {
		const [reason, recommendation] = holdReason(choice);
		return hold(reason, recommendation, score, decider);
	}

	// Recheck policy after inference. Changes to the proposal itself are fenced by its version.
	const [currentOrganization, currentProject] = await Promise.all([
		getOrganizationById(db, item.orgId),
		getProjectByIdForOrganization(db, item.orgId, project.id),
	]);
	if (
		!currentOrganization ||
		!currentProject ||
		currentProject.status !== "active" ||
		currentOrganization.updatedAt !== organization.updatedAt ||
		currentProject.updatedAt !== project.updatedAt
	)
		return "changed";

	if (choice === "decline") {
		const reason =
			"Judged clearly unusable as proposed or outside the project's purpose.";
		await declineProposedWorkItem(db, {
			...exit,
			reason,
			at: now,
			proposalVerdict: {
				id: verdictId,
				decision: "decline",
				checks,
				score,
				reason,
				recommendation: "Decline the proposal.",
				decider,
			},
		});
	} else {
		const reason =
			"Judged worthwhile now based on project fit, expected value, cost and in-flight Work.";
		await acceptWorkItem(db, {
			...exit,
			acceptanceContract: contract,
			acceptedAt: now,
			applyProjectDispatchDefault: true,
			proposalVerdict: {
				id: verdictId,
				decision: "accept",
				checks,
				score,
				reason,
				recommendation:
					"Accept and let Work dispatch select an eligible runner.",
				decider,
			},
		});
	}
	return choice;
}
