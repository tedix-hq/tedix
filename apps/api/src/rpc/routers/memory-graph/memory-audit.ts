import { auditMemoryGraph } from "@tedix/db/queries/memory-audit";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { ErrorCodes, createError, skipOutputValidation } from "../../orpc";
import { resolveFactReader } from "../../../services/decision-reader";
import { AUTHZ } from "../../orpc-authorization";
import { withOrg } from "../../org-scope";
import { callerTediScope, readsPrivateMemoryOf } from "./memory-search-scope";
import { authed } from "./policy-operations";

const auditProcedure = authed.audit
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const tediId = callerTediScope(input.tediId, context);
		if (!tediId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"memory audit requires a tediId or authenticated tedi context",
			);
		}
		const tedi = await getTediByIdForOrganization(context.db, tediId, orgId);
		if (
			!tedi ||
			(tedi.id !== context.tediId &&
				tedi.scope === "personal" &&
				tedi.ownerUserId &&
				!readsPrivateMemoryOf(tedi, context))
		)
			throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		return auditMemoryGraph(
			{
				db: context.db,
				organizationId: orgId,
				tediId,
				// The tedi itself, its owner or the platform reads its private facts.
				reader: {
					...(await resolveFactReader(context)),
					tediId: readsPrivateMemoryOf(tedi, context)
						? tedi.id
						: context.tediId,
				},
			},
			{
				scope: input.scope,
				topic_key_state: input.topicKeyState,
				review_status: input.reviewStatus,
				priority: input.priority,
				use_policy: input.usePolicy,
				fact_type: input.factType,
				status: input.status,
				source_session_id: input.sourceSessionId,
				source_prefix: input.sourcePrefix,
				producer: input.producer,
				search: input.search,
				include_archived: input.includeArchived,
				limit: input.limit,
				offset: input.offset,
				order_by: input.orderBy,
			},
		);
	});

export const audit = skipOutputValidation(auditProcedure);
