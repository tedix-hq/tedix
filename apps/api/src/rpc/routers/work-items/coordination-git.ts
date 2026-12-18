import {
	setWorkItemParent,
	removeWorkItemRelation,
	addWorkItemRelation,
} from "@tedix/db/queries/work-items/relations";
import { toJsonRecord } from "@tedix/db/utils/json";
import { ErrorCodes, createError, skipOutputValidation } from "../../orpc";
import { verifiedActiveWorkActor } from "../work-items-principal";
import {
	attachWorkItemSourceProcedure,
	reconcileWorkItemSourcesProcedure,
} from "./creation-reads";
import {
	getOrgGraphHealthProcedure,
	getWorkGraphHealthProcedure,
	listActivityProcedure,
	listWorkItemSourcesProcedure,
	listRelationsProcedure,
	runWorkGraphStewardProcedure,
} from "./work-graph-reads";
import { getByIdProcedure } from "./work-item-get";
import { listProcedure } from "./work-item-list";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import { authOs } from "./work-authorization";

async function relationActor(
	context: Parameters<typeof verifiedActiveWorkActor>[0],
	items: Awaited<ReturnType<typeof assertWorkItemAccess>>[],
) {
	const actor = await verifiedActiveWorkActor(context, items[0]!.orgId);
	if (
		items.some(
			(item) => item.stewardType === actor.type && item.stewardId === actor.id,
		)
	)
		return actor;
	await requireOwnerAdminWorkItemAuthor(
		context,
		items[0]!.orgId,
		"Changing Work hierarchy or relations",
	);
	return actor;
}

export const setParentProcedure = authOs.setParent.handler(
	async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.id);
		const actor = await relationActor(context, [item]);
		if (input.parentWorkItemId)
			await assertWorkItemAccess(context, input.parentWorkItemId);
		try {
			return await setWorkItemParent(context.db, {
				orgId: item.orgId,
				workItemId: item.id,
				parentWorkItemId: input.parentWorkItemId,
				expectedWorkItemVersion: input.expectedWorkItemVersion ?? item.version,
				actor,
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const removeRelationProcedure = authOs.removeRelation.handler(
	async ({ input, context }) => {
		const item = await assertWorkItemAccess(context, input.workItemId);
		const related = await assertWorkItemAccess(
			context,
			input.relatedWorkItemId,
		);
		const actor = await relationActor(context, [item, related]);
		return removeWorkItemRelation(context.db, {
			...input,
			orgId: item.orgId,
			actor,
		});
	},
);

export const addRelationProcedure = authOs.addRelation.handler(
	async ({ input, context }) => {
		if (input.id === input.toWorkItemId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A Work Item cannot relate to itself",
			);
		const workItem = await assertWorkItemAccess(context, input.id);
		const related = await assertWorkItemAccess(context, input.toWorkItemId);
		if (related.orgId !== workItem.orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Related Work Item is out of scope",
			);
		}
		const actor = await relationActor(context, [workItem, related]);
		try {
			return await addWorkItemRelation(context.db, {
				id: crypto.randomUUID(),
				orgId: workItem.orgId,
				fromWorkItemId: input.id,
				toWorkItemId: input.toWorkItemId,
				relationType: input.relationType,
				metadata:
					input.metadata === undefined
						? undefined
						: toJsonRecord(input.metadata),
				createdAt: new Date().toISOString(),
				actor,
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const listRoute = skipOutputValidation(listProcedure);

export const getByIdRoute = skipOutputValidation(getByIdProcedure);

export const getWorkGraphHealthRoute = skipOutputValidation(
	getWorkGraphHealthProcedure,
);

export const runWorkGraphStewardRoute = skipOutputValidation(
	runWorkGraphStewardProcedure,
);

export const getOrgGraphHealthRoute = skipOutputValidation(
	getOrgGraphHealthProcedure,
);

export const listRelationsRoute = skipOutputValidation(listRelationsProcedure);

export const attachWorkItemSourceRoute = skipOutputValidation(
	attachWorkItemSourceProcedure,
);

export const listWorkItemSourcesRoute = skipOutputValidation(
	listWorkItemSourcesProcedure,
);

export const reconcileWorkItemSourcesRoute = skipOutputValidation(
	reconcileWorkItemSourcesProcedure,
);

export const listActivityRoute = skipOutputValidation(listActivityProcedure);
