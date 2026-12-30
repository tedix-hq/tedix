/** Usage resets a platform admin grants and an organization uses before they expire. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { UsageResets } from "@tedix/api-contract/schemas/billing-credits";
import { BILLING_FIGURES_PATH } from "@tedix/api-contract/utils/billing-figure-tools";
import { resetOrganizationCreditUsage } from "@tedix/db/queries/billing/organization-credit-usage-resets";
import {
	insertUsageResetGrant,
	listUsageResetGrants,
} from "@tedix/db/queries/billing/usage-reset-grants";
import { deterministicUuid } from "../../../services/provisional-outcome-promotion";
import {
	answersCanBeShared,
	AUTHZ,
	withAuthorization,
} from "../../orpc-authorization";
import { type BaseContext, withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import {
	requireOrganizationBillingAuthority,
	requirePlatformBillingAuthority,
} from "./authority";
import {
	os,
	readBillingCredits,
	refreshCreditWallet,
	requireCreditPool,
} from "./shared";

const HISTORY_DAYS = 30;
const MAX_GRANT_DAYS = 366;
const DAY_MS = 86_400_000;

export async function readUsageResets(
	context: BaseContext,
	organizationId: string,
	now: Date,
): Promise<UsageResets> {
	const since = new Date(now.getTime() - HISTORY_DAYS * DAY_MS).toISOString();
	const nowIso = now.toISOString();
	const rows = await listUsageResetGrants(context.db, {
		organizationId,
		since,
	});
	const resets = rows.map((row) => ({
		id: row.id,
		grantedAt: row.grantedAt,
		expiresAt: row.expiresAt,
		reason: row.reason,
		usedAt: row.usedAt,
		status: row.usedAt
			? ("used" as const)
			: row.expiresAt > nowIso
				? ("available" as const)
				: ("expired" as const),
	}));
	const history = resets
		.flatMap((reset) => [
			{ kind: "received" as const, at: reset.grantedAt, resetId: reset.id },
			...(reset.usedAt
				? [{ kind: "used" as const, at: reset.usedAt, resetId: reset.id }]
				: []),
			...(reset.status === "expired"
				? [{ kind: "expired" as const, at: reset.expiresAt, resetId: reset.id }]
				: []),
		])
		.filter((event) => event.at >= since)
		.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
	return {
		available: resets
			.filter((reset) => reset.status === "available")
			.sort((a, b) =>
				a.grantedAt < b.grantedAt ? -1 : a.grantedAt > b.grantedAt ? 1 : 0,
			),
		history,
	};
}

export const grantUsageResetContract = os.grantUsageReset
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		const organizationId = input.organizationId ?? context.organizationId;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const now = new Date();
		const expiresAt = new Date(input.expiresAt);
		if (
			expiresAt.getTime() <= now.getTime() ||
			expiresAt.getTime() > now.getTime() + MAX_GRANT_DAYS * DAY_MS
		) {
			throw baseErrorConstructors.BAD_REQUEST({
				message: "expiresAt must be in the future and at most a year ahead",
			});
		}
		await requireCreditPool(context, organizationId, now.toISOString());
		await insertUsageResetGrant(context.db, {
			id: input.idempotencyKey
				? await deterministicUuid(
						`usage-reset-grant:${organizationId}:${input.idempotencyKey}`,
					)
				: crypto.randomUUID(),
			organizationId,
			grantedBy: actor,
			grantedAt: now.toISOString(),
			expiresAt: expiresAt.toISOString(),
			reason: input.reason ?? null,
		});
		return readUsageResets(context, organizationId, now);
	});

export const listUsageResetsContract = os.listUsageResets
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context, input }) => {
		const requested = input?.organizationId;
		if (requested && requested !== context.organizationId) {
			requirePlatformBillingAuthority(context);
		}
		const organizationId = requested ?? context.organizationId;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		return readUsageResets(context, organizationId, new Date());
	});

export const useUsageResetContract = os.useUsageReset
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		if (context.authType === "tedi") {
			throw baseErrorConstructors.FORBIDDEN({
				message: "A tedi cannot use a usage reset",
			});
		}
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const actor = requireOrganizationBillingAuthority(context);
		const now = new Date();
		const nowIso = now.toISOString();
		const snapshot = await requireCreditPool(context, organizationId, nowIso);
		const reset = await resetOrganizationCreditUsage(context.db, {
			id: crypto.randomUUID(),
			organizationId,
			periodStart: snapshot.periodStart,
			reason: input.reason ?? null,
			actor: { id: actor, type: context.authType ?? "user" },
			now: nowIso,
			useGrant: true,
		});
		if (!reset) {
			const resets = await readUsageResets(context, organizationId, now);
			throw baseErrorConstructors.CONFLICT({
				message:
					resets.available.length === 0
						? "No usage reset is available; an expired reset cannot be used"
						: "The billing period changed; re-read usage and retry",
			});
		}
		await refreshCreditWallet(context, organizationId, {
			capReset: {
				periodStart: snapshot.periodStart,
				throughMs: reset.usageResetThroughMs,
			},
		});
		if (answersCanBeShared(context)) {
			return {
				message: `Usage reset used. People with billing access can see the updated figures at ${BILLING_FIGURES_PATH}.`,
			};
		}
		const [resets, credits] = await Promise.all([
			readUsageResets(context, organizationId, now),
			requireCreditPool(context, organizationId, nowIso).then((pool) =>
				readBillingCredits(context, organizationId, pool),
			),
		]);
		return { resets, credits };
	});
