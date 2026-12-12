import { createDbQueryClient } from "@tedix/db/query-client";
import { logsDatabase } from "../../../jobs/d1-retention";
import { resolveFleetAuthorityDb } from "../../../lib/fleet-authority";
import { resolveWorkerRevision } from "../../../lib/safe-log-metadata";
import {
	platformCallCostArchiveDigest,
	readPlatformCallCostParitySnapshot,
} from "../../../services/platform-call-cost-parity";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { withOrg } from "../../org-scope";
import { mcpOrAuthOs } from "./policy-resolution";
import { authorizeProductionReadCheck } from "./production-read-check";

export const readPlatformCallCostParity = mcpOrAuthOs.readPlatformCallCostParity
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Requires a Connect runner with production-read and an admitted Attempt on a Check named by system policy.",
			},
			"connections.read",
		),
	)
	.use(withOrg)
	.handler(async ({ context, input }) => {
		const { env } = context;
		const { policyRevisionId, requireAttempt } =
			await authorizeProductionReadCheck(
				context,
				input,
				"platform-call-cost-parity",
				"This Check is not configured for platform call-cost parity",
			);

		if (
			input.row?.archiveKey &&
			!platformCallCostArchiveDigest(input.row.archiveKey)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Expected a platform call-cost archive key",
			);

		let snapshot: Awaited<
			ReturnType<typeof readPlatformCallCostParitySnapshot>
		>;
		try {
			const logs = logsDatabase(env);
			snapshot = await readPlatformCallCostParitySnapshot({
				db: resolveFleetAuthorityDb(env),
				logs: logs ? createDbQueryClient(logs) : undefined,
				bucket: env.TEDI_R2_BUCKET,
				input,
			});
		} catch {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Could not read the platform call-cost snapshot",
			);
		}
		await requireAttempt();
		return {
			...snapshot,
			observedAt: new Date().toISOString(),
			build: resolveWorkerRevision(env),
			policyRevisionId,
			workItemId: input.workItemId,
			attemptId: input.attemptId,
		};
	});
