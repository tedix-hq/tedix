import { implement } from "@orpc/server";
import { workMapContract } from "@tedix/api-contract/contracts/work-map";
import { readWorkMapSnapshot } from "@tedix/db/queries/work-items/map";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { buildWorkMap } from "../../services/work-map";
import { withOrg } from "../org-scope";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	withAuthorization,
	withBillingFiguresPerReader,
} from "../orpc-authorization";

const os = implement(workMapContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(withBillingFiguresPerReader);

const readProcedure = os.read
	.use(withAuthorization("tedis:read", "work:read"))
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const organizationId = context.organizationId;
		const now = Date.now();
		const excludeProjectId = await excludedAgentReviewProjectId(
			context,
			organizationId,
		);
		const snapshot = await readWorkMapSnapshot(context.db, {
			orgId: organizationId,
			now: new Date(now).toISOString(),
			excludeProjectId,
			epicId: input.epicId,
			withoutWorkGroup: input.withoutWorkGroup,
			titleContains: input.titleContains,
			projectId: input.projectId,
		});
		return buildWorkMap(snapshot, {
			organizationId,
			now,
			stalledAfterHours: input.stalledAfterHours,
			language: input.language,
			viewerTediId: context.tediId,
		});
	});

export const workMapContractRouter = os.router({ read: readProcedure });
