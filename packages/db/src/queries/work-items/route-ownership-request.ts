import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { organizationMembers } from "../../schema/organization-members";
import {
	workInteractions as d1WorkInteractions,
	workInteractionStoredColumns,
} from "../../schema/work-interactions";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { selectedStoredColumns } from "./factory-state";
import { requireWorkItem, WorkControlError } from "./factory-validation";
import { getWorkInteraction, type InteractionActor } from "./interactions";

function ownershipRecipients(
	db: DbQueryClient,
	orgId: string,
	userId?: string,
) {
	const members = coreTable(db, organizationMembers);
	return db
		.select({
			id: members.userId,
			name: members.name,
			email: members.email,
			role: members.role,
		})
		.from(members)
		.where(
			and(
				eq(members.organizationId, orgId),
				eq(members.kind, "human"),
				eq(members.status, "active"),
				isNotNull(members.userId),
				inArray(members.role, ["owner", "admin"]),
				userId === undefined ? undefined : eq(members.userId, userId),
			),
		)
		.orderBy(
			sql`case when ${members.role}='owner' then 0 else 1 end`,
			asc(members.userId),
		);
}

export async function listWorkOwnershipRecipients(
	db: DbQueryClient,
	input: { orgId: string; workItemId: string; stewardId: string },
) {
	const work = await getWorkItemById(db, input.workItemId, input.orgId);
	if (
		!work ||
		work.disposition !== "proposed" ||
		work.accountableOwnerId ||
		work.stewardType !== "tedi" ||
		work.stewardId !== input.stewardId
	)
		return undefined;
	const recipients = await ownershipRecipients(db, input.orgId);
	return recipients.flatMap((member) =>
		member.id ? [{ id: member.id, label: member.name || member.email }] : [],
	);
}

export async function routeWorkOwnershipRequest(
	db: DbQueryClient,
	input: {
		orgId: string;
		requestId: string;
		expectedRequestVersion: number;
		recipientId?: string;
		actor: InteractionActor;
		now: string;
	},
) {
	const { orgId, requestId, actor, now } = input;
	const req = await getWorkInteraction(db, { orgId, interactionId: requestId });
	if (!req || req.kind !== "coordination" || !req.workItemId)
		throw new WorkControlError(
			"NOT_FOUND",
			"Workspace coordination request not found",
		);
	const work = await requireWorkItem(db, orgId, req.workItemId);
	const receipt = req.metadata.ownershipRoute;
	const previousSteward =
		receipt && typeof receipt === "object" && !Array.isArray(receipt)
			? receipt.fromTediId
			: null;
	const requester =
		actor.type === req.creatorType &&
		actor.id === req.creatorId &&
		(actor.type !== "external_agent" ||
			(req.creatorSessionId === (actor.sessionId ?? null) &&
				req.creatorExternalSessionKey === (actor.externalSessionKey ?? null)));
	if (
		!requester &&
		!(
			actor.type === "tedi" &&
			actor.id === work.stewardId &&
			work.stewardType === "tedi" &&
			((req.targetType === "tedi" && req.targetId === actor.id) ||
				(req.targetType === "user" && previousSteward === actor.id))
		)
	)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Only the requester or the addressed steward can send this request",
		);
	if (
		work.disposition !== "proposed" ||
		work.accountableOwnerId ||
		req.status !== "open" ||
		(req.expiresAt && req.expiresAt <= now)
	)
		throw new WorkControlError(
			"CONFLICT",
			"This request no longer needs a first owner",
		);
	const alreadyRouted =
		req.targetType === "user" && !!req.metadata.ownershipRoute;
	if (
		!alreadyRouted &&
		(req.targetType !== "tedi" ||
			work.stewardType !== "tedi" ||
			work.stewardId !== req.targetId ||
			req.version !== input.expectedRequestVersion)
	)
		throw new WorkControlError(
			"CONFLICT",
			"Read the current request addressed to the Work steward",
		);
	if (
		alreadyRouted &&
		input.recipientId !== undefined &&
		input.recipientId !== req.targetId
	)
		throw new WorkControlError(
			"CONFLICT",
			"This request was already sent to someone else",
		);
	const [recipient] = await ownershipRecipients(
		db,
		orgId,
		alreadyRouted ? req.targetId! : input.recipientId,
	).limit(1);
	const workInteractions = coreTable(db, d1WorkInteractions);
	if (!recipient?.id)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			input.recipientId === undefined
				? "No eligible organization owner or admin was found"
				: "Choose an active organization owner or admin",
		);
	if (alreadyRouted) return req;
	const [routed] = await db
		.update(workInteractions)
		.set({
			targetType: "user",
			targetId: recipient.id,
			version: req.version + 1,
			metadata: {
				...req.metadata,
				ownershipRoute: {
					fromTediId: req.targetId,
					recipientId: recipient.id,
					recipientName: recipient.name || recipient.email,
					recipientRole: recipient.role,
					routedByType: actor.type,
					routedById: actor.id,
					routedAt: now,
					workLink: `/work/items/${work.id}`,
					nextAction: "Choose the first accountable owner for this proposal.",
				},
			},
		})
		.where(
			and(
				eq(workInteractions.orgId, orgId),
				eq(workInteractions.id, req.id),
				eq(workInteractions.version, req.version),
				eq(workInteractions.status, "open"),
				eq(workInteractions.targetType, "tedi"),
				eq(workInteractions.targetId, req.targetId!),
			),
		)
		.returning(
			selectedStoredColumns(
				db,
				d1WorkInteractions,
				workInteractionStoredColumns,
			),
		);
	if (!routed)
		throw new WorkControlError(
			"CONFLICT",
			"The request changed. Read it again.",
		);
	return routed;
}
