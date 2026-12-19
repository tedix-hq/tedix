import {
	DEFAULT_WORK_PROPOSAL_TRIAGE_SETTINGS,
	proposalDoneWhen,
	WorkProposalTriageOverrideSchema,
	WorkProposalVerdictSchema,
	type WorkProposalVerdict,
} from "@tedix/api-contract/schemas/work-proposal-triage";
import type { DbClient } from "@tedix/db/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import { getMembersByOrganization } from "@tedix/db/queries/member-memberships";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { getObjectiveById } from "@tedix/db/queries/tedi-objectives";
import {
	jaccardSimilarity,
	normalizeWorkItemTitle,
	tokenSet,
} from "@tedix/db/queries/work-title-similarity";
import { missingForAcceptance } from "@tedix/db/queries/work-items/acceptance-rule";
import {
	findSpentCreditBudget,
	listWorkBudgetEnvelopes,
} from "@tedix/db/queries/work-items/budgets";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import {
	createWorkInteraction,
	getWorkInteraction,
} from "@tedix/db/queries/work-items/interactions";
import {
	listProposalComparisons,
	listProposalExamples,
	listProposalPrerequisites,
	listProposalsToJudge,
	listUndeliveredProposalHolds,
	recordProposalHold,
} from "@tedix/db/queries/work-items/proposal-triage";
import {
	PROPOSAL_DIGEST_SCHEMA,
	PROPOSAL_TRIAGE_ACTOR,
	retireStaleProposalDigests,
} from "@tedix/db/queries/work-items/proposal-digests";
import {
	declineProposedWorkItem,
	markWorkItemDuplicate,
} from "@tedix/db/queries/work-items/triage";
import type {
	WorkItem,
	WorkItemAcceptanceContract,
} from "@tedix/db/schema/work-items";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { FactoryCycleRecordSchema } from "../services/factory-cycle";
import {
	holdReason,
	judgeWorkProposal,
} from "../services/work-proposal-judgment";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ACTOR = PROPOSAL_TRIAGE_ACTOR;

type OwnerReference = {
	orgId: string;
	ownerType: string | null;
	ownerId: string | null;
	projectId: string | null;
};

async function lookupHumanOwner(
	db: DbClient,
	orgId: string,
	userId: string | null,
) {
	if (userId !== null) {
		const member = await getMemberByCanonicalUserId(db, orgId, userId);
		return member?.status === "active" && member.kind === "human"
			? member.userId
			: null;
	}
	const owners = await getMembersByOrganization(db, orgId, {
		role: "owner",
		status: "active",
	});
	return (
		owners.find((member) => member.kind === "human" && member.userId)?.userId ??
		null
	);
}

async function humanOwner(
	db: DbClient,
	item: OwnerReference,
	projectOwnerId: string | null,
	resolveOwner = lookupHumanOwner,
) {
	for (const id of new Set([
		item.ownerType === "user" ? item.ownerId : null,
		projectOwnerId,
	])) {
		if (!id) continue;
		const ownerId = await resolveOwner(db, item.orgId, id);
		if (ownerId !== null) return ownerId;
	}
	return resolveOwner(db, item.orgId, null);
}

function similarity(a: string, b: string) {
	const left = normalizeWorkItemTitle(a);
	const right = normalizeWorkItemTitle(b);
	return left && right ? jaccardSimilarity(tokenSet(left), tokenSet(right)) : 0;
}

async function judgeProposal(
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
		actor: ACTOR,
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
	const duplicates = comparisons
		.filter((candidate) => candidate.workKind === item.workKind)
		.map((candidate) => ({
			candidate,
			score: Math.min(
				similarity(item.title, candidate.title),
				similarity(item.description ?? "", candidate.description ?? ""),
			),
		}))
		.filter(({ score }) => score >= policy.duplicateSimilarity);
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

async function digestId(
	orgId: string,
	ownerId: string,
	tick: number,
	verdictIds: string[],
) {
	const hash = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(
				JSON.stringify([
					PROPOSAL_DIGEST_SCHEMA,
					orgId,
					ownerId,
					tick,
					verdictIds,
				]),
			),
		),
	);
	const hex = [...hash.slice(0, 16)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
}

