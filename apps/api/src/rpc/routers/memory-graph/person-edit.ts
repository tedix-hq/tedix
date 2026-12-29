import { MemoryConsolidationSchema } from "@tedix/api-contract/schemas/memory-observations";
import { FactSchema } from "@tedix/api-contract/schemas/memory-graph";
import { OrganizationMemoryRevisionError } from "@tedix/db/queries/memory-graph/fact-review";
import {
	forgetFact,
	forgetMentions,
	getFactForPerson,
} from "@tedix/db/queries/memory-graph/readable-by";
import { resolveDecisionReader } from "../../../services/decision-reader";
import {
	isRuleFact,
	organizationMemoryWriter,
} from "../../../services/organization-memory-binding";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { AUTHZ, hasTedisWriteAuthorization } from "../../orpc-authorization";
import { withOrg } from "../../org-scope";
import { authed } from "./policy-operations";

/** The fact, when the caller may read and change it. */
async function changeableFact(
	context: BaseContext & { organizationId: string },
	factId: string,
) {
	const found = await getFactForPerson(
		context.db,
		{ organizationId: context.organizationId },
		factId,
		await resolveDecisionReader(context),
	);
	if (!found) throw createError(ErrorCodes.NOT_FOUND, "Memory not found");
	if (!found.own && !hasTedisWriteAuthorization(context))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The whole organization uses this memory. Ask an organization owner or admin to change it",
		);
	if (isRuleFact(found.fact))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Use the rule tools to change this rule",
		);
	if (
		MemoryConsolidationSchema.safeParse(found.fact.metadata?.consolidation)
			.success
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This is a summary of other facts. Correct or delete the facts it is built from",
		);
	return found.fact;
}

export const correct = authed.correct
	.use(AUTHZ.memoryReadersWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const fact = await changeableFact(context, input.factId);
		const now = new Date().toISOString();
		const updates = {
			content: input.content,
			summary: null,
			reviewStatus: "confirmed" as const,
			lastVerifiedAt: now,
			metadata: {
				...fact.metadata,
				reviewStatus: "confirmed",
				corrected: { at: now, by: auditActor(context).actorId },
			},
			updatedAt: now,
		};
		try {
			await organizationMemoryWriter(context, "memory_correct").update(
				fact,
				updates,
				"correct",
			);
		} catch (error) {
			if (error instanceof OrganizationMemoryRevisionError)
				throw createError(
					error.code,
					"This memory changed a moment ago. Open it again and retry",
				);
			throw error;
		}
		await forgetMentions(context.db, fact, auditActor(context).actorId);
		return { fact: FactSchema.parse({ ...fact, ...updates }) };
	});

export const forget = authed.forget
	.use(AUTHZ.memoryReadersWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const fact = await changeableFact(context, input.factId);
		const { actorId, actorType } = auditActor(context);
		if (!(await forgetFact(context.db, fact, actorId)))
			throw createError(ErrorCodes.NOT_FOUND, "Memory not found");
		await emitAuditEvent(context.db, {
			organizationId: context.organizationId,
			actorId,
			actorType,
			action: "memory.fact.forgotten",
			resourceType: "memory_fact",
			resourceId: fact.id,
		});
		return { factId: fact.id };
	});
