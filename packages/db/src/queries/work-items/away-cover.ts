/**
 * Cover while a person is away. The teammate they named may answer their
 * questions and task reviews, in the teammate's own name, until the period
 * ends. Only an owner or admin can: they can already open those requests.
 * Nothing runs at the end; readers compare the period with the clock.
 */

import type { RequestCover } from "@tedix/api-contract/schemas/work-interaction-queries";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import {
	humanOnlyAskReasons,
	reservedDataOrApproval,
} from "@tedix/api-contract/utils/human-only-ask";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, asc, eq, gt, isNotNull, lte } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { WorkInteraction } from "../../schema/work-interactions";
import { organizationMembers } from "../../schema-pg/tables/access";
import { independentApprovalActor } from "./approval-actors";
import { LANE_FAILURE_DECISION_SOURCE } from "./lane-failure-decisions";
import { getWorkItemById } from "./work-item-reads";

const PRIVATE_SESSION_SCHEMA = "tedix.decision-capture.v1";

export interface CoverPerson {
	userId: string;
	name: string;
	/** Only an owner or admin may answer for someone else. */
	canAnswer: boolean;
}

export interface AwayPeriod {
	away: CoverPerson;
	cover: CoverPerson;
	from: string;
	until: string;
}

const memberColumns = {
	userId: organizationMembers.userId,
	name: organizationMembers.name,
	email: organizationMembers.email,
	role: organizationMembers.role,
	awayFrom: organizationMembers.awayFrom,
	awayUntil: organizationMembers.awayUntil,
	coverUserId: organizationMembers.coverUserId,
};

const activePeople = (orgId: string) =>
	and(
		eq(organizationMembers.organizationId, orgId),
		eq(organizationMembers.status, "active"),
		eq(organizationMembers.kind, "human"),
		isNotNull(organizationMembers.userId),
	);

const person = (row: {
	userId: string | null;
	name: string | null;
	email: string;
	role: string;
}): CoverPerson => ({
	userId: row.userId!,
	name: row.name || row.email,
	canAnswer: row.role === "owner" || row.role === "admin",
});

async function readPerson(db: DbQueryClient, orgId: string, userId: string) {
	const [row] = await db
		.select(memberColumns)
		.from(organizationMembers)
		.where(and(activePeople(orgId), eq(organizationMembers.userId, userId)))
		.limit(1);
	return row ?? null;
}

/** The team members a person can name, themself left out. */
export async function listCoverCandidates(
	db: DbQueryClient,
	orgId: string,
	userId: string,
): Promise<CoverPerson[]> {
	const rows = await db
		.select(memberColumns)
		.from(organizationMembers)
		.where(activePeople(orgId))
		.orderBy(asc(organizationMembers.name), asc(organizationMembers.email))
		.limit(200);
	return rows.filter((row) => row.userId !== userId).map(person);
}

/** The person's saved period, including one that has not started yet. */
export async function getAwayPeriod(
	db: DbQueryClient,
	orgId: string,
	userId: string,
	now: string,
): Promise<AwayPeriod | null> {
	const row = await readPerson(db, orgId, userId);
	if (!row?.awayFrom || !row.awayUntil || !row.coverUserId) return null;
	if (row.awayUntil <= now) return null;
	const cover = await readPerson(db, orgId, row.coverUserId);
	return cover
		? {
				away: person(row),
				cover: person(cover),
				from: row.awayFrom,
				until: row.awayUntil,
			}
		: null;
}

/** People the given person covers right now. */
export async function listCoveredPeriods(
	db: DbQueryClient,
	orgId: string,
	coverUserId: string,
	now: string,
): Promise<AwayPeriod[]> {
	const rows = await db
		.select(memberColumns)
		.from(organizationMembers)
		.where(
			and(
				activePeople(orgId),
				eq(organizationMembers.coverUserId, coverUserId),
				lte(organizationMembers.awayFrom, now),
				gt(organizationMembers.awayUntil, now),
			),
		)
		.limit(50);
	if (!rows.length) return [];
	const cover = await readPerson(db, orgId, coverUserId);
	return cover
		? rows.map((row) => ({
				away: person(row),
				cover: person(cover),
				from: row.awayFrom!,
				until: row.awayUntil!,
			}))
		: [];
}

export async function setAwayPeriod(
	db: DbQueryClient,
	input: {
		orgId: string;
		userId: string;
		period: { from: string; until: string; coverUserId: string } | null;
	},
): Promise<void> {
	await db
		.update(organizationMembers)
		.set({
			awayFrom: input.period?.from ?? null,
			awayUntil: input.period?.until ?? null,
			coverUserId: input.period?.coverUserId ?? null,
		})
		.where(
			and(
				eq(organizationMembers.organizationId, input.orgId),
				eq(organizationMembers.userId, input.userId),
			),
		);
}

type CoveredRequest = Pick<
	WorkInteraction,
	| "id"
	| "kind"
	| "subject"
	| "prompt"
	| "metadata"
	| "workItemId"
	| "creatorType"
	| "creatorId"
	| "targetType"
	| "targetId"