async function deliverDigests(db: DbClient, tick: number) {
	const now = new Date(tick).toISOString();
	const held = await listUndeliveredProposalHolds(db, now);
	const projectOwnerIds = new Map<string, string | null>();
	const resolvedOwnerIds = new Map<string, string | null>();
	async function resolveOwner(
		db: DbClient,
		orgId: string,
		userId: string | null,
	) {
		const key = JSON.stringify([orgId, userId]);
		let ownerId = resolvedOwnerIds.get(key);
		if (ownerId === undefined) {
			ownerId = await lookupHumanOwner(db, orgId, userId);
			resolvedOwnerIds.set(key, ownerId);
		}
		return ownerId;
	}
	const groups = new Map<
		string,
		{
			orgId: string;
			ownerId: string;
			rows: { id: string; title: string; verdict: WorkProposalVerdict }[];
		}
	>();
	for (const item of held) {
		const verdict = WorkProposalVerdictSchema.safeParse(
			item.payload.proposalVerdict,
		);
		if (!verdict.success) continue;
		const projectKey = JSON.stringify([item.orgId, item.projectId]);
		let projectOwnerId = projectOwnerIds.get(projectKey);
		if (projectOwnerId === undefined) {
			const project = item.projectId
				? await getProjectByIdForOrganization(db, item.orgId, item.projectId)
				: null;
			projectOwnerId = project?.ownerUserId ?? null;
			projectOwnerIds.set(projectKey, projectOwnerId);
		}
		const ownerId = await humanOwner(db, item, projectOwnerId, resolveOwner);
		if (!ownerId) continue;
		const key = JSON.stringify([item.orgId, ownerId]);
		const row = { id: item.id, title: item.title, verdict: verdict.data };
		const group = groups.get(key);
		if (group) group.rows.push(row);
		else groups.set(key, { orgId: item.orgId, ownerId, rows: [row] });
	}
	let delivered = 0;
	for (const { orgId, ownerId, rows } of groups.values()) {
		const verdictIds = rows.map(({ verdict }) => verdict.id).sort();
		const id = await digestId(orgId, ownerId, tick, verdictIds);
		if (await getWorkInteraction(db, { orgId, interactionId: id })) continue;
		const lines = rows.map(
			({ id, title, verdict }) =>
				`- [${
					title
						.replace(/[^\p{L}\p{N}\s.,:;!?'-]/gu, "")
						.replace(/\s+/gu, " ")
						.slice(0, 100) || "Open Work"
				}](/work/items/${id})\n  ${verdict.reason} ${verdict.recommendation}`,
		);
		await createWorkInteraction(db, {
			id,
			orgId,
			workItemId: rows[0]!.id,
			kind: "coordination",
			creator: ACTOR,
			targetType: "user",
			targetId: ownerId,
			subject: "Work proposals for your decision",
			prompt: `Review these proposals and decide what should happen to each.\n\n${lines.join("\n")}`,
			metadata: {
				schema: PROPOSAL_DIGEST_SCHEMA,
				triage: { status: "ok", urgency: "now" },
				proposalVerdictIds: verdictIds,
				proposalWorkItemIds: rows.map(({ id }) => id),
			},
			now,
		});
		delivered++;
	}
	return delivered;
}

export async function runWorkProposalTriage(env: CloudflareEnv, tick: number) {
	const db = coreDb(env);
	const proposals = await listProposalsToJudge(
		db,
		new Date(tick).toISOString(),
		24,
	);
	const counts: Record<string, number> = { proposals: proposals.length };
	// Judge proposals in order so later items can see earlier acceptances in their project.
	for (const item of proposals) {
		let outcome: string;
		try {
			outcome = await judgeProposal({ db, env }, item, tick);
		} catch (error) {
			outcome =
				error instanceof WorkFactoryError && error.code === "NOT_READY"
					? "changed"
					: "failed";
			if (outcome === "failed")
				console.warn(
					"work_proposal_triage_failed",
					item.id,
					safeExceptionTopology(error),
				);
		}
		counts[outcome] = (counts[outcome] ?? 0) + 1;
	}
	await retireStaleProposalDigests(db, new Date(tick).toISOString());
	counts.digests = await deliverDigests(db, tick);
	return counts;
}
