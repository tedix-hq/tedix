/** Provider spend: usage, cost evidence, reconciliation, model rates, historical exposure and platform costs. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	listProviderModelRates,
	publishProviderModelRate,
} from "@tedix/db/queries/billing/provider-model-rates";
import { recordBillingProviderReconciliation } from "@tedix/db/queries/billing/provider-reconciliation";
import { toJsonRecord } from "@tedix/db/utils/json";
import { resolveFleetAuthorityDb } from "../../../lib/fleet-authority";
import { recordVoiceProviderUsage } from "../../../lib/voice-provider-usage";
import { AUTHZ, withAuthorization } from "../../orpc-authorization";
import { withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { withServiceAuth } from "../../service-auth";
import { requirePlatformBillingAuthority } from "./authority";
import { os } from "./shared";

export const recordVoiceProviderUsageContract = os.recordVoiceProviderUsage
	.use(withServiceAuth)
	.use(withFleetAuthority)
	.handler(async ({ context, input }) =>
		recordVoiceProviderUsage(resolveFleetAuthorityDb(context.env), input),
	);

export const recordProviderCostEvidenceContract = os.recordProviderCostEvidence
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		requirePlatformBillingAuthority(context);
		const { recordProviderCostEvidence } =
			await import("../../../services/provider-cost-evidence");
		return recordProviderCostEvidence(context, input);
	});

export const recordProviderReconciliationContract =
	os.recordProviderReconciliation
		.use(withAuth)
		.use(withFleetAuthority)
		.use(AUTHZ.platformAdmin)
		.handler(async ({ context, input }) => {
			const actor = requirePlatformBillingAuthority(context);
			const row = await recordBillingProviderReconciliation(
				resolveFleetAuthorityDb(context.env),
				{
					id: crypto.randomUUID(),
					provider: input.provider,
					providerResource: input.providerResource,
					periodStart: input.periodStart,
					periodEnd: input.periodEnd,
					providerCostMicros: input.providerCostMicros,
					evidenceRef: input.evidenceRef,
					reconciledBy: actor,
					approved: input.approved,
					metadata:
						input.metadata === undefined
							? undefined
							: toJsonRecord(input.metadata),
					now: new Date().toISOString(),
				},
			);
			return {
				id: row.id,
				status: row.status,
				ledgerCostMicros: row.ledgerCostMicros,
				providerCostMicros: row.providerCostMicros,
				varianceMicros: row.varianceMicros,
				usageRowCount: row.usageRowCount,
				reconciledAt: row.reconciledAt,
			};
		});

export const listProviderModelRatesContract = os.listProviderModelRates
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		requirePlatformBillingAuthority(context);
		return {
			rates: await listProviderModelRates(
				resolveFleetAuthorityDb(context.env),
				input,
			),
		};
	});
export const publishProviderModelRateContract = os.publishProviderModelRate
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const publishedBy = requirePlatformBillingAuthority(context);
		const row = await publishProviderModelRate(
			resolveFleetAuthorityDb(context.env),
			{
				...input,
				id: crypto.randomUUID(),
				publishedBy,
				publishedAt: new Date().toISOString(),
			},
		);
		if (!row)
			throw baseErrorConstructors.CONFLICT({
				message:
					"Rate publication conflicts with an existing version, correction leaf, or publication/verification time",
			});
		return row;
	});

export const listHistoricalExposuresContract = os.listHistoricalExposures
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:read"))
	.handler(async ({ context, input }) =>
		(await import("./historical-exposure")).listHistoricalExposuresHandler(
			context,
			input,
		),
	);
export const recordHistoricalFreshDecisionContract =
	os.recordHistoricalFreshDecision
		.use(withAuth)
		.use(withFleetAuthority)
		.use(withAuthorization("billing:manage", "billing:write"))
		.handler(async ({ context, input }) =>
			(
				await import("./historical-exposure")
			).recordHistoricalFreshDecisionHandler(context, input),
		);
export const revokeHistoricalFreshDecisionContract =
	os.revokeHistoricalFreshDecision
		.use(withAuth)
		.use(withFleetAuthority)
		.use(withAuthorization("billing:manage", "billing:write"))
		.handler(async ({ context, input }) =>
			(
				await import("./historical-exposure")
			).revokeHistoricalFreshDecisionHandler(context, input),
		);
export const revokeHistoricalFreshExecutionContract =
	os.revokeHistoricalFreshExecution
		.use(withAuth)
		.use(withFleetAuthority)
		.use(withAuthorization("billing:manage", "billing:write"))
		.handler(async ({ context, input }) =>
			(
				await import("./historical-exposure")
			).revokeHistoricalFreshExecutionHandler(context, input),
		);
export const getCloudflareCostsContract = os.getCloudflareCosts
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		requirePlatformBillingAuthority(context);
		const { listCloudflareDailyCosts } =
			await import("@tedix/db/queries/billing/cloudflare-costs");
		return {
			rows: await listCloudflareDailyCosts(
				resolveFleetAuthorityDb(context.env),
				`${input.day.slice(0, 7)}-01`,
				input.day,
			),
		};
	});
export const getPlatformCostMarginContract = os.getPlatformCostMargin
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		requirePlatformBillingAuthority(context);
		const { getPlatformCostMargin } =
			await import("@tedix/db/queries/billing/platform-cost-margin");
		return getPlatformCostMargin(resolveFleetAuthorityDb(context.env), {
			from: input.from,
			to: input.to,
		});
	});
