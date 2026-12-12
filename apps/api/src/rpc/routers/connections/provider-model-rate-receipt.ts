import { getProviderModelRateReceipt } from "@tedix/db/queries/billing/provider-model-rates";
import { withOrg } from "../../org-scope";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { mcpOrAuthOs } from "./policy-resolution";
import { authorizeProductionReadCheck } from "./production-read-check";

export const readProviderModelRateReceipt =
	mcpOrAuthOs.readProviderModelRateReceipt
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Requires a Connect runner with production-read and an admitted Check Attempt authorized by system policy.",
				},
				"connections.read",
			),
		)
		.use(withOrg)
		.handler(async ({ context, input }) => {
			const { policy, requireAttempt } = await authorizeProductionReadCheck(
				context,
				input,
				"provider-model-rate-receipt",
				"This Work Item is not configured to verify provider rate receipts",
			);
			if (!policy.rateVersionIds?.includes(input.rateVersionId))
				throw createError(
					ErrorCodes.FORBIDDEN,
					"This rate version is not configured for verification",
				);

			const receipt = await getProviderModelRateReceipt(
				context.db,
				input.rateVersionId,
			);
			await requireAttempt();
			if (!receipt)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Published rate version missing",
				);
			return receipt;
		});
