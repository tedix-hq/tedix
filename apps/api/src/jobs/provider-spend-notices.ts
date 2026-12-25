import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import type { DbClient } from "@tedix/db/client";
import { creditNoticeCardId } from "@tedix/db/queries/billing/credit-notice-deck-card";
import { listNoticeAdminUserIds } from "@tedix/db/queries/billing/credit-notice-recipients";
import {
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { listCurrentProviderPolicies } from "@tedix/db/queries/runner-policy";
import {
	createWorkInteraction,
	PROVIDER_SPEND_NOTICE_SCHEMA,
} from "@tedix/db/queries/work-items/interaction-creation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/** Observe the enforced spend window after usage ingestion, even if nobody calls again. */
export async function deliverProviderSpendNotices(
	db: DbClient,
	now = new Date(),
) {
	const since = providerKeySpendMonthStart(now);
	const expiresAt = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
	).toISOString();
	for (const { organizationId, providers } of await listCurrentProviderPolicies(
		db,
	)) {
		if (!providers) continue;
		for (const [providerId, provider] of Object.entries(providers)) {
			const limit = provider.monthlySpendLimitUsd;
			if (!provider.enabled || limit === undefined) continue;
			const attribution =
				provider.kind === "api_key" && provider.apiKey
					? providerKeySpendAttribution(providers, providerId, provider.apiKey)
					: provider.kind === "gateway" && providerId.startsWith("gateway/")
						? {
								provider: "tenant" as const,
								providerResource: null,
								gatewayProviderId: providerId,
							}
						: null;
			if (!attribution) continue;
			try {
				const { costUsd } = await sumProviderKeySpend(db, {
					...attribution,
					organizationId,
					since,
				});
				const thresholds =
					costUsd >= limit
						? ([100] as const)
						: costUsd + Number.EPSILON * limit >= limit * 0.8
							? ([80] as const)
							: ([] as const);
				if (!thresholds.length) continue;
				const recipients = await listNoticeAdminUserIds(db, organizationId);
				if (!recipients.length) continue;
				const link = `[Open provider settings](/account/settings/models?${new URLSearchParams({ provider: providerId })})`;
				for (const percent of thresholds) {
					const subject =
						percent === 100
							? `${provider.name} reached its monthly spend limit`
							: `${provider.name} reached 80% of its monthly spend limit`;
					const story =
						percent === 100
							? "New calls to this provider are blocked until the UTC month resets or an organization owner raises or removes the limit."
							: "New calls to this provider will stop at the monthly limit. An organization owner can review the usage and change the limit in Providers.";
					const decisionDeck = DecisionEnvelopeSchema.parse({
						version: 1,
						kind: "decision",
						classId: "billing.provider_spend_notice",
						proposal: subject,
						whyNow: story,
						recommendation: link,
						reversibility: "two_way",
						blastRadius: `Calls to ${provider.name}`,
						confidence: null,
						costOfWaiting: story,
						reasoning: story,
						informational: true,
						tasteOrStrategy: true,
						options: [
							{
								id: "seen",
								label: "Got it",
								intent: "approve",
								consequence: "Closes this notice.",
								cost: "None",
							},
							{
								id: "later",
								label: "Later",
								intent: "later",
								consequence: "Keeps this notice open.",
								cost: "None",
							},
						],
					});
					for (const userId of recipients) {
						const id = await creditNoticeCardId(
							JSON.stringify([
								PROVIDER_SPEND_NOTICE_SCHEMA,
								organizationId,
								providerId,
								since,
								percent,
								userId,
							]),
						);
						if (
							await getWorkInteraction(db, {
								orgId: organizationId,
								interactionId: id,
							})
						)
							continue;
						await createWorkInteraction(db, {
							id,
							orgId: organizationId,
							kind: "question",
							subject,
							prompt: `${story}\n\n${link}`,
							creator: { type: "system", id: "tedix" },
							targetType: "user",
							targetId: userId,
							expiresAt,
							metadata: {
								schema: PROVIDER_SPEND_NOTICE_SCHEMA,
								providerId,
								percent,
								periodStart: since,
								triage: { status: "ok", urgency: "now" },
								decisionDeck,
							},
							now: now.toISOString(),
						});
					}
				}
			} catch (error) {
				console.warn({
					event: "provider_spend_notice_failed",
					organizationId,
					exception: safeExceptionTopology(error),
				});
			}
		}
	}
}