>;

/** Whether this person may answer a request as the cover for its target. */
export async function answersAsCover(
	db: DbQueryClient,
	orgId: string,
	request: CoveredRequest,
	actor: { type: string; id: string },
	now: string,
) {
	const cover = await requestCoverFor(db, orgId, request, actor, now);
	return cover && cover.coverUserId === actor.id && !cover.stays ? cover : null;
}

/** A private question from the person's own agent session is never shown. */
export function isPrivateSessionRequest(
	request: Pick<WorkInteraction, "metadata">,
) {
	return request.metadata.schema === PRIVATE_SESSION_SCHEMA;
}

/** Why this request is not the cover's to answer, or null when it is. */
export function coverStaysReason(
	request: Pick<
		CoveredRequest,
		"kind" | "subject" | "prompt" | "metadata" | "creatorType"
	>,
	facts: {
		canAnswer: boolean;
		askedByCover: boolean;
		taskReview: boolean;
	},
): string | null {
	const m = request.metadata;
	if (!facts.canAnswer)
		return "Only an owner or admin can answer for someone else.";
	if (isPrivateSessionRequest(request))
		return "It comes from a private agent session.";
	if (facts.askedByCover) return "The covering teammate asked it.";
	const decision = isRecord(m.decisionDeck) ? m.decisionDeck : null;
	const effects = decision?.protectedEffects;
	const text = `${request.subject}\n${request.prompt}`;
	if (
		m.recommendationWorkspaceId !== undefined ||
		m.laneHandoff !== undefined ||
		m.laneBlocker !== undefined ||
		m.connectionAccess !== undefined ||
		m.localImport !== undefined ||
		m.source === LANE_FAILURE_DECISION_SOURCE
	)
		return "It asks for a step only the person asked can take.";
	if (
		m.approvalOperation !== undefined ||
		m.nativeProviderApproval !== undefined ||
		m.delegatedApproval !== undefined ||
		decision?.kind === "approval" ||
		decision?.kind === "outbound"
	)
		return "It is an approval.";
	if (credentialCard(text, m)) return "It needs a sign-in or a secret.";
	// The question gate marks asks only their person may settle.
	const gate = isRecord(m.triage) ? m.triage : null;
	if (
		gate?.ownerClass !== undefined ||
		gate?.disposition === "owner" ||
		m.protected === true ||
		(Array.isArray(effects) && effects.length > 0) ||
		(Array.isArray(decision?.options) &&
			decision.options.some((option) => isRecord(option) && option.effect)) ||
		reservedDataOrApproval(text) ||
		humanOnlyAskReasons(text).length > 0
	)
		return "Consent, money, outside messages, legal matters and deleting data are never covered.";
	if (
		request.kind !== "question" &&
		request.kind !== "input" &&
		!facts.taskReview
	)
		return "It asks to take something on, not to answer or review.";
	return null;
}

/** A run finished and asks its person to review the task. */
async function isTaskReview(
	db: DbQueryClient,
	orgId: string,
	request: CoveredRequest,
) {
	if (
		request.kind !== "handoff" ||
		request.metadata.source !== "work-run-block" ||
		!request.workItemId
	)
		return false;
	const item = await getWorkItemById(db, request.workItemId, orgId);
	const block = item?.metadata?.runBlock;
	return (
		isRecord(block) &&
		block.interactionId === request.id &&
		block.kind === "done"
	);
}

/** One request seen against one away period. */
export async function coverForRequest(
	db: DbQueryClient,
	orgId: string,
	request: CoveredRequest,
	period: AwayPeriod,
	viewerId: string,
): Promise<RequestCover> {
	const coverActor = { type: "user" as const, id: period.cover.userId };
	// The system asks on nobody's behalf.
	const askedByCover =
		request.creatorType !== "system" &&
		!(await independentApprovalActor(
			db,
			orgId,
			{ type: request.creatorType, id: request.creatorId },
			coverActor,
		));
	return {
		awayUserId: period.away.userId,
		awayName: period.away.name,
		coverUserId: period.cover.userId,
		coverName: period.cover.name,
		until: period.until,
		covering: viewerId === period.cover.userId,
		stays: coverStaysReason(request, {
			canAnswer: period.cover.canAnswer,
			askedByCover,
			taskReview: await isTaskReview(db, orgId, request),
		}),
	};
}

/**
 * The cover that applies to a request addressed to a person, when the viewer is
 * that person or the teammate covering for them.
 */
export async function requestCoverFor(
	db: DbQueryClient,
	orgId: string,
	request: CoveredRequest,
	viewer: { type: string; id: string },
	now: string,
): Promise<RequestCover | null> {
	if (
		viewer.type !== "user" ||
		request.targetType !== "user" ||
		!request.targetId
	)
		return null;
	const period = await getAwayPeriod(db, orgId, request.targetId, now);
	if (
		!period ||
		period.from > now ||
		(viewer.id !== period.away.userId && viewer.id !== period.cover.userId)
	)
		return null;
	return coverForRequest(db, orgId, request, period, viewer.id);
}
