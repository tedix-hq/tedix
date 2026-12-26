import { isUnapprovedRule } from "@tedix/db/schema/memory-fact-policy";
import { auditActor } from "../../audit-helpers";
import { OrganizationMemoryRevisionError } from "@tedix/db/queries/memory-graph/fact-review";
import { OrganizationMemoryAdapter } from "@tedix/db/queries/memory-graph/memory-adapter";
import { listRecentOrganizationMemoryRevisions } from "@tedix/db/queries/memory-graph/memory-revisions";
import { rollbackOrganizationMemoryRevision } from "../../../services/organization-memory-binding";
import type { MemoryFact } from "@tedix/db/schema/memory-facts";
import { AUTHZ } from "../../orpc-authorization";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { getFactById } from "@tedix/db/queries/memory-graph/facts";
import { withOrg } from "../../org-scope";
import { authed } from "./policy-operations";
import { reconcileFactProjection } from "./fact-projection";

async function organizationRevisionFact(
	context: BaseContext,
	organizationId: string,
	factId: string,
): Promise<MemoryFact> {
	const fact = await getFactById(context.db, { organizationId }, factId);
	if (
		!fact ||
		isUnapprovedRule(fact) ||
		fact.memoryScope !== "org" ||
		fact.tediId !== null ||
		(fact.visibility !== "org" && fact.visibility !== "shared")
	)
		throw createError(ErrorCodes.NOT_FOUND, "Organization fact not found");
	return fact;
}

export const listRevisions = authed.listRevisions
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { organizationId } = context;
		const fact = await organizationRevisionFact(
			context,
			organizationId,
			input.factId,
		);
		const history = await new OrganizationMemoryAdapter(context.db, {
			organizationId,
		}).history(fact.id, fact);
		return {
			revisions: history
				.reverse()
				.filter(
					(revision) =>
						input.beforeRevision === undefined ||
						revision.revision < input.beforeRevision,
				)
				.slice(0, input.limit),
		};
	});

export const listRecentRevisions = authed.listRecentRevisions
	.use(AUTHZ.memoryRead)
	.use(withOrg)
	.handler(async ({ input, context }) => ({
		revisions: await listRecentOrganizationMemoryRevisions(
			context.db,
			{ organizationId: context.organizationId },
			input.limit,
		),
	}));

export const rollbackRevision = authed.rollbackRevision
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { organizationId } = context;
		const fact = await organizationRevisionFact(
			context,
			organizationId,
			input.factId,
		);
		const { actorId: id, actorType: kind } = auditActor(context);
		try {
			const revision = await rollbackOrganizationMemoryRevision(
				context.db,
				fact,
				{ id, kind, organizationId },
				input.revisionId,
			);
			const updated = await getFactById(
				context.db,
				{ organizationId },
				fact.id,
			);
			if (updated) await reconcileFactProjection(context, updated);
			return revision;
		} catch (error) {
			if (error instanceof OrganizationMemoryRevisionError)
				throw createError(error.code, error.message);
			throw error;
		}
	});
