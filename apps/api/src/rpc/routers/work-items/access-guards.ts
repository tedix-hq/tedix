import type { DbQueryClient } from "@tedix/db/query-client";
import { getWorkItemIdForAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import {
	requireActivePrincipal,
	WorkControlError,
} from "@tedix/db/queries/work-items/factory-validation";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { requireOrgId } from "../../org-scope";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { verifiedActiveWorkActor } from "../work-items-principal";
import { verifiedActiveUserMembership } from "../work-items-user-membership";

export async function resolveWorkItemId(context: BaseContext, id: string) {
	const lowered = id.toLowerCase();
	if (lowered.length === 36) return lowered;
	const matches = await listWorkItemsPage(context.db, {
		orgId: requireOrgId(context),
		idPrefix: lowered,
		limit: 10,
	});
	if (matches.total === 0)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"No Work Item matches this prefix in this organization",
		);
	if (matches.total !== 1)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Ambiguous Work prefix (${matches.total} matches). Use a canonical id: ${matches.data.map((item) => item.id).join(", ")}`,
		);
	return matches.data[0]!.id;
}

export async function assertWorkItemAccess(context: BaseContext, id: string) {
	const orgId = requireOrgId(context);
	const workItem = await getWorkItemById(context.db, id);
	if (workItem?.orgId === orgId) return workItem;
	// An id in another organization gets exactly the answer of an id that
	// exists nowhere, so the reply never confirms another tenant's item.
	const workItemId = workItem
		? undefined
		: await getWorkItemIdForAttempt(context.db, { orgId, attemptId: id });
	throw createError(
		ErrorCodes.NOT_FOUND,
		workItemId
			? `That id is an Attempt of Work Item ${workItemId}; pass the Work Item id`
			: "Work Item not found in this organization. Search by title with work.list_work_items using titleContains, then use the returned id.",
	);
}

export async function requireOwnerAdminWorkItemAuthor(
	context: BaseContext,
	orgId: string,
	action = "Work Item lifecycle change",
): Promise<string> {
	const membership = await verifiedActiveUserMembership(
		context,
		orgId,
		"owner/admin",
	);
	if (
		membership?.status !== "active" ||
		(membership.role !== "owner" && membership.role !== "admin")
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			`${action} requires a current active organization owner or admin membership`,
		);
	}
	return membership.userId;
}

/**
 * Read counterpart of `requireOwnerAdminWorkItemAuthor` for owner/admin-only
 * audit views: the same membership rule, with refusals that name the read.
 */
export async function requireOwnerAdminWorkReader(
	context: BaseContext,
	orgId: string,
	purpose: string,
): Promise<string> {
	const membership = await verifiedActiveUserMembership(
		context,
		orgId,
		"owner/admin",
		purpose,
	);
	if (membership.role !== "owner" && membership.role !== "admin")
		throw createError(
			ErrorCodes.FORBIDDEN,
			`${purpose} requires a current active organization owner or admin membership`,
		);
	return membership.userId;
}

/** Case/portfolio writes are restricted to owner/admin humans or active,
 * gateway-verified tedi/external-agent credentials. */
export async function verifiedWorkFactoryMutator(
	context: BaseContext,
	orgId: string,
) {
	const actor = await verifiedActiveWorkActor(context, orgId);
	if (actor.type !== "user") return actor;
	return {
		type: "user" as const,
		id: await requireOwnerAdminWorkItemAuthor(
			context,
			orgId,
			"Work factory mutation",
		),
		sessionId: undefined,
		externalSessionKey: undefined,
	};
}

/**
 * An accountable owner must name a principal that is active in the
 * organization; an unknown id is only discovered later, when a hand-off
 * resolves it. "team" owners have no principal registry to check against.
 */
export async function assertActiveWorkItemOwner(
	db: DbQueryClient,
	orgId: string,
	type: WorkItem["accountableOwnerType"] | undefined,
	id: string | null | undefined,
): Promise<void> {
	if (!type || !id || type === "team") return;
	try {
		await requireActivePrincipal(db, { orgId, type, id });
	} catch (error) {
		if (error instanceof WorkControlError && error.code === "INVALID_PRINCIPAL")
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				type === "user"
					? "This person is no longer available. Choose an active team member."
					: "This owner is no longer available. Choose another owner.",
			);
		throw error;
	}
}
