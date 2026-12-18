import {
	getWorkAdmissionSpecification,
	replaceWorkAdmissionSpecification,
} from "@tedix/db/queries/work-items/admission-specifications";
import { createError, ErrorCodes } from "../../orpc";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { factoryOs } from "./work-authorization";
import { rethrowAttemptWriteError } from "./work-item-errors";
import { assertWorkResourceReadGrants } from "./resource-read-grants";

export const replaceAdmissionSpecificationProcedure =
	factoryOs.replaceAdmissionSpecification.handler(
		async ({ input, context }) => {
			const workItem = await assertWorkItemAccess(context, input.id);
			await requireOwnerAdminWorkItemAuthor(
				context,
				workItem.orgId,
				"Work admission specification replacement",
			);
			const grants = input.specification.readGrants;
			if (grants !== undefined) {
				if (
					context.externalAgentPrincipalId ||
					context.ownerHostSessionId ||
					context.browserAgentSeat
				)
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Changing Work resource read grants requires a human owner or admin",
					);
				if (grants.length && workItem.disposition !== "accepted")
					throw createError(
						ErrorCodes.CONFLICT,
						"Accept the Work before granting resource access",
					);
				await assertWorkResourceReadGrants(context, workItem.orgId, grants);
			}
			try {
				return await replaceWorkAdmissionSpecification(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					expectedWorkItemVersion: input.expectedWorkItemVersion,
					expectedAdmissionSpecRevision: input.expectedAdmissionSpecRevision,
					specification: input.specification,
					now: new Date().toISOString(),
				});
			} catch (error) {
				rethrowAttemptWriteError(error);
			}
		},
	);

export const getAdmissionSpecificationProcedure =
	factoryOs.getAdmissionSpecification.handler(async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		return getWorkAdmissionSpecification(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
		});
	});
